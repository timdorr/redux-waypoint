import type { ModuleSelector } from '../../src/modules/selection-observer'

import { createApi, fakeBaseQuery } from '@reduxjs/toolkit/query'
import { setImmediate } from 'node:timers/promises'
import { expect, test, vi } from 'vitest'

import { deliverChanges, startDelivery, stateChanges } from '../../src/internal/hydration'
import { createSelectionReader, createRouteSelection } from '../../src/internal/route-selection'
import { createPromiseReader } from '../../src/modules/promise-reader'
import { defineStore } from '../../src/store'
import { deferred } from '../helpers/async'

test('keeps an initial projection only for the inputs that produced it', async () => {
  const createStore = defineStore({
    reducer: { other: (state = false, action: { type: string }) => action.type === 'switch' || state },
  })

  const route = { pathname: '/projects/42', pattern: '/projects/:id' }
  const snapshot = createStore(route).getState()
  const store = createStore(route, snapshot)

  const first = deferred<string>()
  const second = deferred<string>()
  const loaderData = { first: first.promise, second: second.promise }
  const data = { name: 'First project' }

  const select: ModuleSelector<ReturnType<typeof store.getState>> = (state, { loaderData, read }) => ({
    name: read(state.other ? loaderData.second : loaderData.first),
  })

  const source = createRouteSelection({
    file: 'project.tsx',
    select,
    reader: createPromiseReader(),
    store,
    snapshot,
    inputs: { params: { id: '42' }, search: {} },
    loaderData,
    data,
  })

  expect(source.getSnapshot()).toBe(source.getServerSnapshot())

  store.dispatch({ type: 'switch' })
  expect(source.getSnapshot().status).toBe('pending')

  // A late hydrating position can still replay the original HTML after the store changes.
  expect(source.getServerSnapshot().data).toBe(data)

  first.reject(new Error('Superseded'))
  await setImmediate()

  expect(source.getSnapshot().status).toBe('pending')

  second.resolve('Second project')
  await setImmediate()

  expect(source.getSnapshot()).toEqual({ status: 'ready', data: { name: 'Second project' } })
})

test('separate occurrences of a module select from their own params and raw record', () => {
  const store = defineStore()({ pathname: '/', pattern: '/' })
  const common = { reader: createPromiseReader(), store, snapshot: store.getState(), file: 'shared' }
  const select: ModuleSelector<ReturnType<typeof store.getState>> = (_state, { loaderData, params }) => ({
    label: params.id + '-' + loaderData.name,
  })

  const first = createRouteSelection({
    ...common,
    select,
    inputs: { params: { id: 'A' }, search: {} },
    loaderData: { name: 'one' },
    data: { label: 'A-one' },
  })

  const second = createRouteSelection({
    ...common,
    select,
    inputs: { params: { id: 'B' }, search: {} },
    loaderData: { name: 'two' },
    data: { label: 'B-two' },
  })

  expect(first.getSnapshot()).toEqual({ status: 'ready', data: { label: 'A-one' } })
  expect(second.getSnapshot()).toEqual({ status: 'ready', data: { label: 'B-two' } })
})

test('a Suspense retry observes only required fields from the current Redux state', async () => {
  const createStore = defineStore({
    reducer: { revision: (state = 0, action: { type: string }) => (action.type === 'revise' ? state + 1 : state) },
  })
  const store = createStore({ pathname: '/', pattern: '/' })
  const reader = createSelectionReader()

  const old = deferred<string>()
  const next = deferred<string>()
  const first = reader.track(old.promise)!
  const second = reader.track(next.promise)!

  const subscribe = vi.spyOn(first, 'subscribe')
  const stop = reader.observeStore(store)

  try {
    const suspended = reader.waitFor([first])

    expect(reader.waitFor([first])).toBe(suspended)
    // React can abandon this render before commit. Waiting adds no presentation listener.
    expect(subscribe).not.toHaveBeenCalled()

    store.dispatch({ type: 'revise' })
    await suspended

    const retry = reader.waitFor([second])
    const woke = vi.fn()
    void retry.then(woke)

    old.reject(new Error('Discarded'))
    await setImmediate()
    expect(woke).not.toHaveBeenCalled()

    next.resolve('Ready')
    await retry

    expect(woke).toHaveBeenCalledOnce()
  } finally {
    stop()
  }
})

