import type { Middleware, Store, UnknownAction } from '@reduxjs/toolkit'
import type { DocumentStore } from '@reduxjs/waypoint/internal/hydration'

import type { StateChanges } from '../src/runtime/shared/flight-model'
import type { DeliverUpdate } from '../src/runtime/shared/state-updates'

import { isAction, SHOULD_AUTOBATCH } from '@reduxjs/toolkit'
import { createApi, fakeBaseQuery } from '@reduxjs/toolkit/query'
import { defineStore } from '@reduxjs/waypoint'
import {
  deliverChanges,
  finishDelivery,
  refreshDelivery,
  updateDelivery,
  startDelivery,
  stateChanges,
} from '@reduxjs/waypoint/internal/hydration'
import { setImmediate } from 'node:timers/promises'
import { expect, test, vi } from 'vitest'

import { readVisits, visits } from '../../waypoint/test/fixtures/visits'
import { deferred } from '../../waypoint/test/helpers/async'
import { DocumentSlots } from '../src/runtime/rsc/document-slots'
import { receiveDocument } from '../src/runtime/shared/document-context'
import { readStateUpdates, StateUpdates } from '../src/runtime/shared/state-updates'

const route = { pathname: '/projects/42', pattern: '/projects/:id' }

const reducers = {
  visits: visits.reducer,
  draft: (state = '', action: UnknownAction) => {
    if (action.type === 'edit') return 'Edited locally'
    if (action.type === 'undo') return ''
    return state
  },
}

const createStore = defineStore({
  reducer: reducers,
  middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(readVisits),
})

const projectsApi = createApi({
  reducerPath: 'projectsApi',
  baseQuery: fakeBaseQuery(),
  endpoints: (build) => ({
    getOpenTasks: build.query<number, string>({ queryFn: () => ({ data: 3 }) }),
  }),
})

const createQueryStore = defineStore({
  reducer: { ...reducers, [projectsApi.reducerPath]: projectsApi.reducer },
  middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(projectsApi.middleware),
  apis: [projectsApi],
})

const selectAlphaTasks = projectsApi.endpoints.getOpenTasks.select('alpha')
const alphaTasks = {
  'getOpenTasks("alpha")': {
    status: 'fulfilled',
    endpointName: 'getOpenTasks',
    originalArgs: 'alpha',
    data: 3,
    startedTimeStamp: expect.any(Number),
    fulfilledTimeStamp: expect.any(Number),
  },
}

/** The browser delivers each update frame through RTK Query's APIs before Waypoint's own action. */
function deliverTo(store: DocumentStore): DeliverUpdate {
  return (update) => deliverChanges(store, update)
}

function rethrow(error: unknown): never {
  throw error
}

function receiveDocumentUpdates(store: DocumentStore, updates: AsyncIterable<StateChanges>) {
  const delivery = startDelivery(store.getState().waypoint, { slices: {} })
  store.dispatch(delivery)
  return readStateUpdates(ReadableStream.from(updates)).attach(store, delivery.meta, deliverTo(store), rethrow)
}

/** Start a browser delivery whose update frames, stream end, and abort the test controls. */
function controlledDelivery(store: DocumentStore, recover: (error: unknown) => void = rethrow) {
  const delivery = startDelivery(store.getState().waypoint, { slices: {} })
  store.dispatch(delivery)

  const visit = new AbortController()
  let controller!: ReadableStreamDefaultController<StateChanges>
  let canceled = false
  const stream = new ReadableStream<StateChanges>({
    start(streamController) {
      controller = streamController
    },
    cancel() {
      canceled = true
    },
  })

  const updates = readStateUpdates(stream, visit.signal)

  return {
    id: delivery.meta,
    updates,
    attach: () => updates.attach(store, delivery.meta, deliverTo(store), recover),
    send: (frame: StateChanges) => controller.enqueue(frame),
    end: () => controller.close(),
    fail: () => controller.error(new Error('The update stream failed')),
    abort: () => visit.abort(),
    isCanceled: () => canceled,
  }
}

test('the refresh update stream starts after the discovery snapshot', async () => {
  const store = createStore(route)
  const beforeLoaders = store.getState()
  const updates = new StateUpdates(store)

  store.dispatch(visits.actions.increment())
  store.dispatch(visits.actions.increment())
  const changes = stateChanges(beforeLoaders, store)
  updates.follow()

  store.dispatch(visits.actions.increment())
  updates.close()

  expect(changes).toEqual({ slices: { visits: 2 } })
  const reader = updates.stream.getReader()
  expect(await reader.read()).toEqual({ value: { slices: { visits: 3 } }, done: false })
  expect((await reader.read()).done).toBe(true)
})

