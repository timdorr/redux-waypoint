import type { Middleware } from '@reduxjs/toolkit'

import type { Destination } from '../src/runtime/browser/fetch-destination'
import type { Delivery } from '../src/runtime/shared/delivery'
import type { ComponentFrame, StateChanges } from '../src/runtime/shared/flight-model'
import type { ReceivedUpdates } from '../src/runtime/shared/state-updates'

import { createApi, fakeBaseQuery } from '@reduxjs/toolkit/query'
import { finishDelivery, refreshDelivery, updateDelivery } from '@reduxjs/waypoint/internal/hydration'
import { serializeComponentInputs } from '@reduxjs/waypoint/internal/selection'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { defineStore } from '../../waypoint/src/store'
import { visits } from '../../waypoint/test/fixtures/visits'
import { deferred } from '../../waypoint/test/helpers/async'
import { createComponentLoads } from '../src/runtime/browser/component-loading'
import { fetchDestination } from '../src/runtime/browser/fetch-destination'
import { formQuery } from '../src/runtime/browser/get-form-navigation'
import { createNavigationController } from '../src/runtime/browser/navigation'
import { readDeliveryContent } from '../src/runtime/shared/delivery'
import { DocumentRequired } from '../src/runtime/shared/flight-model'
import { callAction } from '../src/runtime/shared/route-actions'
import { readStateUpdates } from '../src/runtime/shared/state-updates'

