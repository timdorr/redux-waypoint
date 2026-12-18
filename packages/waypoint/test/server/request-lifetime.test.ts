import type { RenderLifetime } from '../../src/server/request'
import type { DefaultStore, RouteState } from '../../src/store'

import { createApi, fakeBaseQuery } from '@reduxjs/toolkit/query'
import { expect, test, vi } from 'vitest'

import { defineRoutes, index } from '../../src'
import { stateChanges } from '../../src/internal/hydration'
import { createRequestHandler } from '../../src/server/request'
import { createDefaultStore, defineStore } from '../../src/store'
import { deferred } from '../helpers/async'

test.each(['complete', 'error'] as const)('releases loader work when the response ends via %s', async (ending) => {
  const loaderSignal = deferred<AbortSignal>()
  const lateField = deferred<string>()
  const routes = defineRoutes([index('page')])
  const modules = {
    page: {
      loader({ request }: { request: Request }) {
        loaderSignal.resolve(request.signal)
        return { unused: lateField.promise }
      },
      default: () => null,
    },
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const report = vi.fn()
  const handle = createRequestHandler({
    routes,
    modules,
    createStore: createDefaultStore,
    render: (_document, lifetime) => {
      lifetime.finishSelections()
      return Promise.resolve(new Response(readable))
    },
    reportError: report,
  })
  const incoming = new Request('https://example.org/')
  const response = await handle(incoming)
  const signal = await loaderSignal.promise
  const writer = writable.getWriter()
  const body = response.text()

  try {
    await writer.write(new TextEncoder().encode('shell'))
    expect(signal.aborted).toBe(false)

    if (ending === 'complete') {
      await writer.close()
      expect(await body).toBe('shell')
    } else {
      const error = new Error('Upstream stream failed')
      const rejected = expect(body).rejects.toBe(error)
      await writer.abort(error)
      await rejected
      expect(report).toHaveBeenCalledExactlyOnceWith(error, { request: incoming, phase: 'response' })
    }

    expect(signal.aborted).toBe(true)
    expect(incoming.signal.aborted).toBe(false)
  } finally {
    lateField.resolve('finished')
    writer.releaseLock()
  }
})

test('cancels a body returned by the renderer after the request disconnects', async () => {
  const started = deferred<void>()
  const rendered = deferred<Response>()
  const disconnect = new AbortController()
  const canceled: unknown[] = []

  const handle = createRequestHandler({
    routes: defineRoutes([index('page')]),
    modules: { page: { default: () => null } },
    createStore: createDefaultStore,
    render: () => {
      started.resolve()
      return rendered.promise
    },
  })

  const pending = handle(new Request('https://example.org/', { signal: disconnect.signal }))
  await started.promise
  disconnect.abort(new Error('Disconnected'))

  rendered.resolve(
    new Response(
      new ReadableStream({
        cancel(reason) {
          canceled.push(reason)
        },
      }),
    ),
  )
  await expect(pending).rejects.toBe(disconnect.signal.reason)
  expect(canceled).toEqual([disconnect.signal.reason])
})

type Summary = { id: string; openTasks: number }

/** A project service request that stays open until the test answers it. */
type UpstreamRequest = { signal: AbortSignal; respond(openTasks: number): void }

/** When an API refetches entries that already have a result. RTK Query refetches none of them by default. */
type RefetchConfig = { refetchOnMountOrArgChange?: boolean }
type RequestOptions = { forceRefetch?: boolean }

/** A summary request as RTK Query's `initiate` returns it to a loader. */
type SummaryRequest = PromiseLike<unknown> & { unwrap(): Promise<Summary> }

/** Request a project's summary in the request store, as a loader does. */
type RequestSummary = (id: string, options?: RequestOptions) => SummaryRequest

/** A document body that the test writes and ends, and the lifetime its renderer received. */
type RenderedDocument = { lifetime: RenderLifetime; body: WritableStreamDefaultWriter<Uint8Array> }

function loadSummary(requestSummary: RequestSummary) {
  return { summaryLoaded: requestSummary('alpha').then(() => {}) }
}

/**
 * Serve a page whose loader requests project summaries. Every request shares one RTK Query API, as an application's
 * module-level API is shared, and each request creates its own store from it.
 */
function serveSummaryPage(loadPage: (requestSummary: RequestSummary) => object = loadSummary, refetch?: RefetchConfig) {
  const upstream: UpstreamRequest[] = []

  const api = createApi({
    reducerPath: 'projectsApi',
    baseQuery: fakeBaseQuery(),
    ...refetch,
    endpoints: (build) => ({
      getSummary: build.query<Summary, string>({
        queryFn(id, { signal }) {
          const answer = deferred<{ data: Summary }>()
          upstream.push({ signal, respond: (openTasks) => answer.resolve({ data: { id, openTasks } }) })

          return answer.promise
        },
      }),
    }),
  })

  const createStore = defineStore({
    reducer: { [api.reducerPath]: api.reducer },
    middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(api.middleware),
    apis: [api],
  })

  type SummaryStore = ReturnType<typeof createStore>
  const requestSummary = (store: SummaryStore, id: string, options?: RequestOptions) =>
    store.dispatch(api.endpoints.getSummary.initiate(id, options))

  /** Each summary request a loader started and the request store it used, in the order they started. */
  const loads: { store: SummaryStore; summary: ReturnType<typeof requestSummary> }[] = []
  const documents: RenderedDocument[] = []

  const modules = {
    page: {
      loader: ({ store }: { store: SummaryStore }) =>
        loadPage((id, options) => {
          const summary = requestSummary(store, id, options)
          loads.push({ store, summary })

          return summary
        }),
      default: () => null,
    },
  }

  const handle = createRequestHandler({
    routes: defineRoutes([index('page')]),
    modules,
    createStore,
    render: (_document, lifetime) => {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
      documents.push({ lifetime, body: writable.getWriter() })

      return Promise.resolve(new Response(readable))
    },
  })

  return {
    handle,
    upstream,
    loads,
    documents,
    readSummary: (store: SummaryStore, id = 'alpha') => api.endpoints.getSummary.select(id)(store.getState()),
  }
}

type EndResponse = (response: Response, document: RenderedDocument, client: AbortController) => unknown

const responseEndings: Record<string, EndResponse> = {
  async 'its body is sent'(response, { body }) {
    const text = response.text()
    await body.close()
    await text
  },
  'its body is canceled': (response) => response.body?.cancel(),
  'the client disconnects': (_response, _document, client) => client.abort(),
  'rendering fails'(_response, { lifetime }) {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      lifetime.onError(new Error('Rendering failed'))
    } finally {
      report.mockRestore()
    }
  },
}

