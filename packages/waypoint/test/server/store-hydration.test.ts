import type { Middleware, UnknownAction } from '@reduxjs/toolkit'

import type { DeliveredQuery, QueryChanges } from '../../src/internal/hydration'

import { combineReducers, configureStore, isAction } from '@reduxjs/toolkit'
import { createApi, fakeBaseQuery, setupListeners } from '@reduxjs/toolkit/query'
import { describe, expect, test } from 'vitest'

import {
  deliverChanges,
  deliverComponentQueries,
  deliverQueries,
  finishDelivery,
  refreshDelivery,
  startDelivery,
  stateChanges,
  updateDelivery,
  withDocumentHydration,
  withoutQuerySlices,
} from '../../src/internal/hydration'
import { defineStore } from '../../src/store'

const route = { pathname: '/projects/42', pattern: '/projects/:id' }

type Summary = { id: string; openTasks: number }

const projectsApi = createApi({
  reducerPath: 'projectsApi',
  baseQuery: fakeBaseQuery<{ status: number }>(),
  endpoints: (build) => ({
    getSummary: build.query<Summary, string>({
      queryFn: (id) => (id === 'missing' ? { error: { status: 404 } } : { data: { id, openTasks: id.length } }),
    }),
    // The browser's own activity request stays open in these tests.
    getActivity: build.query<string[], string>({ queryFn: () => new Promise(() => {}) }),
  }),
})

const wholeSlices = {
  visits: (state = 0, action: UnknownAction) => (action.type === 'visit' ? state + 1 : state),
  draft: (state = '', action: UnknownAction) => {
    if (action.type === 'edit') return 'Edited locally'
    if (action.type === 'undo') return ''
    return state
  },
}

function createReducer(apiSlice: { projectsApi?: typeof projectsApi.reducer }) {
  return withDocumentHydration(combineReducers({ waypoint: (state = route) => state, ...wholeSlices, ...apiSlice }))
}

function createQueryStore(...middleware: Middleware[]) {
  return defineStore({
    reducer: { ...wholeSlices, [projectsApi.reducerPath]: projectsApi.reducer },
    middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(projectsApi.middleware, ...middleware),
    apis: [projectsApi],
  })(route)
}

/** Run summary requests in a fresh server store and return the changes its response delivers. */
async function serverChanges(...ids: string[]) {
  const server = createQueryStore()
  const before = server.getState()
  await Promise.all(ids.map((id) => server.dispatch(projectsApi.endpoints.getSummary.initiate(id))))
  server.dispatch({ type: 'visit' })

  return { changes: stateChanges(before, server), state: server.getState() }
}