vi.mock('../src/runtime/browser/fetch-destination', () => ({ fetchDestination: vi.fn() }))
// Component requests here only redirect, so none of their answers reaches the Flight decoder.
vi.mock('@vitejs/plugin-rsc/browser', () => ({ createFromReadableStream: vi.fn() }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const home = { pathname: '/', pattern: '/' }
const createStore = defineStore({ reducer: { visits: visits.reducer } })

function browser(
  store = createStore(home, { waypoint: home, visits: 0 }),
  entryState: object = { waypointEntry: 'initial' },
  shownComponents?: () => string | undefined,
) {
  const url = new URL('https://example.org/')
  const fallback = deferred<URL>()

  const assign = (target: URL) => {
    // Moving to a fragment of the same page keeps the document, as in a browser.
    if (target.pathname + target.search === new URL(location.href).pathname + new URL(location.href).search) {
      location.href = target.href
    }
    fallback.resolve(target)
  }

  vi.stubGlobal('location', {
    href: url.href,
    origin: url.origin,
    // Component requests go to the page that their delivery shows.
    pathname: url.pathname,
    search: url.search,
    assign: vi.fn(assign),
    replace: vi.fn(fallback.resolve),
    reload: vi.fn(() => fallback.resolve(url)),
  })
  vi.stubGlobal('document', {
    activeElement: null,
    querySelector: () => null,
    getElementById: () => null,
    getElementsByName: () => [],
  })
  vi.stubGlobal('reportError', vi.fn())
  vi.stubGlobal('window', { scrollTo: vi.fn(), addEventListener: vi.fn() })
  const browserHistory = {
    state: entryState,
    pushState: vi.fn((_state: object, _unused: string, address?: string | URL) => {
      if (address) location.href = new URL(address, location.href).href
    }),
    replaceState: vi.fn((state: object, _unused?: string, address?: string | URL) => {
      browserHistory.state = state
      if (address) location.href = new URL(address, location.href).href
    }),
  }
  vi.stubGlobal('history', browserHistory)
  vi.stubGlobal('scrollX', 0)
  vi.stubGlobal('scrollY', 0)

  const initial = new AbortController()
  const shown = deferred<void>()
  const show = vi.fn((_delivery: Delivery, _pageIdentity: object) => shown.resolve())
  const { controller, mount } = createNavigationController(store, show, initial, shownComponents)

  return { store, initial, controller, mount, show, shown, fallback }
}

const next = new URL('https://example.org/next')

/** Let readers take the frames already queued on their streams. */
function nextTask() {
  return new Promise((resolve) => setTimeout(resolve))
}

/** Resolve with `'waiting'` if the promise is still pending after the next task, or `'settled'` otherwise. */
function settledYet(promise: Promise<unknown> | undefined) {
  return Promise.race([promise?.then(() => 'settled'), nextTask().then(() => 'waiting')])
}

function finishedUpdates() {
  return readStateUpdates(
    new ReadableStream<StateChanges>({
      start(controller) {
        controller.close()
      },
    }),
  )
}

type DestinationOptions = {
  signal?: AbortSignal
  updates?: ReceivedUpdates
  changes?: StateChanges
  components?: ReadableStream<ComponentFrame>
}

function destination(
  url = next,
  {
    signal = new AbortController().signal,
    updates = finishedUpdates(),
    changes = { slices: {} },
    components,
  }: DestinationOptions = {},
): Destination {
  const model = { root: url.pathname, ...(components && { components }) }

  return {
    url,
    route: { pathname: url.pathname, pattern: url.pathname },
    changes,
    delivery: { ...readDeliveryContent(model, { signal, onError: reportError }), updates },
  }
}

/** Receive these update frames before the destination commits. As in fetchDestination, the signal stops reading. */
async function earlyUpdates(signal: AbortSignal, ...frames: StateChanges[]) {
  // The stream stays open, so the delivery is still live after it commits.
  const stream = new ReadableStream<StateChanges>({
    start(controller) {
      for (const frame of frames) controller.enqueue(frame)
    },
  })
  const updates = readStateUpdates(stream, signal)
  await nextTask()

  return updates
}

/** Answer the next fetch with a destination that has already received these update frames. */
function respondWithUpdates(...frames: StateChanges[]) {
  vi.mocked(fetchDestination).mockImplementationOnce(async (url, signal) =>
    destination(url, { signal, updates: await earlyUpdates(signal, ...frames) }),
  )
}

function refreshedDestination(
  url: URL,
  { changes = { slices: {} }, ...options }: DestinationOptions = {},
): Destination {
  const result = destination(url, options)
  return { ...result, refreshCheckpoint: { state: { waypoint: result.route }, changes } }
}

test('the initial delivery stays live until its replacement commits', async () => {
  const { initial, controller, shown } = browser()
  const gate = deferred<Destination>()
  vi.mocked(fetchDestination).mockReturnValueOnce(gate.promise)

  controller.navigate('/next', false)
  expect(initial.signal.aborted).toBe(false)

  gate.resolve(destination())
  await shown.promise
  expect(initial.signal.aborted).toBe(true)
})

test('updates that arrive before a navigation commits are in the state of its first render', async () => {
  const { controller, store, show, shown } = browser()
  let visitsAtRender: number | undefined
  show.mockImplementationOnce(() => {
    visitsAtRender = store.getState().visits
    shown.resolve()
  })
  respondWithUpdates({ slices: { visits: 1 } }, { slices: { visits: 2 } })

  controller.navigate('/next', false)
  await shown.promise

  expect(visitsAtRender).toBe(2)
  expect(store.getState().waypoint).toHaveProperty('delivery')
})

test('a render failure after the store accepts a navigation applies each early update once', async () => {
  const { controller, store, show, fallback } = browser()
  const dispatch = vi.spyOn(store, 'dispatch')
  show.mockImplementationOnce(() => {
    throw new Error('The destination failed to render')
  })
  respondWithUpdates({ slices: { visits: 1 } }, { slices: { visits: 2 } })

  controller.navigate('/next', false)
  expect(await fallback.promise).toEqual(next)
  expect(location.replace).toHaveBeenCalledWith(next)

  // The aborted request stops the reader that the commit attached.
  await nextTask()

  const actions = dispatch.mock.calls.map(([action]) => action)
  expect(actions.filter(updateDelivery.match).map(({ payload }) => payload)).toEqual([
    { slices: { visits: 1 } },
    { slices: { visits: 2 } },
  ])
  expect(actions.filter(finishDelivery.match)).toHaveLength(1)
  expect(store.getState().waypoint).not.toHaveProperty('delivery')
})

test('a superseded response cannot install its component or update readers with a newer destination', async () => {
  const { controller, show, shown } = browser()
  const earlier = deferred<Destination>()
  const later = deferred<Destination>()
  vi.mocked(fetchDestination).mockReturnValueOnce(earlier.promise).mockReturnValueOnce(later.promise)

  controller.navigate('/next', false)
  const oldRequest = vi.mocked(fetchDestination).mock.lastCall![1]
  controller.navigate('/latest', false)
  const latestRequest = vi.mocked(fetchDestination).mock.lastCall![1]
  const latest = destination(new URL('/latest', next), {
    signal: latestRequest,
    components: new ReadableStream({
      start(frames) {
        frames.enqueue({ key: 'component', content: 'Latest component' })
        frames.close()
      },
    }),
  })
  later.resolve(latest)
  await shown.promise

  expect(oldRequest.aborted).toBe(true)
  expect(show).toHaveBeenCalledExactlyOnceWith(latest.delivery, controller.currentVisit())
  expect(show.mock.lastCall![0].frames?.read('component', false)).toBe('Latest component')

  earlier.resolve(destination(next, { signal: oldRequest }))
  await earlier.promise

  expect(show).toHaveBeenCalledTimes(1)
})

test('a fragment on a pending traversal destination still needs its page', async () => {
  const { controller, fallback } = browser()
  // In popstate browsers the address bar has moved to /next while the original page still shows.
  location.href = next.href
  const target = new URL('#notes', next)
  vi.mocked(fetchDestination).mockRejectedValueOnce(new DocumentRequired())

  controller.navigate(target.href, false)
  await fallback.promise

  expect(fetchDestination).toHaveBeenCalledWith(target, expect.any(AbortSignal), false, undefined)
  expect(location.href).toBe(target.href)
  expect(location.reload).toHaveBeenCalledOnce()
})

test('a failed history push keeps the displayed delivery live for document fallback', async () => {
  const { controller, initial, fallback } = browser()
  vi.mocked(fetchDestination).mockResolvedValueOnce(destination())
  vi.mocked(history.pushState).mockImplementationOnce(() => {
    throw new Error('History rejected the push')
  })

  controller.navigate('/next', false)
  const request = vi.mocked(fetchDestination).mock.lastCall![1]

  expect(await fallback.promise).toEqual(next)
  expect(location.assign).toHaveBeenCalledWith(next)
  expect(initial.signal.aborted).toBe(false)
  expect(request.aborted).toBe(true)
})

test('starting another visit during Redux dispatch preserves its pending state', async () => {
  const { controller, store, shown } = browser()
  const later = deferred<Destination>()
  vi.mocked(fetchDestination).mockResolvedValueOnce(destination()).mockReturnValueOnce(later.promise)
  const stop = store.subscribe(() => {
    stop()
    controller.navigate('/later', false)
  })

  controller.navigate('/next', false)
  const first = vi.mocked(fetchDestination).mock.lastCall![1]
  await shown.promise
  expect(store.getState().waypoint.pathname).toBe('/next')
  expect(controller.getSnapshot()).toEqual({ state: 'loading', destination: '/later', action: 'push' })
  expect(first.aborted).toBe(false)

  const idle = deferred<void>()
  const unsubscribe = controller.subscribe(() => {
    if (controller.getSnapshot().state === 'idle') idle.resolve()
  })
  try {
    later.resolve(destination(new URL('/later', next)))
    await idle.promise
    expect(store.getState().waypoint.pathname).toBe('/later')
    expect(first.aborted).toBe(true)
  } finally {
    unsubscribe()
  }
})

test.each(['before', 'after'] as const)(
  'a failure %s reduction retires both deliveries at document fallback',
  async (phase) => {
    const { store, initial, controller, fallback } = browser()
    respondWithUpdates()
    const dispatch = store.dispatch
    vi.spyOn(store, 'dispatch').mockImplementationOnce((action) => {
      if (phase === 'after') dispatch(action)
      throw new Error('Rejected by middleware')
    })

    controller.navigate('/next', false)
    const request = vi.mocked(fetchDestination).mock.lastCall![1]
    expect(await fallback.promise).toEqual(next)
    expect(location.replace).toHaveBeenCalledWith(next)
    expect(initial.signal.aborted).toBe(true)
    expect(request.aborted).toBe(true)
    expect(store.getState().waypoint).not.toHaveProperty('delivery')
  },
)

test('only a refresh names the loadable components the page shows', async () => {
  const shownComponents = vi.fn(() => 'shown components')
  const { controller, shown } = browser(undefined, undefined, shownComponents)
  const here = new URL(location.href)
  vi.mocked(fetchDestination).mockResolvedValueOnce(refreshedDestination(here))

  await controller.revalidate()
  await shown.promise

  const request = vi.mocked(fetchDestination).mock.lastCall![1]
  expect(fetchDestination).toHaveBeenCalledWith(here, request, true, 'shown components')

  vi.mocked(fetchDestination).mockResolvedValueOnce(destination())
  controller.navigate('/next', false)

  expect(vi.mocked(fetchDestination).mock.lastCall).toEqual([next, expect.any(AbortSignal), false, undefined])
  expect(shownComponents).toHaveBeenCalledOnce()
})

test('a page the browser restores from its back/forward cache refreshes to stream again', async () => {
  const { mount, initial, shown } = browser()
  mount()
  const listener = (type: string) => vi.mocked(window.addEventListener).mock.calls.find(([name]) => name === type)?.[1]
  const pagehide = listener('pagehide')
  const pageshow = listener('pageshow')
  if (typeof pagehide !== 'function' || typeof pageshow !== 'function') throw new Error('Expected page listeners')

  // The first show of a page is no restore.
  pageshow(Object.assign(new Event('pageshow'), { persisted: false }))
  expect(fetchDestination).not.toHaveBeenCalled()

  pagehide(new Event('pagehide'))
  expect(initial.signal.aborted).toBe(true)

  const here = new URL(location.href)
  vi.mocked(fetchDestination).mockResolvedValueOnce(refreshedDestination(here))
  pageshow(Object.assign(new Event('pageshow'), { persisted: true }))
  await shown.promise

  expect(fetchDestination).toHaveBeenCalledWith(here, expect.any(AbortSignal), true, undefined)
})

test('a refresh keeps the page usable and commits without changing history or scroll', async () => {
  const { controller, store, initial, show, shown } = browser()
  const refresh = deferred<Destination>()
  const here = new URL(location.href)
  vi.mocked(fetchDestination).mockReturnValueOnce(refresh.promise)

  controller.revalidate()
  expect(controller.getSnapshot()).toEqual({ state: 'loading', destination: '/', action: 'revalidate' })
  expect(show).not.toHaveBeenCalled()
  expect(initial.signal.aborted).toBe(false)

  const request = vi.mocked(fetchDestination).mock.lastCall![1]
  expect(fetchDestination).toHaveBeenCalledWith(here, request, true, undefined)
  refresh.resolve(refreshedDestination(here))
  await shown.promise

  expect(controller.getSnapshot().state).toBe('idle')
  expect(store.getState().waypoint.pathname).toBe('/')
  expect(history.pushState).not.toHaveBeenCalled()
  expect(window.scrollTo).not.toHaveBeenCalled()
  expect(initial.signal.aborted).toBe(true)
})

test('a refresh failure keeps the committed delivery alive', async () => {
  const { controller, initial, show } = browser()
  const gate = deferred<Destination>()
  vi.mocked(fetchDestination).mockReturnValueOnce(gate.promise)
  controller.revalidate()

  gate.reject(new Error('The refresh failed'))
  await gate.promise.catch(() => {})
  expect(show).not.toHaveBeenCalled()
  expect(location.assign).not.toHaveBeenCalled()
  expect(location.replace).not.toHaveBeenCalled()
  expect(location.reload).not.toHaveBeenCalled()
  expect(initial.signal.aborted).toBe(false)
  expect(controller.getSnapshot().state).toBe('idle')
})

test('a refresh retires the previous delivery when middleware throws after forwarding it', async () => {
  const failAfterRefresh: Middleware = () => (next) => (action) => {
    const result = next(action)
    if (refreshDelivery.match(action)) throw new Error('Middleware failed after forwarding the refresh')

    return result
  }
  const createStore = defineStore({
    reducer: { visits: visits.reducer },
    middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(failAfterRefresh),
  })
  const { controller, initial, show, store } = browser(createStore(home))
  respondWithControlledUpdates()

  await controller.revalidate()

  const request = vi.mocked(fetchDestination).mock.lastCall![1]
  expect(request.aborted).toBe(true)
  expect(initial.signal.aborted).toBe(true)
  expect(store.getState().waypoint).not.toHaveProperty('delivery')
  expect(show).not.toHaveBeenCalled()
  expect(location.reload).not.toHaveBeenCalled()
  expect(controller.getSnapshot().state).toBe('idle')
})

test('a refresh that the server redirects or denies reloads the page', async () => {
  const { controller, show, fallback } = browser()
  vi.mocked(fetchDestination).mockRejectedValueOnce(new DocumentRequired())
  controller.revalidate()

  await fallback.promise
  expect(location.reload).toHaveBeenCalledOnce()
  expect(location.assign).not.toHaveBeenCalled()
  expect(location.replace).not.toHaveBeenCalled()
  expect(show).not.toHaveBeenCalled()
  expect(controller.getSnapshot().state).toBe('idle')
})

test('a redirected or denied refresh keeps the page once the address has changed', async () => {
  const { controller, initial } = browser()
  const gate = deferred<Destination>()
  vi.mocked(fetchDestination).mockReturnValueOnce(gate.promise)
  controller.revalidate()

  location.href = 'https://example.org/#marker'
  gate.reject(new DocumentRequired())
  await gate.promise.catch(() => {})
  expect(location.reload).not.toHaveBeenCalled()
  expect(initial.signal.aborted).toBe(false)
  expect(controller.getSnapshot().state).toBe('idle')
})

test('a refresh continues the visit it shows, while a navigation and a Back each start a new visit', async () => {
  const { controller, mount, show } = browser()
  mount()
  const popstate = vi.mocked(window.addEventListener).mock.calls.find(([type]) => type === 'popstate')?.[1]
  if (typeof popstate !== 'function') throw new Error('Expected a popstate listener')

  const here = new URL(location.href)
  const firstVisit = controller.currentVisit()

  // An action that redirects or declines its refresh compares visits, so a refresh must not end the one it shows.
  vi.mocked(fetchDestination).mockResolvedValueOnce(refreshedDestination(here))
  await controller.revalidate()
  expect(show).toHaveBeenCalledOnce()
  expect(controller.currentVisit()).toBe(firstVisit)
  expect(show.mock.lastCall![1]).toBe(firstVisit)

  vi.mocked(fetchDestination).mockResolvedValueOnce(destination())
  controller.navigate('/next', false)
  await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2))
  const nextVisit = controller.currentVisit()
  expect(nextVisit).not.toBe(firstVisit)
  expect(show.mock.lastCall![1]).toBe(nextVisit)

  // The browser has already moved back to the first entry, which keeps its Waypoint key.
  vi.mocked(fetchDestination).mockResolvedValueOnce(destination(here))
  history.replaceState({ waypointEntry: 'initial' }, '')
  location.href = here.href
  popstate(new Event('popstate'))
  await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(3))

  expect(fetchDestination).toHaveBeenLastCalledWith(here, expect.any(AbortSignal), false, undefined)
  expect(show.mock.lastCall![1]).toBe(controller.currentVisit())
  expect(controller.currentVisit()).not.toBe(nextVisit)
  expect(controller.currentVisit()).not.toBe(firstVisit)
})