test('closing the update stream sends an auto-batched change before RTK notifies subscribers', async () => {
  const store = createStore(route)
  const updates = new StateUpdates(store)
  const notified = vi.fn()

  updates.follow()
  store.subscribe(notified)
  store.dispatch({ ...visits.actions.increment(), meta: { [SHOULD_AUTOBATCH]: true } })

  // RTK has not notified subscribers yet, so following the store alone would miss this change.
  expect(notified).not.toHaveBeenCalled()
  updates.close()

  const reader = updates.stream.getReader()
  expect(await reader.read()).toEqual({ value: { slices: { visits: 1 } }, done: false })
  expect((await reader.read()).done).toBe(true)
})

test('closing the update stream sends an RTK Query result that settled just before the response ended', async () => {
  const store = createQueryStore(route)
  const updates = new StateUpdates(store)
  const seen = vi.fn(() => selectAlphaTasks(store.getState()).status)

  updates.follow()
  store.subscribe(seen)

  await store.dispatch(projectsApi.endpoints.getOpenTasks.initiate('alpha'))

  // RTK Query auto-batches its pending and fulfilled actions, so following the store alone would miss the result.
  expect(seen.mock.results.map(({ value }) => value)).not.toContain('fulfilled')
  updates.close()

  const frames = []
  for await (const frame of updates.stream) frames.push(frame)

  // The pending entry and RTK Query's middleware registration stay on the server.
  expect(frames).toStrictEqual([{ slices: {}, queries: { projectsApi: alphaTasks } }])
})

test('a store without RTK Query sends only slices in its document snapshot and update frames', async () => {
  const server = createStore(route)
  const updates = new StateUpdates(server)
  const slots = new DocumentSlots(server, server.getState(), updates)
  const { snapshot } = slots.content(null)

  server.dispatch(visits.actions.increment())
  slots.finish()
  server.dispatch(visits.actions.increment())
  updates.close()

  expect(await snapshot).toStrictEqual({
    state: { visits: 1, draft: '', waypoint: { ...route, serverSlices: ['visits'] } },
  })

  const frames = []
  for await (const frame of updates.stream) frames.push(frame)
  expect(JSON.stringify(frames)).toBe('[{"slices":{"visits":2}}]')
})

test('the document snapshot sends RTK Query entries apart from the state that initializes the browser store', async () => {
  const server = createQueryStore(route)
  const updates = new StateUpdates(server)
  const slots = new DocumentSlots(server, server.getState(), updates)
  const { snapshot } = slots.content(null)

  await server.dispatch(projectsApi.endpoints.getOpenTasks.initiate('alpha'))
  server.dispatch(visits.actions.increment())
  slots.finish()

  // The browser store starts its own API slice, so `serverSlices` never names it.
  const { state, queries } = await snapshot
  expect(state).toStrictEqual({ visits: 1, draft: '', waypoint: { ...route, serverSlices: ['visits'] } })
  expect(queries).toStrictEqual({ projectsApi: alphaTasks })
})

test('a query patch after the document snapshot belongs only to the next frame', async () => {
  const server = createQueryStore(route)
  const updates = new StateUpdates(server)
  const slots = new DocumentSlots(server, server.getState(), updates)
  const { snapshot } = slots.content(null)

  await server.dispatch(projectsApi.endpoints.getOpenTasks.initiate('alpha'))
  slots.finish()
  // Patch synchronously, before the promise that carries the initial state has a chance to run callbacks.
  server.dispatch(projectsApi.util.updateQueryData('getOpenTasks', 'alpha', () => 8))
  updates.close()

  expect((await snapshot).queries).toStrictEqual({ projectsApi: alphaTasks })
  const reader = updates.stream.getReader()
  expect((await reader.read()).value).toMatchObject({
    queries: { projectsApi: { 'getOpenTasks("alpha")': { data: 8 } } },
  })
  expect((await reader.read()).done).toBe(true)
})