// Whole slices follow the same rules whether or not an RTK Query API slice sits beside them.
describe.each([
  ['without an RTK Query API', {}],
  ['beside an RTK Query API', { [projectsApi.reducerPath]: projectsApi.reducer }],
])('whole slices %s', (_, apiSlice) => {
  const reduce = createReducer(apiSlice)

  test('assigning an initial value conveys no slice ownership at commit', () => {
    const store = configureStore({ reducer: reduce })
    const initial = store.getState()
    store.dispatch({ type: 'edit' })
    store.dispatch({ type: 'undo' })
    expect(stateChanges(initial, store)).toEqual({ slices: {} })
  })

  test('replays serialized delivery actions from a saved Redux state', () => {
    const initial = reduce(undefined, { type: 'init' })
    const delivery = startDelivery(route, { slices: {} })
    const recordedUpdate = {
      type: '@@waypoint/delivery/restore',
      payload: { slices: { draft: 'Remote', visits: 1 } },
      meta: delivery.meta,
    }
    expect(updateDelivery(delivery.meta, recordedUpdate.payload)).toEqual(recordedUpdate)

    const actions = [delivery, { type: 'edit' }, { type: 'undo' }, recordedUpdate, finishDelivery(delivery.meta)]
    const recorded: UnknownAction[] = JSON.parse(JSON.stringify(actions))

    const saved = recorded.slice(0, 3).reduce((state, action) => reduce(state, action), initial)
    const restored = reduce(structuredClone(saved), recorded[3]!)
    expect(restored.visits).toBe(1)
    expect(restored.draft).toBe('')

    const finished = reduce(restored, recorded[4]!)
    expect(withoutQuerySlices(finished)).toEqual({
      waypoint: { ...route, localEdits: ['draft'], serverSlices: ['visits'] },
      visits: 1,
      draft: '',
    })
    expect(reduce(saved, structuredClone(actions[3]!))).toEqual(restored)
    expect(actions.reduce((state, action) => reduce(state, action), initial)).toEqual(finished)
  })

  test('a refresh keeps local edits before, between and during deliveries', () => {
    const first = startDelivery(route, { slices: {} })
    const refresh = refreshDelivery({ slices: { draft: 'New draft', visits: 2 } }, {})
    const initial = reduce(undefined, { type: 'init' })
    const document = reduce(initial, first)

    // Server changes do not establish local ownership. The user's later edit does.
    const fromServer = reduce(document, updateDelivery(first.meta, { slices: { visits: 1 } }))
    const finished = reduce(fromServer, finishDelivery(first.meta))
    const edited = reduce(finished, { type: 'edit' })
    const refreshed = reduce(edited, refresh)
    expect(refreshed).toMatchObject({ draft: 'Edited locally', visits: 2 })

    const undone = reduce(refreshed, { type: 'undo' })
    const visited = reduce(undone, { type: 'visit' })
    const streamed = reduce(visited, updateDelivery(refresh.meta, { slices: { draft: 'Late draft', visits: 20 } }))
    expect(streamed).toBe(visited)
    expect(streamed).toMatchObject({ draft: '', visits: 3 })

    expect(reduce(streamed, updateDelivery(first.meta, { slices: { visits: 99 } }))).toBe(streamed)
    expect(reduce(streamed, finishDelivery(first.meta))).toBe(streamed)

    // A new visit to the same URL follows ordinary navigation rules.
    const next = reduce(streamed, startDelivery(route, { slices: { draft: 'New page' } }))
    expect(next).toMatchObject({ draft: 'New page', waypoint: { localEdits: [] } })
  })

  test('a refresh reconciles previously delivered slices even when their new value is the reducer default', () => {
    const initial = reduce(undefined, { type: 'init' })
    // An ordinary navigation can keep an untouched browser slice from a different page.
    const previous = reduce(initial, startDelivery(route, { slices: { draft: 'Previous page', visits: 5 } }))
    const current = startDelivery(route, { slices: {} })
    const navigated = reduce(previous, current)
    expect(navigated).toMatchObject({ visits: 5, draft: 'Previous page' })
    expect(navigated.waypoint).not.toHaveProperty('serverSlices')

    // This page takes ownership of visits even though its frame matches the value the previous page left behind.
    const frame = updateDelivery(current.meta, { slices: { visits: 5 } })
    const delivered = reduce(navigated, frame)
    expect(reduce(delivered, frame)).toBe(delivered)

    const finished = reduce(delivered, finishDelivery(current.meta))

    const refresh = refreshDelivery({ slices: {} }, initial)
    const refreshed = reduce(finished, refresh)
    expect(refreshed).toMatchObject({ visits: 0, draft: 'Previous page' })

    // An edit during the request takes precedence over the same checkpoint.
    const edited = reduce(finished, { type: 'visit' })
    expect(reduce(edited, refresh)).toMatchObject({ visits: 6, draft: 'Previous page' })

    expect(reduce(refreshed, updateDelivery(current.meta, { slices: { visits: 9 } }))).toBe(refreshed)
  })
})

test('deliveries never replace an API slice, even when a payload names it', () => {
  const reduce = createReducer({ [projectsApi.reducerPath]: projectsApi.reducer })
  const initial = reduce(undefined, { type: 'init' })
  const foreign = projectsApi.reducer(undefined, { type: 'init' })

  const refresh = refreshDelivery({ slices: { projectsApi: foreign } }, { projectsApi: foreign })

  const navigated = reduce(initial, startDelivery(route, { slices: { projectsApi: foreign, visits: 1 } }))
  const refreshed = reduce(navigated, refresh)
  const updated = reduce(refreshed, updateDelivery(refresh.meta, { slices: { projectsApi: foreign } }))

  for (const state of [navigated, refreshed, updated]) expect(state.projectsApi).toBe(initial.projectsApi)
  expect(updated).toMatchObject({ visits: 1, waypoint: { serverSlices: ['visits'], localEdits: [] } })
})

