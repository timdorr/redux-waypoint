import type { Middleware, UnknownAction } from '@reduxjs/toolkit'
import type { MockInstance } from 'vitest'

import type { StateChanges } from '../../src/internal/hydration'

import { isRejected } from '@reduxjs/toolkit'
import { createApi, fakeBaseQuery, setupListeners } from '@reduxjs/toolkit/query'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import {
  deliverChanges,
  deliverQueries,
  refreshDelivery,
  updateDelivery,
  startDelivery,
  stateChanges,
} from '../../src/internal/hydration'
import { changedQueries } from '../../src/internal/query-cache'
import { createRequestContext } from '../../src/request-context'
import { defineStore } from '../../src/store'
import { deferred } from '../helpers/async'

const route = { pathname: '/projects/alpha/summary', pattern: '/projects/:id/summary' }

/** What a service's client throws when it can't reach the service. Its message names the server's database. */
const unreachable = new Error('Unable to connect to postgres://reader:hunter2@db.internal')

type Summary = { id: string; openTasks: number }
type ServiceError = { status: number }

/** A summary request that stays open until the test answers it. */
type SummaryRequest = {
  id: string
  signal: AbortSignal
  respond(openTasks: number): void
  fail(status: number): void
  /** Throw from the query, as a service's client does when it can't reach the service. */
  crash(error: Error): void
}

/** When an API refetches entries that already have a result. RTK Query refetches none of them by default. */
type RefetchConfig = { refetchOnMountOrArgChange?: boolean; refetchOnFocus?: boolean; refetchOnReconnect?: boolean }

/**
 * Create a store with an RTK Query API for a project service. The server and the browser each create their own API
 * instance with the same reducer path, as their separate bundles do. Only a server request's store has a context.
 */
function createProjectService(refetch: RefetchConfig = {}, environment: 'server' | 'browser' = 'browser') {
  const requests: SummaryRequest[] = []
  const lifecycles: string[] = []

  const api = createApi({
    reducerPath: 'projectsApi',
    baseQuery: fakeBaseQuery<ServiceError>(),
    tagTypes: ['Summary'],
    ...refetch,
    endpoints: (build) => ({
      getSummary: build.query<Summary, string>({
        providesTags: ['Summary'],
        queryFn(id, { signal }) {
          const answer = deferred<{ data: Summary } | { error: ServiceError }>()
          requests.push({
            id,
            signal,
            respond: (openTasks) => answer.resolve({ data: { id, openTasks } }),
            fail: (status) => answer.resolve({ error: { status } }),
            crash: (error) => answer.reject(error),
          })

          return answer.promise
        },
        onCacheEntryAdded(id) {
          lifecycles.push(id)
        },
      }),
      closeTask: build.mutation<number, string>({ queryFn: () => ({ data: 1 }) }),
      archiveProject: build.mutation<void, string>({
        queryFn() {
          throw unreachable
        },
      }),
    }),
  })

  /** The rejected actions that the app's own middleware sees. */
  const rejections: UnknownAction[] = []
  const recordRejections: Middleware = () => (next) => (action) => {
    if (isRejected(action)) rejections.push(action)

    return next(action)
  }

  const store = defineStore({
    middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(recordRejections),
    apis: [api],
  })(route, undefined, environment === 'server' ? createRequestContext().loaders : undefined)

  type RequestOptions = Parameters<typeof api.endpoints.getSummary.initiate>[1]

  return {
    api,
    store,
    requests,
    lifecycles,
    rejections,
    /** Subscribe to a project's summary, as a query hook does. */
    subscribe: (id: string, options?: RequestOptions) => store.dispatch(api.endpoints.getSummary.initiate(id, options)),
    summary: (id: string) => api.endpoints.getSummary.select(id)(store.getState()),
    /** Count the subscribers RTK Query's middleware has for a project's summary. */
    subscriptions: (id: string) =>
      store.dispatch(api.util.getMiddlewareState())?.getSubscriptionCount(`getSummary("${id}")`),
  }
}

type ProjectService = ReturnType<typeof createProjectService>
type Answer = { openTasks: number } | { status: number }

/** Answer summary requests in a fresh server store and return the changes its response delivers. */
async function serverChanges(answers: Record<string, Answer>) {
  const server = createProjectService()
  const before = server.store.getState()
  const results = Object.keys(answers).map((id) => server.subscribe(id))

  for (const request of server.requests) {
    const answer = answers[request.id]!
    if ('openTasks' in answer) request.respond(answer.openTasks)
    else request.fail(answer.status)
  }

  await Promise.all(results)
  return stateChanges(before, server.store)
}