test('a browser reader applies RTK Query results from update frames through the API', async () => {
  const server = createQueryStore(route)
  const updates = new StateUpdates(server)

  updates.capture()
  await server.dispatch(projectsApi.endpoints.getOpenTasks.initiate('alpha'))
  updates.close()

  const browser = createQueryStore(route)
  await receiveDocumentUpdates(browser, updates.stream)

  expect(selectAlphaTasks(browser.getState())).toMatchObject({ status: 'fulfilled', data: 3 })
})

test('a mark sends the changes made so far and counts the frames sent before it', async () => {
  const store = createStore(route)
  const updates = new StateUpdates(store)

  // The first snapshot, taken later, covers changes made before it.
  store.dispatch(visits.actions.increment())
  expect(updates.mark()).toBe(0)

  updates.capture()
  expect(updates.mark()).toBe(0)

  store.dispatch(visits.actions.increment())
  expect(updates.mark()).toBe(1)
  expect(updates.mark()).toBe(1)

  // Following sends the plain dispatch. RTK hasn't notified subscribers about the auto-batched one yet.
  updates.follow()
  store.dispatch(visits.actions.increment())
  store.dispatch({ ...visits.actions.increment(), meta: { [SHOULD_AUTOBATCH]: true } })
  expect(updates.mark()).toBe(3)
  updates.close()

  const frames = []
  for await (const frame of updates.stream) frames.push(frame)

  expect(frames).toEqual([{ slices: { visits: 2 } }, { slices: { visits: 3 } }, { slices: { visits: 4 } }])
})

test('later document snapshots update untouched slices and preserve a local edit that was undone', async () => {
  const server = createStore(route)
  const browser = createStore(route, server.getState())

  const seen = vi.fn(() => browser.getState().visits)
  const unsubscribe = browser.subscribe(seen)

  const firstApplied = deferred<void>()
  const release = deferred<void>()

  async function* updates() {
    yield { slices: { visits: 1 } }
    firstApplied.resolve()

    await release.promise
    yield {
      slices: { visits: 2, draft: 'Server draft', waypoint: { pathname: '/other', pattern: '/other' }, extra: true },
    }
  }

  const receiving = receiveDocumentUpdates(browser, updates())

  try {
    await firstApplied.promise
    expect(browser.dispatch('readVisits')).toBe(1)

    browser.dispatch({ type: 'edit' })
    browser.dispatch({ type: 'undo' })
    release.resolve()
    await receiving

    expect(browser.getState()).toEqual({
      waypoint: { ...route, localEdits: ['draft'], serverSlices: ['visits'] },
      visits: 2,
      draft: '',
    })
    expect(seen.mock.results.map(({ value }) => value)).toContain(2)
    expect(server.getState().visits).toBe(0)
  } finally {
    release.resolve()
    unsubscribe()
  }
})

test('a local edit dispatched by middleware during a server update wins for its slice', async () => {
  const update = { slices: { visits: 20 } }
  const editBeforeForward: Middleware =
    ({ dispatch }) =>
    (next) =>
    (action) => {
      if (isAction(action) && 'payload' in action && action.payload === update) dispatch(visits.actions.increment())

      return next(action)
    }

  const factory = defineStore({
    reducer: { visits: visits.reducer },
    middleware: (defaults) => defaults().concat(editBeforeForward),
  })
  const browser = factory(route, factory(route).getState())

  async function* updates() {
    yield update
  }

  await receiveDocumentUpdates(browser, updates())

  expect(browser.getState().visits).toBe(1)
})

test.each(['complete', 'fail'] as const)('late document actions are inert after updates %s', async (end) => {
  const browser = createStore(route, createStore(route).getState())
  const dispatch = vi.spyOn<Store, 'dispatch'>(browser, 'dispatch')
  const failure = new Error('Stream ended early')
  let replayFirst!: () => void

  async function* updates() {
    yield { slices: { visits: 1 } }
    const [first] = dispatch.mock.calls.at(-1)!
    replayFirst = () => browser.dispatch(first)
    yield { slices: { visits: 2 } }

    if (end === 'fail') throw failure
  }

  const receiving = receiveDocumentUpdates(browser, updates())

  if (end === 'fail') await expect(receiving).rejects.toBe(failure)
  else await receiving

  expect(browser.getState().visits).toBe(2)

  replayFirst()
  expect(browser.getState().visits).toBe(2)
})