test('RTK Query activity and delivered cache entries are never local edits or server slices', async () => {
  const browser = createQueryStore()
  const document = startDelivery(route, { slices: {} })
  deliverChanges(browser, document)

  const { changes } = await serverChanges('alpha', 'missing')
  deliverChanges(browser, updateDelivery(document.meta, changes))

  browser.dispatch(projectsApi.endpoints.getActivity.initiate('alpha'))
  setupListeners(browser.dispatch, (dispatch, { onFocusLost }) => {
    dispatch(onFocusLost())
    return () => {}
  })
  browser.dispatch({ type: 'edit' })

  expect(browser.getState().waypoint).toMatchObject({ localEdits: ['draft'], serverSlices: ['visits'] })
})

test.each(['navigation', 'refresh'])(
  'a %s keeps the browser cache entries, subscriptions and settings it did not deliver',
  async (delivery) => {
    const browser = createQueryStore()
    deliverChanges(browser, startDelivery(route, (await serverChanges('alpha')).changes))

    browser.dispatch(projectsApi.endpoints.getActivity.initiate('alpha'))
    setupListeners(browser.dispatch, (dispatch, { onFocusLost, onOffline }) => {
      dispatch(onFocusLost())
      dispatch(onOffline())
      return () => {}
    })

    const before = browser.getState().projectsApi
    const { changes, state } = await serverChanges('beta')
    const action =
      delivery === 'navigation' ? startDelivery(route, changes) : refreshDelivery(changes, withoutQuerySlices(state))
    deliverChanges(browser, action)

    const after = browser.getState().projectsApi
    expect(after.queries['getSummary("alpha")']).toBe(before.queries['getSummary("alpha")'])
    expect(after.queries['getActivity("alpha")']).toMatchObject({ status: 'pending' })
    expect(after.queries['getActivity("alpha")']).toBe(before.queries['getActivity("alpha")'])
    expect(after.queries['getSummary("beta")']).toMatchObject({ status: 'fulfilled', data: { openTasks: 4 } })
    expect(after.subscriptions).toBe(before.subscriptions)
    expect(after.config).toBe(before.config)
  },
)

test('replaying the logged actions, including the hydrated entries, reproduces the browser state', async () => {
  const logged: UnknownAction[] = []
  const log: Middleware = () => (next) => (action) => {
    if (isAction(action)) logged.push(action)
    return next(action)
  }

  const browser = createQueryStore(log)
  const document = startDelivery(route, (await serverChanges('alpha', 'missing')).changes)
  deliverChanges(browser, document)
  browser.dispatch({ type: 'edit' })
  deliverChanges(browser, updateDelivery(document.meta, (await serverChanges('beta')).changes))

  const reduce = createReducer({ [projectsApi.reducerPath]: projectsApi.reducer })
  const recorded: UnknownAction[] = JSON.parse(JSON.stringify(logged))
  const replayed = recorded.reduce((state, action) => reduce(state, action), reduce(undefined, { type: 'init' }))

  expect(replayed).toMatchObject({
    projectsApi: { queries: { 'getSummary("missing")': { status: 'rejected', error: { status: 404 } } } },
  })
  expect(replayed).toEqual(browser.getState())
})