test.each(Object.entries(responseEndings))('resets RTK Query in the request store when %s', async (_ending, end) => {
  vi.useFakeTimers()

  try {
    const page = serveSummaryPage()
    const client = new AbortController()
    const response = await page.handle(new Request('https://example.org/', { signal: client.signal }))
    const { store, summary } = page.loads[0]!
    const upstream = page.upstream[0]!

    // The loader's request is still running, and RTK Query has timers for its subscription.
    const running = store.getState()
    expect(summary.isSubscribed()).toBe(true)
    expect(vi.getTimerCount()).toBeGreaterThan(0)

    await end(response, page.documents[0]!, client)

    expect(upstream.signal.aborted).toBe(true)
    await expect(summary).resolves.toMatchObject({ status: 'rejected', error: { name: 'AbortError' } })
    expect(summary.isSubscribed()).toBe(false)
    expect(page.readSummary(store).isUninitialized).toBe(true)

    // Redux Toolkit notifies subscribers of the aborted request's result after 10 ms. No other timer remains.
    vi.advanceTimersByTime(10)
    expect(vi.getTimerCount()).toBe(0)

    // If the renderer samples the store after the reset, the reset gives it nothing to deliver.
    expect(stateChanges(running, store)).toEqual({ slices: {} })
  } finally {
    vi.useRealTimers()
  }
})

test('RTK Query requests run until the response ends, even ones that start after selections finish', async () => {
  const selectionsFinished = deferred<void>()
  const page = serveSummaryPage((requestSummary) => ({
    summaryLoaded: requestSummary('alpha').then(() => {}),
    relatedLoaded: selectionsFinished.promise.then(() => requestSummary('beta')).then(() => {}),
  }))
  const response = await page.handle(new Request('https://example.org/'))
  const { store, summary } = page.loads[0]!
  const { lifetime, body } = page.documents[0]!

  // React has chosen every view, so the deferred field requests the related summary.
  lifetime.finishSelections()
  selectionsFinished.resolve()
  const related = await vi.waitUntil(() => page.loads[1])
  const summaryUpstream = page.upstream[0]!
  const relatedUpstream = page.upstream[1]!

  expect(summaryUpstream.signal.aborted).toBe(false)
  expect(relatedUpstream.signal.aborted).toBe(false)

  summaryUpstream.respond(3)
  relatedUpstream.respond(5)

  await expect(summary).resolves.toMatchObject({ status: 'fulfilled', data: { id: 'alpha', openTasks: 3 } })
  await expect(related.summary).resolves.toMatchObject({ status: 'fulfilled', data: { id: 'beta', openTasks: 5 } })

  const text = response.text()
  await body.close()
  await text

  expect(summary.isSubscribed()).toBe(false)
  expect(related.summary.isSubscribed()).toBe(false)
  expect(page.readSummary(store, 'alpha').isUninitialized).toBe(true)
  expect(page.readSummary(store, 'beta').isUninitialized).toBe(true)
})