test('navigation commits only destination loader changes and retires late document frames', async () => {
  const browser = createStore(route, createStore(route).getState())
  const destination = { pathname: '/projects/7', pattern: '/projects/:id' }
  const server = createStore(destination)
  const beforeLoaders = server.getState()
  const late = deferred<void>()

  async function* updates() {
    await late.promise
    yield { slices: { visits: 99, draft: 'Obsolete document' } }
  }

  const dispatch = vi.spyOn<Store, 'dispatch'>(browser, 'dispatch')
  const receiving = receiveDocumentUpdates(browser, updates())

  try {
    // During the destination request, the user edits one unrelated slice and one
    // slice also written by a loader. Only the second edit conflicts.
    browser.dispatch({ type: 'edit' })
    browser.dispatch(visits.actions.increment())
    browser.dispatch(visits.actions.increment())

    server.dispatch(visits.actions.increment())

    const changes = stateChanges(beforeLoaders, server)
    expect(changes).toStrictEqual({ slices: { visits: 1 } })

    const subscriber = vi.fn(() => browser.getState())
    const stop = browser.subscribe(subscriber)

    try {
      const delivery = startDelivery(destination, changes)
      browser.dispatch(delivery)
      dispatch.mockClear()

      expect(subscriber).toHaveBeenCalledOnce()
      expect(browser.getState()).toMatchObject({ waypoint: destination, visits: 1, draft: 'Edited locally' })
    } finally {
      stop()
    }
  } finally {
    late.resolve()
    await receiving
  }

  expect(dispatch).not.toHaveBeenCalled()
  expect(browser.getState()).toMatchObject({ waypoint: destination, visits: 1, draft: 'Edited locally' })
})

test('queued changes and cleanup from one navigation cannot claim another visit to the same URL', async () => {
  const store = createStore(route, createStore(route).getState())
  const dispatch = vi.spyOn<Store, 'dispatch'>(store, 'dispatch')
  const firstVisit = startDelivery(route, { slices: {} })

  store.dispatch(firstVisit)

  async function* first() {
    yield { slices: { visits: 1 } }
  }

  await readStateUpdates(ReadableStream.from(first())).attach(store, firstVisit.meta, deliverTo(store), rethrow)
  const [oldUpdate] = dispatch.mock.calls.at(-2)!
  const [oldFinish] = dispatch.mock.calls.at(-1)!

  const next = { ...route }
  const secondVisit = startDelivery(next, { slices: { visits: 2 } })
  store.dispatch(secondVisit)

  // Layout effects can dispatch before the new updates iterator starts.
  store.dispatch({ type: 'edit' })
  store.dispatch(oldUpdate)
  store.dispatch(oldFinish)

  expect(store.getState().visits).toBe(2)

  async function* second() {
    yield { slices: { visits: 3, draft: 'Late server edit' } }
  }

  await readStateUpdates(ReadableStream.from(second())).attach(store, secondVisit.meta, deliverTo(store), rethrow)
  expect(store.getState()).toEqual({
    waypoint: { ...next, localEdits: ['draft'], serverSlices: ['visits'] },
    visits: 3,
    draft: 'Edited locally',
  })

  // Even delayed startup of the old consumer must use the identity captured at commit.
  dispatch.mockClear()
  await readStateUpdates(ReadableStream.from(first())).attach(store, firstVisit.meta, deliverTo(store), rethrow)
  expect(dispatch).not.toHaveBeenCalled()
})

test('frames that arrive before a delivery attaches are applied synchronously when it attaches', async () => {
  const browser = createStore(route, createStore(route).getState())
  const delivery = controlledDelivery(browser)

  delivery.send({ slices: { visits: 1 } })
  delivery.send({ slices: { visits: 2 } })
  await setImmediate()
  expect(browser.getState().visits).toBe(0)

  const attached = delivery.attach()
  expect(browser.getState().visits).toBe(2)

  delivery.send({ slices: { visits: 3 } })
  delivery.end()
  await attached

  expect(browser.getState().visits).toBe(3)
})

test('a destination learns that its update frames have arrived before any store applies them', async () => {
  const browser = createStore(route, createStore(route).getState())
  const delivery = controlledDelivery(browser)
  const secondFrame = delivery.updates.arrived(2)

  delivery.send({ slices: { visits: 1 } })
  expect(await settledYet(secondFrame)).toBe('waiting')

  delivery.send({ slices: { visits: 2 } })
  await secondFrame
  await delivery.updates.arrived(1)

  // The page on screen keeps its state until the destination commits and applies the frames.
  expect(browser.getState().visits).toBe(0)

  const attached = delivery.attach()
  expect(browser.getState().visits).toBe(2)

  delivery.end()
  await attached
})