test('a second refresh supersedes the first and a navigation supersedes both', async () => {
  const { controller, show, shown } = browser()
  const first = deferred<Destination>()
  const second = deferred<Destination>()
  const navigation = deferred<Destination>()
  vi.mocked(fetchDestination)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockReturnValueOnce(navigation.promise)

  controller.revalidate()
  const firstRequest = vi.mocked(fetchDestination).mock.lastCall![1]
  controller.revalidate()
  const secondRequest = vi.mocked(fetchDestination).mock.lastCall![1]
  expect(firstRequest.aborted).toBe(true)

  controller.navigate(next.href, false)
  controller.revalidate()
  expect(secondRequest.aborted).toBe(true)
  expect(fetchDestination).toHaveBeenCalledTimes(3)
  expect(controller.getSnapshot()).toEqual({ state: 'loading', destination: '/next', action: 'push' })

  const navigationRequest = vi.mocked(fetchDestination).mock.calls[2]![1]
  const navigated = destination(next, { signal: navigationRequest })
  navigation.resolve(navigated)
  await shown.promise
  const here = new URL('https://example.org/')
  first.resolve(refreshedDestination(here))
  second.resolve(refreshedDestination(here))
  await Promise.all([first.promise, second.promise])

  expect(show).toHaveBeenCalledExactlyOnceWith(navigated.delivery, controller.currentVisit())
  expect(history.pushState).toHaveBeenCalledOnce()
})

test('a refresh cannot replace the current page with a different route', async () => {
  const { controller, initial, show } = browser()
  const changed = refreshedDestination(new URL(location.href))
  changed.route = { pathname: '/', pattern: '/*' }
  const gate = deferred<Destination>()
  vi.mocked(fetchDestination).mockReturnValueOnce(gate.promise)

  controller.revalidate()
  gate.resolve(changed)
  await gate.promise

  expect(show).not.toHaveBeenCalled()
  expect(location.assign).not.toHaveBeenCalled()
  expect(initial.signal.aborted).toBe(false)
  expect(controller.getSnapshot().state).toBe('idle')
})

/** Answer the next fetch with a destination whose update stream the test ends or breaks. */
function respondWithControlledUpdates() {
  let controller!: ReadableStreamDefaultController<StateChanges>
  const stream = new ReadableStream<StateChanges>({
    start(streamController) {
      controller = streamController
    },
  })
  const received = deferred<ReceivedUpdates>()

  vi.mocked(fetchDestination).mockImplementationOnce(async (url, signal, revalidate) => {
    const updates = readStateUpdates(stream, signal)
    received.resolve(updates)

    return revalidate ? refreshedDestination(url, { signal, updates }) : destination(url, { signal, updates })
  })

  return {
    received: received.promise,
    end: () => controller.close(),
    fail: () => controller.error(new Error('The update stream failed')),
  }
}