function navigate(browser: ProjectService, changes: StateChanges) {
  deliverChanges(browser.store, startDelivery(route, changes))
}

function refresh(browser: ProjectService, changes: StateChanges) {
  deliverChanges(browser.store, refreshDelivery(changes, {}))
}

/**
 * A response's changes reach the browser when a page starts, in the page's update frames, in a refresh, or in a
 * component response for the page that is shown.
 */
const deliveries: Record<string, (browser: ProjectService, changes: StateChanges) => void> = {
  'a navigation': navigate,
  'an update frame'(browser, changes) {
    const page = startDelivery(route, { slices: {} })
    deliverChanges(browser.store, page)
    deliverChanges(browser.store, updateDelivery(page.meta, changes))
  },
  'a refresh': refresh,
  'a component response'(browser, changes) {
    deliverQueries(browser.store, changes.queries, 1)
  },
}

test('changed settled entries are delivered with only their public fields', async () => {
  const server = createProjectService()
  const before = server.store.getState()
  const results = [server.subscribe('alpha'), server.subscribe('beta')]

  server.requests[0]!.respond(3)
  server.requests[1]!.fail(503)
  await Promise.all(results)

  expect(changedQueries(before, server.store)).toStrictEqual({
    projectsApi: {
      'getSummary("alpha")': {
        status: 'fulfilled',
        endpointName: 'getSummary',
        originalArgs: 'alpha',
        data: { id: 'alpha', openTasks: 3 },
        startedTimeStamp: expect.any(Number),
        fulfilledTimeStamp: expect.any(Number),
      },
      'getSummary("beta")': {
        status: 'rejected',
        endpointName: 'getSummary',
        originalArgs: 'beta',
        error: { status: 503 },
        startedTimeStamp: expect.any(Number),
      },
    },
  })
})

describe('an error that a query threw', () => {
  /** Silence RTK Query's log of each thrown error, and let a test check it. */
  let log: MockInstance<Console['error']>
  beforeEach(() => {
    log = vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => log.mockRestore())

  test('a server store saves Waypoint’s message in its place, and a loader that awaits the query gets it', async () => {
    const server = createProjectService({}, 'server')
    const before = server.store.getState()
    const [alpha, beta] = [server.subscribe('alpha'), server.subscribe('beta')]

    server.requests[0]!.crash(unreachable)
    server.requests[1]!.fail(503)

    await expect(alpha.unwrap()).rejects.toEqual({ message: 'Unable to complete this request.' })
    await expect(beta.unwrap()).rejects.toEqual({ status: 503 })
    expect(JSON.stringify(changedQueries(before, server.store))).not.toMatch(/hunter2|query-cache\.test/)
  })

  test('RTK Query logs the error, and the app’s middleware sees it in the rejected action', async () => {
    const server = createProjectService({}, 'server')
    const alpha = server.subscribe('alpha')
    server.requests[0]!.crash(unreachable)
    await alpha

    expect(log).toHaveBeenCalledWith(expect.stringContaining('"getSummary"'), unreachable)
    expect(server.rejections).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ message: unreachable.message }) }),
    ])
  })

  test('a server store saves Waypoint’s message for a mutation’s thrown error, and its result keeps it', async () => {
    const server = createProjectService({}, 'server')
    const archived = await server.store.dispatch(server.api.endpoints.archiveProject.initiate('alpha'))

    expect(Object.values(server.store.getState().projectsApi.mutations)).toEqual([
      expect.objectContaining({ status: 'rejected', error: { message: 'Unable to complete this request.' } }),
    ])
    // RTK Query settles a mutation's result from its thunk, so an endpoint that can throw catches what it throws.
    expect(archived.error).toMatchObject({ message: unreachable.message })
  })

  test('a server store saves Waypoint’s message for an endpoint injected after the store was created', async () => {
    const server = createProjectService({}, 'server')
    const reports = server.api.injectEndpoints({
      endpoints: (build) => ({
        getReport: build.query<string, string>({
          queryFn() {
            throw unreachable
          },
        }),
      }),
    })

    const report = await server.store.dispatch(reports.endpoints.getReport.initiate('alpha'))

    expect(report.error).toEqual({ message: 'Unable to complete this request.' })
  })

  test('a server store keeps the name of the error for a query that stopped, with Waypoint’s message', async () => {
    const server = createProjectService({}, 'server')
    const alpha = server.subscribe('alpha')
    alpha.abort()
    await alpha

    expect(server.summary('alpha').error).toEqual({ name: 'AbortError', message: 'Unable to complete this request.' })
  })

  test('a server store saves Waypoint’s message for an abort error that the implementation threw', async () => {
    const server = createProjectService({}, 'server')
    const alpha = server.subscribe('alpha')

    // fetch rejects with one when the implementation's own signal stops it, and RTK marks the rejection as an abort.
    server.requests[0]!.crash(new DOMException(unreachable.message, 'AbortError'))

    await expect(alpha.unwrap()).rejects.toEqual({ name: 'AbortError', message: 'Unable to complete this request.' })
  })

  test('a browser store keeps the error that its own query threw', async () => {
    const browser = createProjectService()
    const alpha = browser.subscribe('alpha')
    browser.requests[0]!.crash(unreachable)
    await alpha

    expect(browser.summary('alpha').error).toMatchObject({ name: 'Error', message: unreachable.message })
  })
})