test.each([
  ['ends', 'end', undefined],
  ['fails', 'fail', 'The update stream failed'],
  ['stops for a visit that ended', 'abort', undefined],
] as const)('a wait for update frames settles when the stream %s without them', async (_, stop, failure) => {
  const browser = createStore(route, createStore(route).getState())
  const recover = vi.fn()
  const delivery = controlledDelivery(browser, recover)
  const secondFrame = delivery.updates.arrived(2)

  delivery.send({ slices: { visits: 1 } })
  delivery[stop]()
  await secondFrame
  await delivery.updates.arrived(3)

  // The delivery still reports a failed stream once it attaches.
  await delivery.attach()
  expect(recover.mock.calls).toEqual(failure ? [[new Error(failure)]] : [])
})

test.each([
  ['the stream ends', 'end'],
  ['the visit is aborted', 'abort'],
] as const)('a reader finishes the delivery its store still owns when %s', async (_, stop) => {
  const browser = createStore(route, createStore(route).getState())
  const delivery = controlledDelivery(browser)
  const attached = delivery.attach()

  delivery.send({ slices: { visits: 1 } })
  await setImmediate()
  delivery[stop]()
  await attached

  expect(browser.getState().visits).toBe(1)
  expect(browser.getState().waypoint).not.toHaveProperty('delivery')
})

test('a reader stops at its next frame once another delivery replaces its own', async () => {
  const browser = createStore(route, createStore(route).getState())
  const replaced = controlledDelivery(browser)
  const attached = replaced.attach()

  const current = startDelivery(route, { slices: {} })
  browser.dispatch(current)
  replaced.send({ slices: { visits: 1 } })
  await attached

  expect(replaced.isCanceled()).toBe(true)
  expect(browser.getState().visits).toBe(0)
  expect(browser.getState().waypoint).toMatchObject({ delivery: { id: current.meta } })
})

test('attaching a reader again returns the first attachment and applies no frame twice', async () => {
  const browser = createStore(route, createStore(route).getState())
  const delivery = controlledDelivery(browser)
  const dispatch = vi.spyOn<Store, 'dispatch'>(browser, 'dispatch')

  delivery.send({ slices: { visits: 1 } })
  await setImmediate()

  const attached = delivery.attach()
  expect(delivery.attach()).toBe(attached)

  delivery.send({ slices: { visits: 2 } })
  delivery.end()
  await attached

  expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
    updateDelivery(delivery.id, { slices: { visits: 1 } }),
    updateDelivery(delivery.id, { slices: { visits: 2 } }),
    finishDelivery(delivery.id),
  ])
})

test('a second attachment during buffered dispatch keeps the original delivery and its recovery handler', async () => {
  const browser = createStore(route)
  const recover = vi.fn()
  const delivery = controlledDelivery(browser, recover)
  const otherRecover = vi.fn()
  const otherDeliver = vi.fn()
  let repeated: Promise<void> | undefined

  delivery.send({ slices: { visits: 1 } })
  await delivery.updates.arrived(1)

  const unsubscribe = browser.subscribe(() => {
    unsubscribe()
    repeated = delivery.updates.attach(browser, delivery.id, otherDeliver, otherRecover)
  })
  const attached = delivery.attach()
  expect(repeated).toBe(attached)

  delivery.send({ slices: { visits: 2 } })
  await delivery.updates.reached(2)
  expect(browser.getState().visits).toBe(2)
  expect(otherDeliver).not.toHaveBeenCalled()

  delivery.fail()
  await attached
  expect(recover).toHaveBeenCalledExactlyOnceWith(new Error('The update stream failed'))
  expect(otherRecover).not.toHaveBeenCalled()
})