describe('a component response', () => {
  /** Fulfilled summaries as a response delivers them, by project ID and number of open tasks. */
  function summaryQueries(openTasks: Record<string, number>): QueryChanges {
    const entries = Object.entries(openTasks).map(([id, count]) => [
      `getSummary("${id}")`,
      { status: 'fulfilled', endpointName: 'getSummary', originalArgs: id, data: { id, openTasks: count } } as const,
    ])
    return { projectsApi: Object.fromEntries(entries) }
  }

  /** A failed summary as a response delivers it. */
  function failedSummaryQuery(id: string, status: number): QueryChanges {
    const entry: DeliveredQuery = {
      status: 'rejected',
      endpointName: 'getSummary',
      originalArgs: id,
      error: { status },
      startedTimeStamp: 0,
    }
    return { projectsApi: { [`getSummary("${id}")`]: entry } }
  }

  /** A browser store in the middle of a route delivery, with an edited draft and a delivered summary. */
  async function browserDuringDelivery() {
    const logged: UnknownAction[] = []
    const log: Middleware = () => (next) => (action) => {
      if (isAction(action)) logged.push(action)
      return next(action)
    }

    const browser = createQueryStore(log)
    const document = startDelivery(route, { slices: {} })
    deliverChanges(browser, document)
    deliverChanges(browser, updateDelivery(document.meta, (await serverChanges('alpha')).changes))
    browser.dispatch({ type: 'edit' })
    logged.length = 0

    return { browser, document, logged }
  }

  test('adds its fulfilled and rejected cache entries to the page that is shown', async () => {
    const { browser } = await browserDuringDelivery()
    const alpha = browser.getState().projectsApi.queries['getSummary("alpha")']

    deliverQueries(browser, (await serverChanges('beta', 'missing')).changes.queries, 1)

    const { queries } = browser.getState().projectsApi
    expect(queries['getSummary("beta")']).toMatchObject({ status: 'fulfilled', data: { id: 'beta', openTasks: 4 } })
    expect(queries['getSummary("missing")']).toMatchObject({ status: 'rejected', error: { status: 404 } })
    expect(queries['getSummary("alpha")']).toBe(alpha)
  })

  test('leaves whole slices and the route delivery that is loading alone', async () => {
    const { browser, document, logged } = await browserDuringDelivery()
    const before = browser.getState()

    // The component's server store also changed a whole slice, which never reaches the browser this way.
    const { changes } = await serverChanges('beta', 'missing')
    expect(changes.slices).toHaveProperty('visits')
    deliverQueries(browser, changes.queries, 1)

    const after = browser.getState()
    expect(after.waypoint).toBe(before.waypoint)
    expect(after).toMatchObject({ visits: before.visits, draft: 'Edited locally' })
    expect(after.waypoint).toMatchObject({ delivery: { id: document.meta }, localEdits: ['draft'] })
    expect(logged.filter(({ type }) => type.startsWith('@@waypoint/'))).toEqual([
      deliverComponentQueries(changes.queries!),
    ])

    // The route delivery that was loading still applies its own changes and finishes.
    deliverChanges(browser, updateDelivery(document.meta, { slices: { visits: 7 } }))
    browser.dispatch(finishDelivery(document.meta))
    expect(browser.getState()).toMatchObject({ visits: 7, waypoint: { serverSlices: ['visits'] } })
    expect(browser.getState().waypoint).not.toHaveProperty('delivery')
  })

  test('with no cache entries changes nothing', async () => {
    const { browser, logged } = await browserDuringDelivery()
    const before = browser.getState()

    deliverQueries(browser, undefined, 1)

    expect(browser.getState()).toBe(before)
    expect(logged).toEqual([])
  })

  test("the page's own update frames never replace an entry that a component response delivered", async () => {
    const { browser, document, logged } = await browserDuringDelivery()

    deliverQueries(browser, summaryQueries({ beta: 4 }), 1)
    const pageFrame = { slices: { visits: 7 }, queries: summaryQueries({ beta: 9, gamma: 5 }) }
    deliverChanges(browser, updateDelivery(document.meta, pageFrame))

    const cached = browser.getState().projectsApi.queries
    expect(cached['getSummary("beta")']).toMatchObject({ data: { openTasks: 4 } })
    expect(cached['getSummary("gamma")']).toMatchObject({ data: { openTasks: 5 } })
    expect(browser.getState().visits).toBe(7)
    expect(logged.filter(updateDelivery.match)).toEqual([
      updateDelivery(document.meta, { slices: { visits: 7 }, queries: summaryQueries({ gamma: 5 }) }),
    ])
  })

  test("an earlier component response's failure leaves a later result alone", async () => {
    const { browser } = await browserDuringDelivery()

    deliverQueries(browser, summaryQueries({ beta: 4 }), 2)
    deliverQueries(browser, failedSummaryQuery('beta', 503), 1)

    const beta = browser.getState().projectsApi.queries['getSummary("beta")']
    expect(beta).toMatchObject({ status: 'fulfilled', data: { openTasks: 4 } })
    expect(beta).not.toHaveProperty('error')
  })

  test('a refresh starts the order over', async () => {
    const { browser } = await browserDuringDelivery()
    const openTasks = () => browser.getState().projectsApi.queries['getSummary("beta")']?.data

    deliverQueries(browser, summaryQueries({ beta: 4 }), 2)

    const refresh = refreshDelivery({ slices: {}, queries: summaryQueries({ beta: 9 }) }, {})
    deliverChanges(browser, refresh)
    expect(openTasks()).toMatchObject({ openTasks: 9 })

    deliverChanges(browser, updateDelivery(refresh.meta, { slices: {}, queries: summaryQueries({ beta: 10 }) }))
    expect(openTasks()).toMatchObject({ openTasks: 10 })

    deliverQueries(browser, summaryQueries({ beta: 11 }), 1)
    expect(openTasks()).toMatchObject({ openTasks: 11 })
  })
})