test('pending, removed and unchanged entries are not delivered', async () => {
  const server = createProjectService()
  const alpha = server.subscribe('alpha')
  server.requests[0]!.respond(3)
  await alpha

  const settled = server.store.getState()
  const beta = server.subscribe('beta')
  expect(changedQueries(settled, server.store)).toBeUndefined()

  server.requests[1]!.respond(4)
  await beta
  expect(Object.keys(changedQueries(settled, server.store)?.projectsApi ?? {})).toEqual(['getSummary("beta")'])

  server.store.dispatch(server.api.util.resetApiState())
  expect(changedQueries(settled, server.store)).toBeUndefined()
})

test('custom cache keys stay associated with their own results when a frame omits unchanged entries', async () => {
  const api = createApi({
    baseQuery: fakeBaseQuery(),
    endpoints: (build) => ({
      title: build.query<string, number>({
        serializeQueryArgs: ({ queryArgs }) => `project:${queryArgs}`,
        queryFn: (id) => ({ data: `Project ${id}` }),
      }),
    }),
  })
  const createStore = defineStore({ apis: [api] })
  const server = createStore(route)
  const browser = createStore(route)
  await server.dispatch(api.endpoints.title.initiate(1))
  const before = server.getState()
  await server.dispatch(api.endpoints.title.initiate(2))
  await server.dispatch(api.endpoints.title.initiate(3))

  const changes = stateChanges(before, server)
  expect(Object.keys(changes.queries?.api ?? {})).toEqual(['project:2', 'project:3'])
  deliverChanges(browser, startDelivery(route, changes))
  expect(api.endpoints.title.select(1)(browser.getState()).isUninitialized).toBe(true)
  expect(api.endpoints.title.select(2)(browser.getState()).data).toBe('Project 2')
  expect(api.endpoints.title.select(3)(browser.getState()).data).toBe('Project 3')
  expect(browser.dispatch(api.util.getMiddlewareState())?.getSubscriptionCount('project:2')).toBe(1)
})

test('RTK Query bookkeeping is never delivered', async () => {
  vi.useFakeTimers()

  try {
    const server = createProjectService()
    const created = server.store.getState()

    // The first action registers the middleware. The application then reports focus and network changes.
    setupListeners(server.store.dispatch, (dispatch, { onFocusLost, onOffline }) => {
      dispatch(onFocusLost())
      dispatch(onOffline())
      return () => {}
    })

    expect(server.store.getState().projectsApi.config).toMatchObject({ focused: false, online: false })
    expect(stateChanges(created, server.store)).toStrictEqual({ slices: {} })

    const alpha = server.subscribe('alpha')
    server.requests[0]!.respond(3)
    await alpha
    const settled = server.store.getState()

    // Another subscriber reuses the entry. RTK Query copies its subscriptions into the store on a timer.
    server.subscribe('alpha')
    await vi.advanceTimersByTimeAsync(500)
    await server.store.dispatch(server.api.endpoints.closeTask.initiate('alpha'))

    const { projectsApi } = server.store.getState()
    expect(projectsApi.subscriptions).not.toBe(settled.projectsApi.subscriptions)
    expect(projectsApi.mutations).not.toBe(settled.projectsApi.mutations)
    expect(stateChanges(settled, server.store)).toStrictEqual({ slices: {} })
  } finally {
    vi.useRealTimers()
  }
})

test('a delivered result creates the browser entry, and a query hook then reuses it without a request', async () => {
  const browser = createProjectService()
  navigate(browser, await serverChanges({ alpha: { openTasks: 5 } }))

  expect(browser.summary('alpha')).toMatchObject({ status: 'fulfilled', data: { id: 'alpha', openTasks: 5 } })

  await expect(browser.subscribe('alpha')).resolves.toMatchObject({ data: { openTasks: 5 } })
  expect(browser.requests).toHaveLength(0)
})