test('a view waiting for update frames resumes once the store has applied them', async () => {
  const browser = createStore(route, createStore(route).getState())
  const delivery = controlledDelivery(browser)

  const secondFrame = delivery.updates.reached(2)
  expect(secondFrame).toBeInstanceOf(Promise)
  expect(delivery.updates.reached(2)).toBe(secondFrame)
  expect(delivery.updates.reached(0)).toBeUndefined()

  let visitsWhenResumed: number | undefined
  void secondFrame?.then(() => {
    visitsWhenResumed = browser.getState().visits
  })

  // A buffered frame counts once the delivery attaches and applies it.
  delivery.send({ slices: { visits: 1 } })
  await setImmediate()
  expect(delivery.updates.reached(1)).toBeInstanceOf(Promise)

  const attached = delivery.attach()
  expect(delivery.updates.reached(1)).toBeUndefined()

  await setImmediate()
  expect(visitsWhenResumed).toBeUndefined()

  delivery.send({ slices: { visits: 2 } })
  await secondFrame
  expect(visitsWhenResumed).toBe(2)
  expect(delivery.updates.reached(2)).toBeUndefined()

  delivery.end()
  await attached
})

test.each([
  ['the visit is aborted', 'abort'],
  ['another delivery replaces its own', 'replace'],
] as const)('views waiting for update frames render with the state they have when %s', async (_, stop) => {
  const browser = createStore(route, createStore(route).getState())
  const delivery = controlledDelivery(browser)
  const attached = delivery.attach()
  const waiting = delivery.updates.reached(1)

  if (stop === 'replace') {
    browser.dispatch(startDelivery(route, { slices: {} }))
    delivery.send({ slices: { visits: 1 } })
  } else {
    delivery[stop]()
  }

  await expect(waiting).resolves.toBeUndefined()
  await attached

  expect(browser.getState().visits).toBe(0)
  expect(delivery.updates.reached(1)).toBeUndefined()
})

/** Resolve with `'waiting'` if the promise is still pending once queued work has run, or `'settled'` otherwise. */
function settledYet(promise: Promise<void> | undefined) {
  return Promise.race([promise?.then(() => 'settled'), setImmediate('waiting')])
}

test.each([
  ['ends before sending it', 'end', 'The update stream ended before the frames a view needs.'],
  ['fails', 'fail', 'The update stream failed'],
] as const)('a view keeps waiting for an update frame when the stream %s', async (_, stop, message) => {
  const browser = createStore(route, createStore(route).getState())
  const recover = vi.fn()
  const delivery = controlledDelivery(browser, recover)
  const attached = delivery.attach()
  const secondFrame = delivery.updates.reached(2)

  delivery.send({ slices: { visits: 1 } })
  await setImmediate()
  delivery[stop]()

  await attached
  expect(recover).toHaveBeenCalledExactlyOnceWith(new Error(message))
  expect(browser.getState().visits).toBe(1)
  expect(browser.getState().waypoint).not.toHaveProperty('delivery')

  // Views that render later wait for the missing frame too. The frame the store applied stays ready.
  expect(delivery.updates.reached(1)).toBeUndefined()
  expect(delivery.updates.reached(2)).toBe(secondFrame)
  expect(await settledYet(secondFrame)).toBe('waiting')

  // Leaving the page later doesn't release them either.
  delivery.abort()
  expect(await settledYet(secondFrame)).toBe('waiting')
})

test('a missing frame first requested during the final Redux dispatch triggers recovery once', async () => {
  const browser = createStore(route)
  const recover = vi.fn()
  const delivery = controlledDelivery(browser, recover)
  const attached = delivery.attach()

  let waiting: Promise<void> | undefined
  const unsubscribe = browser.subscribe(() => {
    waiting = delivery.updates.reached(1)
  })
  delivery.end()
  await attached
  unsubscribe()

  expect(recover).toHaveBeenCalledExactlyOnceWith(new Error('The update stream ended before the frames a view needs.'))
  expect(delivery.updates.reached(1)).toBe(waiting)
  expect(await settledYet(waiting)).toBe('waiting')
  expect(recover).toHaveBeenCalledOnce()
})

test('a view that asks for an update frame after the stream ended without it waits while the delivery recovers', async () => {
  const browser = createStore(route, createStore(route).getState())
  const recover = vi.fn()
  const delivery = controlledDelivery(browser, recover)
  const attached = delivery.attach()

  delivery.send({ slices: { visits: 1 } })
  delivery.end()
  await attached
  expect(delivery.updates.reached(1)).toBeUndefined()
  await setImmediate()
  expect(recover).not.toHaveBeenCalled()

  // A deferred view asks for its frames during render. Recovery starts once, after the render.
  const secondFrame = delivery.updates.reached(2)
  expect(delivery.updates.reached(2)).toBe(secondFrame)
  expect(delivery.updates.reached(3)).toBeInstanceOf(Promise)
  expect(recover).not.toHaveBeenCalled()

  expect(await settledYet(secondFrame)).toBe('waiting')
  expect(recover).toHaveBeenCalledExactlyOnceWith(new Error('The update stream ended before the frames a view needs.'))
})