test.each([
  ['navigation', 'fails', 'before', 'fail'],
  ['navigation', 'fails', 'after', 'fail'],
  ['navigation', 'ends early', 'after', 'end'],
  ['refresh', 'fails', 'after', 'fail'],
  ['refresh', 'ends early', 'after', 'end'],
] as const)('a %s reloads the page when its update stream %s %s it commits', async (visit, _, when, stop) => {
  const { controller, show, shown, fallback } = browser()
  const updates = respondWithControlledUpdates()

  if (when === 'before') updates[stop]()
  if (visit === 'refresh') controller.revalidate()
  else controller.navigate('/next', false)
  await shown.promise

  // A presented view waits for the frame the server sent ahead of it.
  const waiting = (await updates.received).reached(1)
  if (when === 'after') updates[stop]()
  await fallback.promise

  expect(show).toHaveBeenCalledOnce()
  expect(reportError).toHaveBeenCalledOnce()
  expect(location.reload).toHaveBeenCalledOnce()
  expect(location.assign).not.toHaveBeenCalled()
  expect(location.replace).not.toHaveBeenCalled()
  expect(await settledYet(waiting)).toBe('waiting')
})

test('a navigation reloads the page when a view asks for an update frame after the stream ended without it', async () => {
  const { controller, shown, fallback } = browser()
  const updates = respondWithControlledUpdates()
  controller.navigate('/next', false)
  await shown.promise

  updates.end()
  await nextTask()
  expect(reportError).not.toHaveBeenCalled()

  const waiting = (await updates.received).reached(1)
  await fallback.promise

  expect(reportError).toHaveBeenCalledOnce()
  expect(location.reload).toHaveBeenCalledOnce()
  expect(await settledYet(waiting)).toBe('waiting')
})

test('a failure that repeats after its page reloads only reports the error', async () => {
  const { controller, shown, fallback } = browser()
  const updates = respondWithControlledUpdates()
  controller.revalidate()
  await shown.promise
  updates.fail()
  await fallback.promise
  expect(location.reload).toHaveBeenCalledOnce()

  // The browser keeps the entry's history state through the reload.
  const reloaded = browser(undefined, history.state)
  const repeated = respondWithControlledUpdates()
  reloaded.controller.revalidate()
  await reloaded.shown.promise
  repeated.fail()
  await nextTask()

  expect(reportError).toHaveBeenCalledOnce()
  expect(location.reload).not.toHaveBeenCalled()
})

test.each([
  ['push', false],
  ['replace', true],
] as const)('a failed delivery leaves its page to a %s navigation that is already loading', async (action, replace) => {
  const { controller, shown } = browser()
  const updates = respondWithControlledUpdates()
  controller.navigate('/next', false)
  await shown.promise

  vi.mocked(fetchDestination).mockReturnValueOnce(new Promise(() => {}))
  controller.navigate('/later', replace)
  updates.fail()
  await nextTask()

  expect(reportError).toHaveBeenCalledOnce()
  expect(location.reload).not.toHaveBeenCalled()
  expect(controller.getSnapshot()).toEqual({ state: 'loading', destination: '/later', action })
})

test('a failed delivery reloads its page in place of a pending refresh', async () => {
  const { controller, shown, fallback } = browser()
  const updates = respondWithControlledUpdates()
  controller.navigate('/next', false)
  await shown.promise

  vi.mocked(fetchDestination).mockReturnValueOnce(new Promise(() => {}))
  controller.revalidate()
  const refresh = vi.mocked(fetchDestination).mock.lastCall![1]
  updates.fail()
  await fallback.promise

  expect(location.reload).toHaveBeenCalledOnce()
  expect(refresh.aborted).toBe(true)
  expect(controller.getSnapshot().state).toBe('idle')
})

test('the update stream of a replaced delivery can fail without a report or a reload', async () => {
  const { controller, show, shown } = browser()
  const updates = respondWithControlledUpdates()
  controller.navigate('/next', false)
  await shown.promise

  const replaced = deferred<void>()
  show.mockImplementationOnce(() => replaced.resolve())
  vi.mocked(fetchDestination).mockResolvedValueOnce(destination(new URL('/later', next)))
  controller.navigate('/later', false)
  await replaced.promise

  updates.fail()
  await nextTask()

  expect(reportError).not.toHaveBeenCalled()
  expect(location.reload).not.toHaveBeenCalled()
})

const projectsApi = createApi({
  reducerPath: 'projectsApi',
  baseQuery: fakeBaseQuery(),
  endpoints: (build) => ({
    getOpenTasks: build.query<number, string>({ queryFn: () => ({ data: 0 }) }),
  }),
})

const createQueryStore = defineStore({
  reducer: { visits: visits.reducer, [projectsApi.reducerPath]: projectsApi.reducer },
  middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(projectsApi.middleware),
  apis: [projectsApi],
})

/** The server's changes after a loader read a project's open task count. */
function openTasks(id: string, count: number): StateChanges {
  const key = `getOpenTasks(${JSON.stringify(id)})`
  return {
    slices: {},
    queries: {
      projectsApi: { [key]: { status: 'fulfilled', endpointName: 'getOpenTasks', originalArgs: id, data: count } },
    },
  }
}

test('a navigation applies the query results in its changes and early updates through RTK Query', async () => {
  const store = createQueryStore(home)
  const { controller, shown } = browser(store)
  vi.mocked(fetchDestination).mockImplementationOnce(async (url, signal) =>
    destination(url, {
      signal,
      updates: await earlyUpdates(signal, openTasks('beta', 4)),
      changes: openTasks('alpha', 3),
    }),
  )

  controller.navigate('/next', false)
  await shown.promise

  const { select } = projectsApi.endpoints.getOpenTasks
  expect(select('alpha')(store.getState())).toMatchObject({ status: 'fulfilled', data: 3 })
  expect(select('beta')(store.getState())).toMatchObject({ status: 'fulfilled', data: 4 })
})

test('a refresh applies the query results in its checkpoint and early updates through RTK Query', async () => {
  const store = createQueryStore(home)
  const { controller, shown } = browser(store)
  vi.mocked(fetchDestination).mockImplementationOnce(async (url, signal) =>
    refreshedDestination(url, {
      signal,
      updates: await earlyUpdates(signal, openTasks('beta', 4)),
      changes: openTasks('alpha', 3),
    }),
  )

  controller.revalidate()
  await shown.promise

  const { select } = projectsApi.endpoints.getOpenTasks
  expect(select('alpha')(store.getState())).toMatchObject({ status: 'fulfilled', data: 3 })
  expect(select('beta')(store.getState())).toMatchObject({ status: 'fulfilled', data: 4 })
})