test('a server patch with the same fulfillment time reaches the browser in the next frame', async () => {
  const server = createProjectService({}, 'server')
  const browser = createProjectService()
  const before = server.store.getState()
  const request = server.subscribe('alpha')
  server.requests[0]!.respond(3)
  await request

  const page = startDelivery(route, stateChanges(before, server.store))
  deliverChanges(browser.store, page)
  const settled = server.store.getState()
  const timestamp = browser.summary('alpha').fulfilledTimeStamp

  server.store.dispatch(
    server.api.util.updateQueryData('getSummary', 'alpha', (summary) => {
      summary.openTasks = 4
    }),
  )
  deliverChanges(browser.store, updateDelivery(page.meta, stateChanges(settled, server.store)))

  expect(browser.summary('alpha')).toMatchObject({ data: { openTasks: 4 }, fulfilledTimeStamp: timestamp })
  expect(browser.requests).toHaveLength(0)
})

test('an accepted response replaces a browser result even when the server clock is behind', async () => {
  const changes = await serverChanges({ alpha: { openTasks: 5 } })
  const entry = changes.queries?.projectsApi?.['getSummary("alpha")']
  if (entry?.status !== 'fulfilled') throw new Error('Expected a successful summary')
  entry.fulfilledTimeStamp = 1

  const browser = createProjectService()
  const request = browser.subscribe('alpha')
  browser.requests[0]!.respond(2)
  await request

  navigate(browser, changes)
  expect(browser.summary('alpha')).toMatchObject({ data: { openTasks: 5 }, fulfilledTimeStamp: 1 })
})

// reduxjs/redux-toolkit#5702 checks for a newer browser request while validation runs, but two hydrations
// can share that request. Remove .fails when a later frame supersedes an earlier validation for the same key.
test.fails('a slow responseSchema cannot roll back a newer frame during a browser request', async () => {
  const browser = createProjectService()
  const firstValidation = deferred<void>()
  browser.api.enhanceEndpoints({
    endpoints: {
      getSummary: {
        responseSchema: {
          '~standard': {
            version: 1,
            vendor: 'waypoint-test',
            async validate(input) {
              const value = input as Summary
              if (value.openTasks === 1) await firstValidation.promise
              return { value }
            },
          },
        },
      },
    },
  })

  const request = browser.subscribe('alpha')
  const page = startDelivery(route, await serverChanges({ alpha: { openTasks: 1 } }))
  deliverChanges(browser.store, page)
  const next = await serverChanges({ alpha: { openTasks: 2 } })
  deliverChanges(browser.store, updateDelivery(page.meta, next))
  await setImmediate()
  const afterSecond = browser.summary('alpha').data?.openTasks

  firstValidation.resolve()
  await setImmediate()
  const afterFirst = browser.summary('alpha').data?.openTasks

  browser.requests[0]!.respond(0)
  await request
  const afterRequest = browser.summary('alpha').data?.openTasks
  expect({ afterSecond, afterFirst, afterRequest }).toEqual({ afterSecond: 2, afterFirst: 2, afterRequest: 2 })
})

test('a delivered result replaces a settled browser result or failure', async () => {
  const browser = createProjectService()
  const alpha = browser.subscribe('alpha')
  browser.requests[0]!.respond(2)
  await alpha

  navigate(browser, await serverChanges({ alpha: { openTasks: 5 } }))
  expect(browser.summary('alpha')).toMatchObject({ status: 'fulfilled', data: { openTasks: 5 } })

  const beta = browser.subscribe('beta')
  browser.requests[1]!.fail(503)
  await beta

  navigate(browser, await serverChanges({ beta: { openTasks: 6 } }))
  expect(browser.summary('beta')).toMatchObject({ status: 'fulfilled', data: { openTasks: 6 } })
  expect(browser.summary('beta')).not.toHaveProperty('error')
})

test.each(Object.entries(deliveries))(
  'a result delivered in %s wins over a browser request already running for its key, without aborting it',
  async (_, deliver) => {
    const browser = createProjectService()
    const owner = browser.subscribe('alpha')
    const joined = browser.subscribe('alpha')
    const [request] = browser.requests

    deliver(browser, await serverChanges({ alpha: { openTasks: 5 } }))

    // The delivered data shows at once, while the entry keeps fetching.
    expect(browser.summary('alpha')).toMatchObject({ status: 'pending', data: { openTasks: 5 } })
    expect(request?.signal.aborted).toBe(false)

    // Refetching joins the running request rather than starting another.
    void owner.refetch()
    expect(browser.requests).toHaveLength(1)

    request?.respond(2)
    await expect(owner).resolves.toMatchObject({ data: { openTasks: 5 } })
    await expect(joined).resolves.toMatchObject({ data: { openTasks: 5 } })
    expect(browser.summary('alpha')).toMatchObject({ status: 'fulfilled', data: { openTasks: 5 } })
  },
)