test('a view that asks for an update frame after its finished delivery retires renders with the state it has', async () => {
  const browser = createStore(route, createStore(route).getState())
  const recover = vi.fn()
  const delivery = controlledDelivery(browser, recover)
  const attached = delivery.attach()

  delivery.end()
  await attached
  delivery.abort()

  expect(delivery.updates.reached(1)).toBeUndefined()
  await setImmediate()
  expect(recover).not.toHaveBeenCalled()
})

test('a hydrating view waits for the document store to apply its update frame', async () => {
  const server = createStore(route)
  const initial = server.getState()
  const updates = new StateUpdates(server)
  const slots = new DocumentSlots(server, initial, updates)
  const model = slots.content(null)
  const browser = receiveDocument(
    { ...model, updates: updates.stream },
    {
      mode: 'browser',
      createStore: (location, snapshot) => createStore(location, { ...initial, ...snapshot }),
      onError: rethrow,
      signal: new AbortController().signal,
    },
  )

  // Finishing the slots takes the document snapshot. A later dispatch reaches the browser as an update frame.
  slots.finish()
  const firstFrame = browser.delivery.updates.reached(1)
  expect(firstFrame).toBeInstanceOf(Promise)

  server.dispatch(visits.actions.increment())
  updates.close()

  await firstFrame
  expect((await browser.store).getState()).toMatchObject({ visits: 1 })
})

test('a hydrating view keeps waiting, and the document reports the error, when its update stream fails', async () => {
  const server = createStore(route)
  const initial = server.getState()
  const slots = new DocumentSlots(server, initial, new StateUpdates(server))
  const model = slots.content(null)
  slots.finish()

  const failure = new Error('The update stream failed')
  let fail!: () => void
  const updates = new ReadableStream<StateChanges>({
    start(controller) {
      fail = () => controller.error(failure)
    },
  })

  const onError = vi.fn()
  const browser = receiveDocument(
    { ...model, updates },
    {
      mode: 'browser',
      createStore: (location, snapshot) => createStore(location, { ...initial, ...snapshot }),
      onError,
      signal: new AbortController().signal,
    },
  )
  await browser.store
  const firstFrame = browser.delivery.updates.reached(1)

  fail()
  await vi.waitFor(() => expect(onError).toHaveBeenCalledExactlyOnceWith(failure))
  expect(await settledYet(firstFrame)).toBe('waiting')
})

test('the first document snapshot records the server slices that a later refresh may reset', async () => {
  const server = createStore(route)
  const initial = server.getState()
  server.dispatch(visits.actions.increment())

  const updates = new StateUpdates(server)
  const slots = new DocumentSlots(server, initial, updates)
  const model = slots.content(null)
  slots.finish()

  const { store } = receiveDocument(
    { ...model, updates: updates.stream },
    {
      mode: 'browser',
      createStore: (route, snapshot) => createStore(route, { ...initial, ...snapshot }),
      onError: rethrow,
      signal: new AbortController().signal,
    },
  )
  const browser = await store
  expect(browser.getState()).toMatchObject({ visits: 1, waypoint: { serverSlices: ['visits'] } })
  browser.dispatch(refreshDelivery({ slices: {} }, initial))
  expect(browser.getState()).toMatchObject({ visits: 0 })
})

test('a document without component modules sends changes after its last slot when the stream closes', async () => {
  const server = createStore(route)
  const updates = new StateUpdates(server)
  const slots = new DocumentSlots(server, server.getState(), updates)
  const { snapshot } = slots.content(null)

  server.dispatch(visits.actions.increment())
  slots.finish()

  // Flight can still be encoding deferred loader fields after SSR finishes the slots.
  server.dispatch(visits.actions.increment())
  updates.close()

  expect(await snapshot).toMatchObject({ state: { visits: 1 } })
  const reader = updates.stream.getReader()
  expect(await reader.read()).toEqual({ value: { slices: { visits: 2 } }, done: false })
  expect((await reader.read()).done).toBe(true)
})