test('a refresh that the store rejects keeps the page, and the query results it applied stay cached', async () => {
  const dropRefresh: Middleware = () => (next) => (action) => (refreshDelivery.match(action) ? undefined : next(action))
  const createRejectingStore = defineStore({
    reducer: { visits: visits.reducer, [projectsApi.reducerPath]: projectsApi.reducer },
    middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(projectsApi.middleware, dropRefresh),
    apis: [projectsApi],
  })
  const store = createRejectingStore(home)
  const { controller, initial, show } = browser(store)
  const refresh = deferred<Destination>()
  vi.mocked(fetchDestination).mockReturnValueOnce(refresh.promise)

  controller.revalidate()
  const changes = { ...openTasks('alpha', 3), slices: { visits: 99 } }
  refresh.resolve(refreshedDestination(new URL(location.href), { changes }))
  await refresh.promise

  expect(show).not.toHaveBeenCalled()
  expect(location.assign).not.toHaveBeenCalled()
  expect(location.replace).not.toHaveBeenCalled()
  expect(initial.signal.aborted).toBe(false)
  expect(controller.getSnapshot().state).toBe('idle')
  expect(store.getState().visits).toBe(0)

  const { select } = projectsApi.endpoints.getOpenTasks
  expect(select('alpha')(store.getState())).toMatchObject({ status: 'fulfilled', data: 3 })
})

/** A fetch the test answers when it chooses. */
type HeldFetch = {
  url: URL
  signal: AbortSignal
  revalidate: boolean
  /** Answer with the page at the fetch's URL, unless the test gives another answer. */
  respond(answer?: Destination): void
  fail(error: unknown): void
}

/** Hold every fetch until the test answers it, and list them in the order they started. */
function holdFetches() {
  const fetches: HeldFetch[] = []

  vi.mocked(fetchDestination).mockImplementation((url, signal, revalidate = false) => {
    const answer = deferred<Destination>()
    fetches.push({
      url,
      signal,
      revalidate,
      respond: (given) =>
        answer.resolve(given ?? (revalidate ? refreshedDestination(url, { signal }) : destination(url, { signal }))),
      fail: answer.reject,
    })

    return answer.promise
  })

  return fetches
}

/**
 * Answer a fetch, then let the controller commit it and start any refresh that follows. The commit schedules that
 * check after the first task this waits for.
 */
async function respond(fetch: HeldFetch | undefined) {
  fetch!.respond()
  await nextTask()
  await nextTask()
}