test('a browser request that was running when a result arrived can still fail next to the delivered data', async () => {
  const browser = createProjectService()
  const alpha = browser.subscribe('alpha')

  navigate(browser, await serverChanges({ alpha: { openTasks: 5 } }))
  browser.requests[0]!.fail(503)
  await alpha

  expect(browser.summary('alpha')).toMatchObject({
    status: 'rejected',
    data: { openTasks: 5 },
    error: { status: 503 },
  })
})

test.each(Object.entries(deliveries))('a browser request started after %s wins over its result', async (_, deliver) => {
  const browser = createProjectService()
  deliver(browser, await serverChanges({ alpha: { openTasks: 5 } }))

  const refetched = browser.subscribe('alpha', { forceRefetch: true })
  browser.requests[0]!.respond(8)
  await refetched

  expect(browser.summary('alpha')).toMatchObject({ status: 'fulfilled', data: { openTasks: 8 } })
})

test('a browser request that starts after a later component response also wins over an earlier one', async () => {
  const browser = createProjectService()
  deliverQueries(browser.store, (await serverChanges({ alpha: { openTasks: 5 } })).queries, 2)

  const refetched = browser.subscribe('alpha', { forceRefetch: true })
  browser.requests[0]!.respond(8)
  await refetched

  // The earlier component response arrives last, after the browser's own result.
  deliverQueries(browser.store, (await serverChanges({ alpha: { openTasks: 3 } })).queries, 1)

  expect(browser.summary('alpha')).toMatchObject({ status: 'fulfilled', data: { openTasks: 8 } })
  expect(browser.requests).toHaveLength(1)
})

test.each(Object.entries(deliveries))(
  'a failure delivered in %s without browser data is recorded, and a query hook retries it once',
  async (_, deliver) => {
    const browser = createProjectService()
    deliver(browser, await serverChanges({ beta: { status: 503 } }))

    expect(browser.summary('beta')).toMatchObject({ status: 'rejected', error: { status: 503 } })
    expect(browser.summary('beta')).not.toHaveProperty('data')

    const retry = browser.subscribe('beta')
    expect(browser.requests.map(({ id }) => id)).toEqual(['beta'])

    browser.requests[0]!.respond(4)
    await retry
    expect(browser.summary('beta')).toMatchObject({ status: 'fulfilled', data: { openTasks: 4 } })
  },
)

test.each(Object.entries(deliveries))(
  'a failure delivered in %s keeps settled browser data, as a failed refetch does, and a query hook reuses it',
  async (_, deliver) => {
    const browser = createProjectService()
    const alpha = browser.subscribe('alpha')
    browser.requests[0]!.respond(2)
    await alpha

    deliver(browser, await serverChanges({ alpha: { status: 503 } }))
    expect(browser.summary('alpha')).toMatchObject({
      status: 'rejected',
      data: { openTasks: 2 },
      error: { status: 503 },
    })

    browser.subscribe('alpha')
    expect(browser.requests).toHaveLength(1)
  },
)

test('a delivered failure leaves an entry alone while a browser request for it is running', async () => {
  const browser = createProjectService()
  browser.subscribe('alpha')
  const running = browser.store.getState().projectsApi.queries['getSummary("alpha")']

  navigate(browser, await serverChanges({ alpha: { status: 503 } }))

  expect(browser.store.getState().projectsApi.queries['getSummary("alpha")']).toBe(running)
})

test('a delivered failure starts a cache lifecycle once, even when a retry later succeeds', async () => {
  const browser = createProjectService()
  navigate(browser, await serverChanges({ beta: { status: 503 } }))

  expect(browser.lifecycles).toEqual(['beta'])
  const retry = browser.subscribe('beta')
  browser.requests[0]!.respond(4)
  await retry

  const fetched = browser.subscribe('gamma')
  browser.requests[1]!.respond(1)
  await fetched

  navigate(browser, await serverChanges({ beta: { openTasks: 6 } }))

  expect(browser.lifecycles).toEqual(['beta', 'gamma'])
})