/** An update frame from a component response: one settled RTK Query entry and no whole slices. */
function alphaTasksFrame(data: number): StateChanges {
  const entry = { status: 'fulfilled', endpointName: 'getOpenTasks', originalArgs: 'alpha', data } as const
  return { slices: {}, queries: { projectsApi: { 'getOpenTasks("alpha")': entry } } }
}

/** Read a component response's update frames, whose arrival, end, and abort the test controls. */
function controlledComponentUpdates(store: DocumentStore, recover: (error: unknown) => void = rethrow) {
  const page = new AbortController()
  let controller!: ReadableStreamDefaultController<StateChanges>
  let canceled = false
  const stream = new ReadableStream<StateChanges>({
    start(streamController) {
      controller = streamController
    },
    cancel() {
      canceled = true
    },
  })

  const updates = readStateUpdates(stream, page.signal)

  return {
    updates,
    attach: () => updates.attachQueries(store, 1, recover),
    send: (frame: StateChanges) => controller.enqueue(frame),
    end: () => controller.close(),
    fail: () => controller.error(new Error('The update stream failed')),
    abort: () => page.abort(),
    isCanceled: () => canceled,
  }
}

test('a component response sends only RTK Query entries and reports the whole slices it leaves out', async () => {
  const server = createQueryStore(route)
  const dropSlices = vi.fn()
  const updates = new StateUpdates(server, dropSlices)

  updates.capture()
  server.dispatch(visits.actions.increment())
  await server.dispatch(projectsApi.endpoints.getOpenTasks.initiate('alpha'))
  updates.close()

  const frames = []
  for await (const frame of updates.stream) frames.push(frame)

  expect(frames).toStrictEqual([{ slices: {}, queries: { projectsApi: alphaTasks } }])
  expect(dropSlices).toHaveBeenCalledExactlyOnceWith(['visits'])
})

test('a component response sends no frame for a change that only replaces whole slices', async () => {
  const server = createStore(route)
  const dropSlices = vi.fn()
  const updates = new StateUpdates(server, dropSlices)

  updates.capture()
  server.dispatch(visits.actions.increment())
  server.dispatch({ type: 'edit' })
  expect(updates.mark()).toBe(0)
  updates.close()

  const frames = []
  for await (const frame of updates.stream) frames.push(frame)

  expect(frames).toEqual([])
  expect(dropSlices).toHaveBeenCalledExactlyOnceWith(['visits', 'draft'])
})

test('a component reader applies RTK Query results to the shown page without starting or finishing a delivery', async () => {
  const browser = createQueryStore(route)
  const routeDelivery = startDelivery(route, { slices: {} })
  browser.dispatch(routeDelivery)
  const page = browser.getState().waypoint

  const component = controlledComponentUpdates(browser)
  const attached = component.attach()

  component.send(alphaTasksFrame(3))
  component.end()
  await attached

  expect(selectAlphaTasks(browser.getState())).toMatchObject({ status: 'fulfilled', data: 3 })
  expect(component.updates.reached(1)).toBeUndefined()

  // The route's own delivery is still the one in progress.
  expect(browser.getState().waypoint).toBe(page)
  expect(page).toMatchObject({ delivery: { id: routeDelivery.meta } })
})

test('a component reader stops applying RTK Query results once its page goes away', async () => {
  const browser = createQueryStore(route)
  const component = controlledComponentUpdates(browser)
  const attached = component.attach()

  component.send(alphaTasksFrame(3))
  await setImmediate()
  expect(selectAlphaTasks(browser.getState())).toMatchObject({ data: 3 })

  // The next frame is already on its way when the page goes away.
  component.send(alphaTasksFrame(5))
  component.abort()
  await attached

  expect(selectAlphaTasks(browser.getState())).toMatchObject({ data: 3 })
  expect(component.isCanceled()).toBe(true)
})

test('a component reader recovers when its update stream fails, and a view waiting for a later frame keeps waiting', async () => {
  const browser = createQueryStore(route)
  const recover = vi.fn()
  const component = controlledComponentUpdates(browser, recover)
  const attached = component.attach()
  const secondFrame = component.updates.reached(2)

  component.send(alphaTasksFrame(3))
  await setImmediate()
  component.fail()
  await attached

  expect(recover).toHaveBeenCalledExactlyOnceWith(new Error('The update stream failed'))
  expect(selectAlphaTasks(browser.getState())).toMatchObject({ data: 3 })
  expect(component.updates.reached(1)).toBeUndefined()
  expect(await settledYet(secondFrame)).toBe('waiting')
})