describe('after an action answers', () => {
  test('a native action answer lets an overlapping navigation commit, then refreshes its destination', async () => {
    const { controller, store } = browser()
    const fetches = holdFetches()
    const response = deferred<Response>()
    const post = vi.fn(() => response.promise)
    vi.stubGlobal('fetch', post)

    const actions = { owner: '0123456789abcdef0123456789abcdef', names: ['save'], url: '/' }
    const saving = callAction(controller, actions, 'save', {})
    controller.navigate('/next', false)
    response.resolve(new Response(null, { status: 204, headers: { 'X-Waypoint-Action-Result': 'native' } }))

    await expect(saving).rejects.toThrow(/Unexpected response.*204/)
    expect(fetches).toHaveLength(1)
    expect(fetches[0]!.signal.aborted).toBe(false)

    await respond(fetches[0])
    expect(store.getState().waypoint.pathname).toBe('/next')
    expect(fetches[1]).toMatchObject({ url: next, revalidate: true })
    await respond(fetches[1])
    expect(fetches).toHaveLength(2)
    expect(post).toHaveBeenCalledOnce()
  })

  test('the page refreshes once, and the action waits until the refresh commits', async () => {
    const { controller, show } = browser()
    const fetches = holdFetches()

    const refreshed = controller.revalidateAfterAction()
    await nextTask()
    expect(fetches).toMatchObject([{ url: new URL('https://example.org/'), revalidate: true }])
    expect(await settledYet(refreshed)).toBe('waiting')

    await respond(fetches[0])
    expect(await settledYet(refreshed)).toBe('settled')
    expect(show).toHaveBeenCalledOnce()
    expect(fetches).toHaveLength(1)
  })

  test('answers that arrive together share one refresh', async () => {
    const { controller } = browser()
    const fetches = holdFetches()

    const first = controller.revalidateAfterAction()
    const second = controller.revalidateAfterAction()
    await nextTask()
    await respond(fetches[0])

    expect(await settledYet(Promise.all([first, second]))).toBe('settled')
    expect(fetches).toHaveLength(1)
  })

  test('a navigation that is loading commits first, then its destination refreshes', async () => {
    const { controller, store } = browser()
    const fetches = holdFetches()

    controller.navigate('/next', false)
    const refreshed = controller.revalidateAfterAction()
    await nextTask()

    // The navigation keeps loading, since the user chose it after the action started.
    expect(fetches).toHaveLength(1)
    expect(fetches[0]!.signal.aborted).toBe(false)
    expect(controller.getSnapshot()).toEqual({ state: 'loading', destination: '/next', action: 'push' })

    // The server rendered the destination before the answer arrived, so it may not show the change.
    await respond(fetches[0])
    expect(store.getState().waypoint.pathname).toBe('/next')
    expect(await settledYet(refreshed)).toBe('waiting')
    expect(fetches[1]).toMatchObject({ url: next, revalidate: true })

    await respond(fetches[1])
    expect(await settledYet(refreshed)).toBe('settled')
    expect(store.getState().waypoint.pathname).toBe('/next')
  })

  test('a navigation that starts after the answer shows the change without a refresh', async () => {
    const { controller } = browser()
    const fetches = holdFetches()

    const refreshed = controller.revalidateAfterAction()
    controller.navigate('/next', false)
    await nextTask()
    await respond(fetches[0])

    expect(await settledYet(refreshed)).toBe('settled')
    expect(fetches).toMatchObject([{ url: next, revalidate: false }])
  })

  test('a refresh that started before the answer commits, and a second refresh follows for the answer', async () => {
    const { controller, show } = browser()
    const fetches = holdFetches()

    controller.revalidate()
    const refreshed = controller.revalidateAfterAction()
    await nextTask()
    expect(fetches[0]!.signal.aborted).toBe(false)

    await respond(fetches[0])
    expect(show).toHaveBeenCalledOnce()
    expect(await settledYet(refreshed)).toBe('waiting')

    await respond(fetches[1])
    expect(await settledYet(refreshed)).toBe('settled')
    expect(fetches).toHaveLength(2)
  })

  test('answers that arrive during an action’s refresh share the one refresh after it', async () => {
    const { controller } = browser()
    const fetches = holdFetches()

    const first = controller.revalidateAfterAction()
    await nextTask()
    const second = controller.revalidateAfterAction()
    const third = controller.revalidateAfterAction()
    await nextTask()
    expect(fetches).toHaveLength(1)

    // The first refresh shows the first change, and steady answers can't keep replacing it.
    await respond(fetches[0])
    expect(await settledYet(first)).toBe('settled')
    expect(await settledYet(Promise.race([second, third]))).toBe('waiting')

    await respond(fetches[1])
    expect(await settledYet(Promise.all([second, third]))).toBe('settled')
    expect(fetches).toHaveLength(2)
  })

  test('a navigation replaces an action’s refresh and shows the change when it commits', async () => {
    const { controller, store } = browser()
    const fetches = holdFetches()

    const refreshed = controller.revalidateAfterAction()
    await nextTask()
    controller.navigate('/next', false)
    expect(fetches[0]!.signal.aborted).toBe(true)

    await respond(fetches[1])
    expect(store.getState().waypoint.pathname).toBe('/next')
    expect(await settledYet(refreshed)).toBe('settled')
    expect(fetches).toHaveLength(2)
  })

  test('a refresh that a cancelled navigation replaced runs again for the page that stays', async () => {
    const { controller, store } = browser()
    const fetches = holdFetches()

    controller.navigate('/next', false)
    const refreshed = controller.revalidateAfterAction()
    await respond(fetches[0])
    expect(fetches[1]).toMatchObject({ url: next, revalidate: true })

    // The later navigation replaces the refresh, then ends without a commit when the address changes underneath it.
    controller.navigate('/later', false)
    location.href = 'https://example.org/next#notes'
    await respond(fetches[2])
    expect(store.getState().waypoint.pathname).toBe('/next')
    expect(await settledYet(refreshed)).toBe('waiting')

    expect(fetches[3]).toMatchObject({ url: new URL('https://example.org/next#notes'), revalidate: true })
    await respond(fetches[3])
    expect(await settledYet(refreshed)).toBe('settled')
  })

  test('a link to a fragment that cancels the navigation leaves the page to refresh', async () => {
    const { controller } = browser()
    const fetches = holdFetches()

    controller.navigate('/next', false)
    const refreshed = controller.revalidateAfterAction()
    await nextTask()
    expect(fetches).toHaveLength(1)

    // The browser only scrolls to a fragment of the same page, which still needs the change.
    controller.navigate('#notes', false)
    expect(location.assign).toHaveBeenCalledWith(new URL('https://example.org/#notes'))
    await nextTask()

    // The check waits until the browser has moved to the fragment, so the refresh reads the page's new address.
    expect(fetches[0]!.signal.aborted).toBe(true)
    expect(fetches[1]).toMatchObject({ url: new URL('https://example.org/#notes'), revalidate: true })
    await respond(fetches[1])
    expect(await settledYet(refreshed)).toBe('settled')
  })

  test.each([
    ['fails to load', (fetch: HeldFetch) => fetch.fail(new Error('The refresh failed'))],
    [
      'answers with a different route',
      (fetch: HeldFetch) => {
        const changed = refreshedDestination(fetch.url)
        changed.route = { pathname: '/', pattern: '/*' }
        fetch.respond(changed)
      },
    ],
    [
      'can’t reach the store',
      (fetch: HeldFetch, store: ReturnType<typeof browser>['store']) => {
        vi.spyOn(store, 'dispatch').mockImplementationOnce(() => {
          throw new Error('Rejected by middleware')
        })
        fetch.respond()
      },
    ],
  ])('a refresh that %s keeps the page and stops trying for the answers it would have shown', async (_case, end) => {
    const { controller, store, initial, show } = browser()
    const fetches = holdFetches()

    const first = controller.revalidateAfterAction()
    await nextTask()
    const second = controller.revalidateAfterAction()
    await nextTask()

    end(fetches[0]!, store)
    await nextTask()
    await nextTask()

    // The action ran, so its call can still succeed. The answer that arrived during the refresh gets its own.
    expect(await settledYet(first)).toBe('settled')
    expect(await settledYet(second)).toBe('waiting')
    expect(show).not.toHaveBeenCalled()
    expect(initial.signal.aborted).toBe(false)
    expect(location.assign).not.toHaveBeenCalled()
    expect(location.reload).not.toHaveBeenCalled()

    await respond(fetches[1])
    expect(await settledYet(second)).toBe('settled')
    expect(fetches).toHaveLength(2)
  })

  test('a refresh that the server redirects reloads the page and stops waiting for every answer', async () => {
    const { controller, fallback } = browser()
    const fetches = holdFetches()

    const first = controller.revalidateAfterAction()
    await nextTask()
    const second = controller.revalidateAfterAction()
    fetches[0]!.fail(new DocumentRequired())
    await fallback.promise
    await nextTask()

    // The reloaded document also reads the change that arrived during the refresh.
    expect(location.reload).toHaveBeenCalledOnce()
    expect(await settledYet(Promise.all([first, second]))).toBe('settled')
    expect(fetches).toHaveLength(1)
  })

  test('Back to an entry that Waypoint didn’t create reloads the page and stops waiting', async () => {
    const { controller, mount, fallback } = browser()
    const fetches = holdFetches()
    mount()
    const popstate = vi.mocked(window.addEventListener).mock.calls.find(([type]) => type === 'popstate')?.[1]
    if (typeof popstate !== 'function') throw new Error('Expected a popstate listener')

    controller.navigate('/next', false)
    const refreshed = controller.revalidateAfterAction()
    await nextTask()

    // The browser has already moved to the entry, which has no Waypoint key.
    history.replaceState(null, '')
    location.href = 'https://example.org/elsewhere'
    popstate(new Event('popstate'))
    await fallback.promise
    await nextTask()

    expect(location.reload).toHaveBeenCalledOnce()
    expect(fetches[0]!.signal.aborted).toBe(true)
    expect(await settledYet(refreshed)).toBe('settled')
    expect(fetches).toHaveLength(1)
  })

  test('leaving the document stops waiting, since the next one reads every change', async () => {
    const { controller, mount } = browser()
    const fetches = holdFetches()
    const unmount = mount()

    controller.navigate('/next', false)
    const refreshed = controller.revalidateAfterAction()
    unmount()
    await nextTask()

    expect(fetches[0]!.signal.aborted).toBe(true)
    expect(await settledYet(refreshed)).toBe('settled')
    expect(fetches).toHaveLength(1)
  })

  test('reloading the page after its delivery fails stops waiting, since the new document reads every change', async () => {
    const { controller, shown, fallback } = browser()
    const fetches = holdFetches()
    const updates = respondWithControlledUpdates()
    controller.navigate('/next', false)
    await shown.promise

    const refreshed = controller.revalidateAfterAction()
    await nextTask()
    expect(fetches).toMatchObject([{ revalidate: true }])

    updates.fail()
    await fallback.promise
    await nextTask()

    expect(location.reload).toHaveBeenCalledOnce()
    expect(await settledYet(refreshed)).toBe('settled')
    expect(fetches).toHaveLength(1)
  })

  /**
   * Start a navigation, then let an action answer while it loads. Return the answer's promise and a way to click a link
   * that the browser follows itself, as it does for a link with an explicit target.
   */
  async function answerWhileLoading() {
    const { controller } = browser()
    const fetches = holdFetches()
    controller.navigate('/next', false)
    const refreshed = controller.revalidateAfterAction()
    await nextTask()

    async function followNatively(href: string) {
      const link = {
        href,
        getAttribute: (name: string) => (name === 'target' ? '_self' : null),
        hasAttribute: () => false,
        relList: { contains: () => false },
      }
      const event = { cancelable: true, button: 0, currentTarget: link, preventDefault: vi.fn() }
      controller.follow(event as unknown as Parameters<typeof controller.follow>[0], false)

      // The browser follows the link and cancels the navigation that was loading.
      expect(event.preventDefault).not.toHaveBeenCalled()
      expect(fetches[0]!.signal.aborted).toBe(true)
    }

    return { fetches, refreshed, followNatively }
  }

  test.each([
    ['another page', 'https://example.org/other'],
    ['this page without a fragment', 'https://example.org/'],
  ])(
    'a link to %s that the browser loads stops waiting, since the new document reads every change',
    async (_, href) => {
      const { fetches, refreshed, followNatively } = await answerWhileLoading()

      await followNatively(href)
      await nextTask()

      expect(await settledYet(refreshed)).toBe('settled')
      expect(fetches).toHaveLength(1)
    },
  )

  test.each([
    ['a fragment of this page', 'https://example.org/#notes', 'https://example.org/#notes'],
    ['an email address', 'mailto:team@example.org', 'https://example.org/'],
  ])('a link to %s that keeps the document leaves the page to refresh', async (_, href, address) => {
    const { fetches, refreshed, followNatively } = await answerWhileLoading()

    await followNatively(href)
    location.href = address
    await nextTask()

    expect(await settledYet(refreshed)).toBe('waiting')
    expect(fetches[1]).toMatchObject({ url: new URL(address), revalidate: true })
    await respond(fetches[1])
    expect(await settledYet(refreshed)).toBe('settled')
    expect(fetches).toHaveLength(2)
  })

  test('a refresh that fails after the address changed runs again for the new address', async () => {
    const { controller } = browser()
    const fetches = holdFetches()

    const refreshed = controller.revalidateAfterAction()
    await nextTask()
    location.href = 'https://example.org/#notes'
    fetches[0]!.fail(new Error('The refresh failed'))
    await nextTask()
    await nextTask()

    expect(fetches[1]).toMatchObject({ url: new URL('https://example.org/#notes'), revalidate: true })
    await respond(fetches[1])
    expect(await settledYet(refreshed)).toBe('settled')
  })
})