const laterRequests: Record<string, { refetch?: RefetchConfig; options?: RequestOptions }> = {
  'with the default configuration': {},
  'when the API refetches on mount and the later request passes forceRefetch: false': {
    refetch: { refetchOnMountOrArgChange: true },
    options: { forceRefetch: false },
  },
}

test.each(Object.entries(laterRequests))(
  'a later loader request in the same response reuses a settled summary %s',
  async (_configuration, { refetch, options }) => {
    const page = serveSummaryPage((requestSummary) => {
      const summary = requestSummary('alpha')
      // Like a component loader that runs after the route's selection read the summary.
      const tasks = summary.then(() => requestSummary('alpha', options))

      return { summaryLoaded: summary.then(() => {}), tasksLoaded: tasks.then(() => {}) }
    }, refetch)
    await page.handle(new Request('https://example.org/'))

    page.upstream[0]!.respond(3)
    const later = await vi.waitUntil(() => page.loads[1])

    expect(page.upstream).toHaveLength(1)
    await expect(later.summary).resolves.toMatchObject({ status: 'fulfilled', data: { id: 'alpha', openTasks: 3 } })
  },
)

test('loader code chained on unwrap() starts no RTK Query request after the response ends', async () => {
  const page = serveSummaryPage((requestSummary) => ({
    relatedLoaded: requestSummary('alpha')
      .unwrap()
      .then(() => requestSummary('beta')),
  }))
  const response = await page.handle(new Request('https://example.org/'))
  const { summary } = page.loads[0]!

  await response.body?.cancel()

  // The reset settles the loader's request with an AbortError, which unwrap() throws, so the chain stops.
  await expect(summary.unwrap()).rejects.toMatchObject({ name: 'AbortError' })
  expect(page.loads).toHaveLength(1)
})

test('concurrent requests have separate RTK Query caches, and each response resets only its own', async () => {
  const page = serveSummaryPage()
  const [first, second] = await Promise.all([
    page.handle(new Request('https://example.org/')),
    page.handle(new Request('https://example.org/')),
  ])
  const firstLoad = page.loads[0]!
  const secondLoad = page.loads[1]!
  const firstUpstream = page.upstream[0]!
  const secondUpstream = page.upstream[1]!

  // The same argument in another request never joins this request's upstream work or reads its cache entry.
  expect(page.upstream).toHaveLength(2)
  secondUpstream.respond(5)
  await secondLoad.summary

  expect(page.readSummary(firstLoad.store).isLoading).toBe(true)
  expect(page.readSummary(secondLoad.store).data).toEqual({ id: 'alpha', openTasks: 5 })

  await first.body?.cancel()

  expect(firstUpstream.signal.aborted).toBe(true)
  expect(secondLoad.summary.isSubscribed()).toBe(true)
  expect(page.readSummary(secondLoad.store).data).toEqual({ id: 'alpha', openTasks: 5 })

  await second.body?.cancel()
  expect(secondLoad.summary.isSubscribed()).toBe(false)
})

test('ending a response leaves a store without RTK Query APIs untouched', async () => {
  const stores: DefaultStore[] = []
  const createStore = (route: RouteState) => {
    const store = createDefaultStore(route)
    stores.push(store)
    return store
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const handle = createRequestHandler({
    routes: defineRoutes([index('page')]),
    modules: { page: { default: () => null } },
    createStore,
    render: () => Promise.resolve(new Response(readable)),
  })
  const response = await handle(new Request('https://example.org/'))
  const store = stores[0]!
  const state = store.getState()
  const notified = vi.fn()
  store.subscribe(notified)

  const body = response.text()
  await writable.close()
  await body

  expect(store.getState()).toBe(state)
  expect(notified).not.toHaveBeenCalled()
})