test('an update frame from a replaced delivery hydrates no entries and retains nothing', async () => {
  const browser = createProjectService()

  // The browser has a result for alpha that nothing uses, so a page could retain it.
  const alpha = browser.subscribe('alpha')
  browser.requests[0]!.respond(2)
  await alpha
  alpha.unsubscribe()

  const replaced = startDelivery(route, { slices: {} })
  deliverChanges(browser.store, replaced)
  deliverChanges(browser.store, startDelivery(route, { slices: {} }))

  const late = updateDelivery(replaced.meta, await serverChanges({ alpha: { openTasks: 5 }, beta: { status: 503 } }))
  const dispatch = vi.spyOn(browser.store, 'dispatch')
  deliverChanges(browser.store, late)

  expect(dispatch.mock.calls).toEqual([[late]])
  expect(browser.subscriptions('alpha')).toBe(0)
  expect(browser.summary('alpha')).toMatchObject({ status: 'fulfilled', data: { openTasks: 2 } })
  expect(browser.summary('beta').status).toBe('uninitialized')
})

test('both successes and failures for missing endpoints are skipped and reported', async () => {
  const server = createProjectService()
  const withTeam = server.api.injectEndpoints({
    endpoints: (build) => ({
      getOwner: build.query<string, string>({ queryFn: () => ({ data: 'Ada' }) }),
      getMembers: build.query<string[], string>({ queryFn: () => ({ error: { status: 403 } }) }),
    }),
  })

  const before = server.store.getState()
  const results = [
    server.store.dispatch(withTeam.endpoints.getOwner.initiate('alpha')),
    server.store.dispatch(withTeam.endpoints.getMembers.initiate('alpha')),
    server.subscribe('alpha'),
  ]
  server.requests[0]!.respond(5)
  await Promise.all(results)

  const browser = createProjectService()
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})

  try {
    navigate(browser, stateChanges(before, server.store))

    expect(report).toHaveBeenCalledOnce()
    expect(report.mock.calls[0]?.[0]).toMatch(
      /endpoints "getOwner", "getMembers" are not defined on the browser API "projectsApi"/,
    )
  } finally {
    report.mockRestore()
  }

  const { queries } = browser.store.getState().projectsApi
  expect(Object.keys(queries)).toEqual(['getSummary("alpha")'])
  expect(browser.summary('alpha')).toMatchObject({ status: 'fulfilled', data: { openTasks: 5 } })
})

test('a delivery notifies store subscribers once', async () => {
  const browser = createProjectService()
  browser.subscribe('beta')

  const changes = await serverChanges({ alpha: { openTasks: 5 }, beta: { openTasks: 6 }, gamma: { status: 503 } })
  const notified = vi.fn()
  browser.store.subscribe(notified)

  navigate(browser, changes)

  // RTK auto-batches its hydration actions and would otherwise notify again after a short timer.
  await delay(20)
  expect(notified).toHaveBeenCalledOnce()
  expect(browser.summary('beta')).toMatchObject({ status: 'pending', data: { openTasks: 6 } })

  // Subscribing to the next page's results and releasing the previous page's notifies no one at once. RTK Query
  // copies those subscriptions into the store later, on its own timer.
  navigate(browser, await serverChanges({ gamma: { openTasks: 1 } }))
  await delay(20)
  expect(notified).toHaveBeenCalledTimes(2)
})

test('a delivery leaves unrelated entries and RTK Query bookkeeping alone', async () => {
  const browser = createProjectService()
  const gamma = browser.subscribe('gamma')
  browser.requests[0]!.respond(1)
  await gamma

  browser.subscribe('beta')
  setupListeners(browser.store.dispatch, (dispatch, { onFocusLost, onOffline }) => {
    dispatch(onFocusLost())
    dispatch(onOffline())
    return () => {}
  })

  const before = browser.store.getState().projectsApi
  navigate(browser, await serverChanges({ alpha: { openTasks: 5 } }))
  const after = browser.store.getState().projectsApi

  expect(after.queries['getSummary("gamma")']).toBe(before.queries['getSummary("gamma")'])
  expect(after.queries['getSummary("beta")']).toBe(before.queries['getSummary("beta")'])
  expect(after.subscriptions).toBe(before.subscriptions)
  expect(after.config).toBe(before.config)
  expect(after.config).toMatchObject({ focused: false, online: false })
})