describe('an action that redirects', () => {
  const projectActions = { owner: '0123456789abcdef0123456789abcdef', names: ['save'], url: '/' }

  /**
   * Call an action whose answer redirects to `to`. Return the answer's promise, which resolves once the page shows the
   * action's change. The page's own requests still go through the held fetches.
   */
  async function redirectFrom(controller: ReturnType<typeof browser>['controller'], to: string) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204, headers: { 'X-Waypoint-Redirect': to } })),
    )
    const answered = vi.spyOn(controller, 'revalidateAfterAction')

    expect(await callAction(controller, projectActions, 'save', undefined)).toEqual({
      status: 'redirect',
      location: to,
    })
    expect(answered).toHaveBeenCalledOnce()
    return { refreshed: answered.mock.results[0]!.value as Promise<void> }
  }

  test.each(['/next', '/next#top'])('shows the change when %s commits, with no refresh after it', async (to) => {
    const { controller, store } = browser()
    const fetches = holdFetches()

    const { refreshed } = await redirectFrom(controller, to)
    await nextTask()
    expect(fetches).toMatchObject([{ url: new URL(to, next), revalidate: false }])

    await respond(fetches[0])
    expect(store.getState().waypoint.pathname).toBe('/next')
    expect(await settledYet(refreshed)).toBe('settled')
    expect(location.assign).not.toHaveBeenCalled()
    expect(location.reload).not.toHaveBeenCalled()
    expect(fetches).toHaveLength(1)
  })

  test('to a fragment of the current page refreshes the page', async () => {
    const { controller } = browser()
    const fetches = holdFetches()

    const { refreshed } = await redirectFrom(controller, '#saved')
    expect(location.assign).toHaveBeenCalledWith(new URL('https://example.org/#saved'))
    await nextTask()

    expect(fetches).toMatchObject([{ url: new URL('https://example.org/#saved'), revalidate: true }])
    await respond(fetches[0])
    expect(await settledYet(refreshed)).toBe('settled')
    expect(fetches).toHaveLength(1)
  })

  test('an external redirect loads its document without refreshing the page it leaves', async () => {
    const to = 'https://accounts.example.com/sign-out'
    const { controller } = browser()
    const fetches = holdFetches()

    const { refreshed } = await redirectFrom(controller, to)
    await nextTask()

    // The new document reads the change, and a refresh of the old page could reload over it.
    expect(location.assign).toHaveBeenCalledWith(new URL(to, 'https://example.org/'))
    expect(await settledYet(refreshed)).toBe('settled')
    expect(fetches).toHaveLength(0)
    expect(location.reload).not.toHaveBeenCalled()
  })

  test('loads the document without a refresh when its navigation fails', async () => {
    const { controller } = browser()
    const fetches = holdFetches()

    const { refreshed } = await redirectFrom(controller, '/next')
    fetches[0]!.fail(new DocumentRequired())
    await nextTask()
    await nextTask()

    expect(location.assign).toHaveBeenCalledWith(next)
    expect(await settledYet(refreshed)).toBe('settled')
    expect(fetches).toHaveLength(1)
  })

  test('refreshes the page that stays when its navigation ends without a commit', async () => {
    const { controller, store } = browser()
    const fetches = holdFetches()

    const { refreshed } = await redirectFrom(controller, '/next')

    // The address changes while the redirect loads, so its navigation ends without a commit.
    location.href = 'https://example.org/#marker'
    await respond(fetches[0])

    expect(store.getState().waypoint.pathname).toBe('/')
    expect(await settledYet(refreshed)).toBe('waiting')
    expect(fetches[1]).toMatchObject({ url: new URL('https://example.org/#marker'), revalidate: true })

    await respond(fetches[1])
    expect(await settledYet(refreshed)).toBe('settled')
  })

  test.each([
    ['still loads', false],
    ['ended and the page is refreshing', true],
  ])('is answered by a later navigation while its own %s', async (_case, cancelled) => {
    const { controller, store } = browser()
    const fetches = holdFetches()

    const { refreshed } = await redirectFrom(controller, '/next')
    if (cancelled) {
      location.href = 'https://example.org/#marker'
      await respond(fetches[0])
      expect(fetches[1]).toMatchObject({ revalidate: true })
    }

    // The user's navigation replaces whatever is loading, and it started after the answer.
    controller.navigate('/later', false)
    expect(fetches.slice(0, -1).every(({ signal }) => signal.aborted)).toBe(true)
    await respond(fetches.at(-1))

    expect(store.getState().waypoint.pathname).toBe('/later')
    expect(await settledYet(refreshed)).toBe('settled')
    expect(fetches).toHaveLength(cancelled ? 3 : 2)
    expect(fetches.at(-1)).toMatchObject({ url: new URL('/later', next), revalidate: false })
  })
})

describe('a component request that redirects', () => {
  /**
   * Load a component for the delivery that `signal` ends, and hold its answer. `redirect()` answers as middleware that
   * sends the page to `to`. As in a browser, ending the request before it answers rejects it.
   */
  function componentRedirect({ store, controller }: ReturnType<typeof browser>, signal: AbortSignal, to: string) {
    const answer = deferred<Response>()
    vi.stubGlobal(
      'fetch',
      vi.fn((_page: string, init: RequestInit) => {
        init.signal?.addEventListener('abort', () => answer.reject(init.signal?.reason), { once: true })
        return answer.promise
      }),
    )

    const components = createComponentLoads(store, signal, controller)
    const entry = components.load('components/ProjectMembers.tsx', serializeComponentInputs({ project: 'alpha' }))

    return {
      entry,
      redirect: () => answer.resolve(new Response(null, { status: 204, headers: { 'X-Waypoint-Redirect': to } })),
    }
  }

  test.each(['/sign-in', 'https://accounts.example.com/sign-in'])(
    'to %s leaves a navigation that is loading, which commits where the user asked',
    async (to) => {
      const page = browser()
      const { initial, controller, store } = page
      const fetches = holdFetches()
      const { entry, redirect } = componentRedirect(page, initial.signal, to)

      controller.navigate('/next', false)
      redirect()
      await nextTask()

      expect(fetches).toHaveLength(1)
      expect(fetches[0]!.signal.aborted).toBe(false)
      expect(controller.getSnapshot()).toEqual({ state: 'loading', destination: '/next', action: 'push' })
      expect(location.assign).not.toHaveBeenCalled()

      await respond(fetches[0])
      expect(store.getState().waypoint.pathname).toBe('/next')
      expect(initial.signal.aborted).toBe(true)
      expect(await settledYet(entry.loaded)).toBe('waiting')
    },
  )

  test.each([
    ['nothing loads', false],
    ['the page refreshes', true],
  ])('moves the page it shows while %s', async (_case, refreshing) => {
    const page = browser()
    const { initial, controller, store } = page
    const fetches = holdFetches()
    const { redirect } = componentRedirect(page, initial.signal, '/sign-in')

    if (refreshing) void controller.revalidate()
    redirect()
    await nextTask()

    // A refresh keeps the page, so the redirect replaces it.
    expect(fetches).toHaveLength(refreshing ? 2 : 1)
    expect(fetches.slice(0, -1).every(({ signal }) => signal.aborted)).toBe(true)
    expect(fetches.at(-1)).toMatchObject({ url: new URL('/sign-in', next), revalidate: false })

    await respond(fetches.at(-1))
    expect(store.getState().waypoint.pathname).toBe('/sign-in')
  })

  test.each([
    ['refresh', '/'],
    ['navigation', '/next'],
  ])('after a %s replaces its delivery, moves no page', async (replacement, shows) => {
    const page = browser()
    const { initial, controller, store } = page
    const fetches = holdFetches()
    const { entry, redirect } = componentRedirect(page, initial.signal, '/sign-in')

    if (replacement === 'refresh') void controller.revalidate()
    else controller.navigate('/next', false)

    // Each answer resumes its reader one microtask later, so the replacement commits and ends the delivery before the
    // component request reads its redirect. The request's fetch has already resolved, so ending it can't reject it.
    fetches[0]!.respond()
    redirect()
    await nextTask()
    await nextTask()

    expect(initial.signal.aborted).toBe(true)
    expect(fetches).toHaveLength(1)
    expect(location.assign).not.toHaveBeenCalled()
    expect(store.getState().waypoint.pathname).toBe(shows)
    expect(await settledYet(entry.loaded)).toBe('waiting')
  })
})