const projectsApi = createApi({
  reducerPath: 'projectsApi',
  baseQuery: fakeBaseQuery(),
  endpoints: (build) => ({
    getSummary: build.query<{ openTasks: number }, string>({ queryFn: () => ({ data: { openTasks: 3 } }) }),
  }),
})

const createQueryStore = defineStore({
  reducer: { [projectsApi.reducerPath]: projectsApi.reducer },
  middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(projectsApi.middleware),
  apis: [projectsApi],
})

type QueryState = ReturnType<ReturnType<typeof createQueryStore>['getState']>
const summaryRoute = { pathname: '/projects/alpha/summary', pattern: '/projects/:id/summary' }

/** Select a project's open task count once the summary request its loader started has settled. */
const selectOpenTasks: ModuleSelector<QueryState> = (state, { loaderData, read }) => {
  read(loaderData.summaryLoaded)

  return { openTasks: projectsApi.endpoints.getSummary.select(String(loaderData.id))(state).data?.openTasks }
}

test('a hydrating route keeps its server data while RTK Query changes only its own bookkeeping', async () => {
  vi.useFakeTimers()

  try {
    const server = createQueryStore(summaryRoute)
    const beforeLoaders = server.getState()
    await server.dispatch(projectsApi.endpoints.getSummary.initiate('alpha'))
    const snapshot = server.getState()

    // The browser store starts with its own API slice and receives the cache entries one at a time.
    const store = createQueryStore(summaryRoute)
    deliverChanges(store, startDelivery(summaryRoute, stateChanges(beforeLoaders, server)))

    const source = createRouteSelection({
      file: 'summary.tsx',
      select: selectOpenTasks,
      reader: createPromiseReader(),
      store,
      snapshot,
      inputs: { params: { id: 'alpha' }, search: {} },
      loaderData: { id: 'alpha', summaryLoaded: deferred<void>().promise },
      data: { openTasks: 3 },
    })

    expect(source.getSnapshot()).toBe(source.getServerSnapshot())

    // A query hook subscribes, and RTK Query copies the subscription into the store on a timer.
    store.dispatch(projectsApi.endpoints.getSummary.initiate('alpha'))
    await vi.advanceTimersByTimeAsync(500)

    expect(store.getState().projectsApi.subscriptions).toHaveProperty(['getSummary("alpha")'])
    expect(source.getSnapshot()).toBe(source.getServerSnapshot())
  } finally {
    vi.useRealTimers()
  }
})

test('a background refetch keeps the selected data without suspending or selecting new data', async () => {
  const store = createQueryStore(summaryRoute)
  const summaryLoaded = store.dispatch(projectsApi.endpoints.getSummary.initiate('alpha')).then(() => {})

  const source = createRouteSelection({
    file: 'summary.tsx',
    select: selectOpenTasks,
    reader: createPromiseReader(),
    store,
    snapshot: undefined,
    inputs: { params: { id: 'alpha' }, search: {} },
    loaderData: { id: 'alpha', summaryLoaded },
    data: { openTasks: 3 },
  })

  source.getSnapshot()
  await summaryLoaded
  await setImmediate()

  const ready = source.getSnapshot()
  expect(ready).toEqual({ status: 'ready', data: { openTasks: 3 } })

  const refetch = store.dispatch(projectsApi.endpoints.getSummary.initiate('alpha', { forceRefetch: true }))
  expect(projectsApi.endpoints.getSummary.select('alpha')(store.getState()).status).toBe('pending')
  expect(source.getSnapshot()).toBe(ready)

  await refetch
  expect(source.getSnapshot()).toBe(ready)
})

test('a route for another argument is pending until its own loader is ready, even with other cached results', async () => {
  const store = createQueryStore(summaryRoute)
  await store.dispatch(projectsApi.endpoints.getSummary.initiate('alpha'))

  const source = createRouteSelection({
    file: 'summary.tsx',
    select: selectOpenTasks,
    reader: createPromiseReader(),
    store,
    snapshot: undefined,
    inputs: { params: { id: 'beta' }, search: {} },
    loaderData: { id: 'beta', summaryLoaded: deferred<void>().promise },
    data: { openTasks: 3 },
  })

  expect(source.getSnapshot().status).toBe('pending')
})