describe('page retention', () => {
  /** RTK Query's default `keepUnusedDataFor`, in milliseconds. */
  const keepUnusedDataFor = 60_000

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** Report a window event to RTK Query, as its default listeners do in a browser. */
  function report(browser: ProjectService, event: 'onFocus' | 'onOnline') {
    setupListeners(browser.store.dispatch, (dispatch, actions) => {
      dispatch(actions[event]())
      return () => {}
    })
  }

  test('RTK Query indexes and expires a selector-only failure without retrying it', async () => {
    const browser = createProjectService()
    navigate(browser, await serverChanges({ beta: { status: 503 } }))

    const tagged = () => browser.api.util.selectInvalidatedBy(browser.store.getState(), ['Summary'])
    expect(tagged()).toMatchObject([{ endpointName: 'getSummary', originalArgs: 'beta' }])
    expect(browser.summary('beta')).toMatchObject({ status: 'rejected', error: { status: 503 } })
    expect(browser.subscriptions('beta')).toBe(0)

    navigate(browser, { slices: {} })
    await vi.advanceTimersByTimeAsync(keepUnusedDataFor)
    expect(browser.summary('beta').status).toBe('uninitialized')
    expect(tagged()).toEqual([])
    expect(browser.requests).toHaveLength(0)
  })

  test('a delivered result stays cached after a query hook for it unmounts', async () => {
    const browser = createProjectService()
    navigate(browser, await serverChanges({ alpha: { openTasks: 5 } }))

    browser.subscribe('alpha').unsubscribe()
    await vi.advanceTimersByTimeAsync(keepUnusedDataFor)

    expect(browser.summary('alpha')).toMatchObject({ status: 'fulfilled', data: { openTasks: 5 } })
    expect(browser.requests).toHaveLength(0)
  })

  const deliveredWhileFetching: Record<string, { answer: Answer; openTasks: number }> = {
    // The delivered result wins over the browser request.
    'a result': { answer: { openTasks: 5 }, openTasks: 5 },
    // The browser request settles the entry.
    'a failure': { answer: { status: 503 }, openTasks: 2 },
  }

  test.each(Object.entries(deliveredWhileFetching))(
    '%s delivered while a query hook fetches joins its request and stays cached after the hook unmounts',
    async (_, { answer, openTasks }) => {
      const browser = createProjectService()
      const hook = browser.subscribe('alpha')

      navigate(browser, await serverChanges({ alpha: answer }))
      expect(browser.subscriptions('alpha')).toBe(2)

      hook.unsubscribe()
      browser.requests[0]!.respond(2)
      await vi.advanceTimersByTimeAsync(keepUnusedDataFor)

      expect(browser.summary('alpha')).toMatchObject({ status: 'fulfilled', data: { openTasks } })
      expect(browser.subscriptions('alpha')).toBe(1)
      expect(browser.requests).toHaveLength(1)
    },
  )

  test('the next page keeps the subscription for a result it delivers again and releases the rest', async () => {
    const browser = createProjectService()
    const betaSubscribers = () => browser.store.getState().projectsApi.subscriptions['getSummary("beta")']
    navigate(browser, await serverChanges({ alpha: { openTasks: 1 }, beta: { openTasks: 2 } }))

    // RTK Query copies its subscriptions into the store on a timer, by request ID.
    await vi.advanceTimersByTimeAsync(500)
    const retention = betaSubscribers()
    expect(Object.keys(retention ?? {})).toHaveLength(1)

    navigate(browser, await serverChanges({ beta: { openTasks: 3 }, gamma: { openTasks: 4 } }))
    await vi.advanceTimersByTimeAsync(500)

    expect(betaSubscribers()).toEqual(retention)
    expect(browser.subscriptions('alpha')).toBe(0)
    expect(browser.subscriptions('gamma')).toBe(1)

    await vi.advanceTimersByTimeAsync(keepUnusedDataFor)

    expect(browser.summary('alpha').status).toBe('uninitialized')
    expect(browser.summary('beta')).toMatchObject({ status: 'fulfilled', data: { openTasks: 3 } })
    expect(browser.summary('gamma')).toMatchObject({ status: 'fulfilled', data: { openTasks: 4 } })
    expect(browser.requests).toHaveLength(0)
  })

  test('a page that receives no results still releases the results of the previous page', async () => {
    const browser = createProjectService()
    navigate(browser, await serverChanges({ alpha: { openTasks: 1 } }))

    navigate(browser, { slices: {} })
    expect(browser.subscriptions('alpha')).toBe(0)

    await vi.advanceTimersByTimeAsync(keepUnusedDataFor)
    expect(browser.summary('alpha').status).toBe('uninitialized')
  })

  test('a released result delivered again before RTK Query removes it stays cached', async () => {
    const browser = createProjectService()
    navigate(browser, await serverChanges({ alpha: { openTasks: 1 } }))
    navigate(browser, await serverChanges({ beta: { openTasks: 2 } }))

    await vi.advanceTimersByTimeAsync(keepUnusedDataFor / 2)
    navigate(browser, await serverChanges({ alpha: { openTasks: 3 } }))

    // Delivering alpha again cancels its removal, so only beta is removed.
    await vi.advanceTimersByTimeAsync(keepUnusedDataFor)

    expect(browser.summary('alpha')).toMatchObject({ status: 'fulfilled', data: { openTasks: 3 } })
    expect(browser.summary('beta').status).toBe('uninitialized')
  })

  test('a result delivered again to the same page keeps one subscription, which the next page releases', async () => {
    const browser = createProjectService()
    const page = startDelivery(route, await serverChanges({ alpha: { openTasks: 1 } }))
    deliverChanges(browser.store, page)
    deliverChanges(browser.store, updateDelivery(page.meta, await serverChanges({ alpha: { openTasks: 2 } })))
    refresh(browser, await serverChanges({ alpha: { openTasks: 3 } }))
    refresh(browser, await serverChanges({ alpha: { openTasks: 4 } }))

    expect(browser.subscriptions('alpha')).toBe(1)

    navigate(browser, await serverChanges({ beta: { openTasks: 5 } }))
    await vi.advanceTimersByTimeAsync(keepUnusedDataFor)

    expect(browser.summary('alpha').status).toBe('uninitialized')
  })

  const removals: Record<string, (browser: ProjectService) => void> = {
    'the API resets': ({ api, store }) => store.dispatch(api.util.resetApiState()),
    'its entry is removed': ({ api, store }) => store.dispatch(api.util.removeQueryData('getSummary', 'alpha')),
  }

  test.each(Object.entries(removals))(
    'a result delivered again after %s is subscribed again, by a refresh or by the next page',
    async (_, remove) => {
      const browser = createProjectService()
      navigate(browser, await serverChanges({ alpha: { openTasks: 1 } }))

      // RTK Query drops every subscriber for a removed entry, including the page's.
      remove(browser)
      refresh(browser, await serverChanges({ alpha: { openTasks: 2 } }))
      expect(browser.subscriptions('alpha')).toBe(1)

      remove(browser)
      navigate(browser, await serverChanges({ alpha: { openTasks: 3 } }))
      expect(browser.subscriptions('alpha')).toBe(1)

      await vi.advanceTimersByTimeAsync(keepUnusedDataFor)

      expect(browser.summary('alpha')).toMatchObject({ status: 'fulfilled', data: { openTasks: 3 } })
      expect(browser.requests).toHaveLength(0)
    },
  )

  test('a delivered failure is retained only when the browser entry keeps earlier data', async () => {
    const browser = createProjectService()
    const alpha = browser.subscribe('alpha')
    browser.requests[0]!.respond(2)
    await alpha
    alpha.unsubscribe()

    navigate(browser, await serverChanges({ alpha: { status: 503 }, beta: { status: 503 } }))

    // Subscribing to beta would retry it, since it has no result to reuse.
    expect(browser.subscriptions('alpha')).toBe(1)
    expect(browser.subscriptions('beta')).toBe(0)
    expect(browser.requests).toHaveLength(1)
  })

  test('invalidating a retained result refetches it instead of removing it', async () => {
    const browser = createProjectService()
    navigate(browser, await serverChanges({ alpha: { openTasks: 5 } }))

    browser.store.dispatch(browser.api.util.invalidateTags(['Summary']))
    expect(browser.summary('alpha')).toMatchObject({ status: 'pending', data: { openTasks: 5 } })
    expect(browser.requests.map(({ id }) => id)).toEqual(['alpha'])

    browser.requests[0]!.respond(6)
    await vi.advanceTimersByTimeAsync(0)

    expect(browser.summary('alpha')).toMatchObject({ status: 'fulfilled', data: { openTasks: 6 } })
  })

  const windowEvents = { 'the window regains focus': 'onFocus', 'the network reconnects': 'onOnline' } as const

  test.each(Object.entries(windowEvents))(
    'retention never fetches, and when %s, query hooks refetch only the results they use',
    async (_, event) => {
      const browser = createProjectService({
        refetchOnMountOrArgChange: true,
        refetchOnFocus: true,
        refetchOnReconnect: true,
      })
      navigate(browser, await serverChanges({ alpha: { openTasks: 5 }, beta: { openTasks: 6 } }))
      expect(browser.requests).toHaveLength(0)

      // This API refetches whenever a query hook mounts.
      const hook = browser.subscribe('beta')
      browser.requests[0]!.respond(7)
      await hook

      report(browser, event)
      expect(browser.requests.map(({ id }) => id)).toEqual(['beta', 'beta'])
    },
  )
})