describe('an action that doesn’t revalidate', () => {
  const projectActions = { owner: '0123456789abcdef0123456789abcdef', names: ['note'], url: '/' }

  /**
   * Call an action whose success declines the refresh. Its answer arrives when the test resolves `answered`, or right
   * away. The page's own requests still go through the held fetches.
   */
  function noteFrom(controller: ReturnType<typeof browser>['controller'], answered = Promise.resolve()) {
    const answer = Response.json(
      { data: { text: 'Saved' } },
      { headers: { 'X-Waypoint-Action-Result': 'success', 'X-Waypoint-Action-Revalidate': 'none' } },
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answered.then(() => answer)),
    )

    return callAction(controller, projectActions, 'note', { text: 'Saved' })
  }

  test('resolves without a refresh', async () => {
    const { controller, show } = browser()
    const fetches = holdFetches()

    expect(await noteFrom(controller)).toEqual({ status: 'success', data: { text: 'Saved' } })
    await nextTask()

    expect(fetches).toHaveLength(0)
    expect(show).not.toHaveBeenCalled()
  })

  test('refreshes the page after all when its result never arrives', async () => {
    const { controller } = browser()
    const fetches = holdFetches()
    const headers = {
      'Content-Type': 'application/json',
      'X-Waypoint-Action-Result': 'success',
      'X-Waypoint-Action-Revalidate': 'none',
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"data":', { headers })),
    )

    await expect(callAction(controller, projectActions, 'note', { text: 'Saved' })).rejects.toThrow(SyntaxError)
    await nextTask()

    expect(fetches).toMatchObject([{ url: new URL('https://example.org/'), revalidate: true }])
  })

  test('neither cancels nor delays the refresh that an earlier action is owed', async () => {
    const { controller } = browser()
    const fetches = holdFetches()

    const refreshed = controller.revalidateAfterAction()
    await nextTask()
    const saving = noteFrom(controller)
    expect(await settledYet(saving)).toBe('waiting')

    // The earlier answer's refresh keeps loading and settles that answer when it commits. It may have read the page
    // before this change, so one more refresh follows for it.
    expect(fetches[0]!.signal.aborted).toBe(false)
    await respond(fetches[0])
    expect(await settledYet(refreshed)).toBe('settled')
    expect(await settledYet(saving)).toBe('waiting')
    expect(fetches[1]).toMatchObject({ revalidate: true })

    await respond(fetches[1])
    expect(await saving).toMatchObject({ status: 'success' })
    expect(fetches).toHaveLength(2)
  })

  test('leaves a later answer to refresh the page as usual', async () => {
    const { controller } = browser()
    const fetches = holdFetches()

    await noteFrom(controller)
    const refreshed = controller.revalidateAfterAction()
    await nextTask()

    expect(fetches).toMatchObject([{ url: new URL('https://example.org/'), revalidate: true }])
    await respond(fetches[0])
    expect(await settledYet(refreshed)).toBe('settled')
    expect(fetches).toHaveLength(1)
  })

  test('still refreshes the destination of a navigation that was loading when it answered', async () => {
    const { controller, store } = browser()
    const fetches = holdFetches()

    // The server may have rendered the destination before the change, and only the page that called the action shows
    // the result itself.
    controller.navigate('/next', false)
    const saving = noteFrom(controller)
    expect(await settledYet(saving)).toBe('waiting')
    expect(fetches[0]!.signal.aborted).toBe(false)

    await respond(fetches[0])
    expect(store.getState().waypoint.pathname).toBe('/next')
    expect(fetches[1]).toMatchObject({ url: next, revalidate: true })

    await respond(fetches[1])
    expect(await saving).toMatchObject({ status: 'success' })
    expect(fetches).toHaveLength(2)
  })

  test('still refreshes a page the user moved to while it ran', async () => {
    const { controller, store } = browser()
    const fetches = holdFetches()
    const answered = deferred<void>()

    const saving = noteFrom(controller, answered.promise)
    controller.navigate('/next', false)
    await respond(fetches[0])
    expect(store.getState().waypoint.pathname).toBe('/next')

    answered.resolve()
    await vi.waitFor(() => expect(fetches[1]).toMatchObject({ url: next, revalidate: true }))

    await respond(fetches[1])
    expect(await saving).toMatchObject({ status: 'success' })
    expect(fetches).toHaveLength(2)
  })

  test('still refreshes after an explicit refresh that was loading when it answered', async () => {
    const { controller } = browser()
    const fetches = holdFetches()

    const revalidated = controller.revalidate()
    const saving = noteFrom(controller)
    expect(await settledYet(saving)).toBe('waiting')
    expect(fetches[0]!.signal.aborted).toBe(false)

    // The explicit refresh may have read the page before the change, since it started before the answer.
    await respond(fetches[0])
    await revalidated
    expect(fetches[1]).toMatchObject({ revalidate: true })

    await respond(fetches[1])
    expect(await saving).toMatchObject({ status: 'success' })
    expect(fetches).toHaveLength(2)
  })
})

test('GET searches preserve ordered entries, file names and native URL encoding', () => {
  const entries = new FormData()
  expect(formQuery(entries)).toBe('?')

  entries.append('tag', 'a +&~*')
  entries.append('line\nbreak', 'one\rtwo\r\nthree\nfour')
  entries.append('tag', '')
  entries.append('$waypoint-action:keep', 'yes')
  entries.append('file', new File(['contents'], 'my file.txt'))

  expect(formQuery(entries)).toBe(
    '?tag=a+%2B%26%7E*&line%0D%0Abreak=one%0D%0Atwo%0D%0Athree%0D%0Afour&tag=&%24waypoint-action%3Akeep=yes&file=my+file.txt',
  )
})
