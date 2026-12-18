import type { Middleware, Reducer, ReducersMapObject, Store, ThunkDispatch, UnknownAction } from '@reduxjs/toolkit'
import type { CombinedState, ApiUtil, DehydratedQueryEntry, EndpointDefinitions } from '@reduxjs/toolkit/query'

import type { DocumentState, DocumentStore } from '../store'

import { isRejected } from '@reduxjs/toolkit'

/**
 * The parts of an RTK Query API that Waypoint uses. Method syntax keeps APIs with specific endpoint and argument
 * types assignable, including React and injected APIs.
 */
export interface QueryApi<ReducerPath extends string = string> {
  readonly reducerPath: ReducerPath
  readonly reducer: Reducer
  readonly middleware: Middleware
  readonly endpoints: {
    readonly [endpointName: string]: {
      initiate(arg: unknown, options: object): unknown
      matchRejected(action: unknown): boolean
    }
  }
  readonly util: Pick<ApiUtil<{}, ReducerPath, string>, 'hydrate' | 'dehydrate' | 'resetApiState'>
}

/** Registered APIs require thunk middleware, even though DocumentStore only describes plain Redux dispatch. */
type QueryDispatch = ThunkDispatch<DocumentState, unknown, UnknownAction>

/** Pending queries stay on the server until a later frame delivers their result. */
export type DeliveredQuery = Exclude<DehydratedQueryEntry, { status: 'pending' }>

/** Settled cache entries by API reducer path, then by query cache key. */
export type QueryChanges = Record<string, Record<string, DeliveredQuery>>

/** An API slice as RTK Query keeps it in the store. */
type QuerySlice = CombinedState<EndpointDefinitions, string, string>
type QueryEntry = QuerySlice['queries'][string]

// The browser and the server both provide console, but this module compiles without DOM or Node globals.
declare const console: { error(message: string): void }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** Recognize an API slice by its shape, so functions of plain state need no API objects. */
export function isQuerySlice(key: string, value: unknown): value is QuerySlice {
  return isRecord(value) && isRecord(value.queries) && isRecord(value.config) && value.config.reducerPath === key
}

// RTK Query's utilities exist only on the API object, and nothing in a store links back to it.
const declaredApis = new WeakMap<Store, readonly QueryApi[]>()

export function registerQueryApis(store: Store, apis: readonly QueryApi[]) {
  declaredApis.set(store, apis)
}

export function queryApisOf(store: Store): readonly QueryApi[] {
  return declaredApis.get(store) ?? []
}

/** Assemble the reducer map once, before any request store is created. */
export function installQueryReducers(reducers: ReducersMapObject | undefined, apis: readonly QueryApi[]) {
  const apiReducers = new Map<string, Reducer>()
  const reducerPaths = new Map<Reducer, string>()

  for (const { reducerPath, reducer } of apis) {
    if (reducerPath === 'waypoint') throw new Error('The "waypoint" reducer key is reserved.')
    if (apiReducers.has(reducerPath)) {
      throw new Error(
        `Multiple RTK Query API registrations use reducerPath "${reducerPath}". Register each API once with a unique reducerPath.`,
      )
    }
    const existingPath = reducerPaths.get(reducer)
    if (existingPath !== undefined) {
      throw new Error(`RTK Query API registrations at "${existingPath}" and "${reducerPath}" share the same reducer.`)
    }

    apiReducers.set(reducerPath, reducer)
    reducerPaths.set(reducer, reducerPath)
  }

  for (const [key, reducer] of Object.entries(reducers ?? {})) {
    if (apiReducers.has(key) && apiReducers.get(key) !== reducer) {
      throw new Error(`RTK Query API "${key}" must use its reducer at reducer.${key}.`)
    }

    const path = reducerPaths.get(reducer)
    if (path !== undefined && key !== path) {
      throw new Error(`RTK Query API "${path}" uses reducer.${path}. Remove its duplicate reducer at reducer.${key}.`)
    }
  }

  return { ...reducers, ...Object.fromEntries(apiReducers) }
}

/** Without its API object, Waypoint has no supported way to deliver an API slice's cache entries. */
export function assertQueryApisDeclared(state: object, apis: readonly QueryApi[]) {
  for (const [key, value] of Object.entries(state)) {
    if (isQuerySlice(key, value) && !apis.some((api) => api.reducerPath === key)) {
      throw new Error(
        `Reducer "${key}" is an RTK Query API. Add it to defineStore's apis option so Waypoint can deliver its cache entries.`,
      )
    }
  }
}

/**
 * What a server store saves for an error that a query or mutation threw, such as a database driver's. Its message and
 * stack can describe the server, so only the server's log has them, as for a loader's error.
 */
const thrownError = { message: 'Unable to complete this request.' }

/**
 * What it saves for a request that stopped. RTK marks any error named `AbortError` as an abort, including an
 * implementation's own, so the store keeps only the name, which still tells a reader that the request was cancelled.
 */
const abortedError = { name: 'AbortError', ...thrownError }

/**
 * Save Waypoint's message in place of each error that a query or mutation of these APIs throws. RTK Query saves a
 * thrown error's name, message and stack where it saves a returned error, and the server renders and delivers what its
 * store has. RTK Query logs an error that it catches while the request runs, and middleware outside this one still sees
 * it in the rejected action. A mutation's `initiate()` result comes from its thunk rather than the store, so it still
 * has the thrown error.
 */
export function maskThrownQueryErrors(apis: readonly QueryApi[]): Middleware {
  // Read the endpoints when an action arrives, so those injected after the store was created count too.
  const isEndpointRejection = (action: unknown) =>
    apis.some((api) => Object.values(api.endpoints).some((endpoint) => endpoint.matchRejected(action)))

  return () => (next) => (action) => {
    // An error that the endpoint returned rejects with a value, and the app chose what it says.
    if (!isRejected(action) || action.meta.rejectedWithValue || !isEndpointRejection(action)) return next(action)

    return next({ ...action, error: action.meta.aborted ? abortedError : thrownError })
  }
}

/** The state without RTK Query API slices. A state without them is returned unchanged. */
export function withoutQuerySlices(state: DocumentState): DocumentState {
  const slices = Object.entries(state)
  if (!slices.some(([key, value]) => isQuerySlice(key, value))) return state

  return {
    ...Object.fromEntries(slices.filter(([key, value]) => !isQuerySlice(key, value))),
    waypoint: state.waypoint,
  }
}

/**
 * Ask each API for the settled entries that changed since the previous frame. RTK Query leaves cache keys out of
 * its payload. Keep the keys from the filter in payload order so response ordering and page retention also work
 * with custom serializeQueryArgs implementations.
 */
export function changedQueries(previous: Record<string, unknown>, store: DocumentStore) {
  const state: Record<string, unknown> = store.getState()
  const dispatch = store.dispatch as QueryDispatch
  let changes: QueryChanges | undefined

  for (const api of queryApisOf(store)) {
    const { reducerPath } = api
    const slice = state[reducerPath]
    const before = previous[reducerPath]
    if (before === slice || !isQuerySlice(reducerPath, slice)) continue
    const previousQueries = isQuerySlice(reducerPath, before) ? before.queries : {}
    if (previousQueries === slice.queries) continue

    const keys: string[] = []
    const payload = dispatch(
      api.util.dehydrate({
        shouldDehydrateQuery({ queryCacheKey }) {
          if (slice.queries[queryCacheKey] === previousQueries[queryCacheKey]) return false
          keys.push(queryCacheKey)
          return true
        },
        // The request store already masks thrown errors. Preserve errors the app deliberately returned.
        redactError: (error) => error,
      }),
    )

    for (const [index, entry] of payload.queries.entries()) {
      if (entry.status === 'pending') continue
      changes ??= {}
      changes[reducerPath] ??= {}
      changes[reducerPath][keys[index]!] = entry
    }
  }

  return changes
}

/** One cache entry across APIs, by reducer path and query cache key. */
function entryId(reducerPath: string, queryCacheKey: string) {
  return `${reducerPath}\0${queryCacheKey}`
}

/**
 * The newest response that delivered each cache entry for the shown delivery. The delivery's own response is 0, and
 * its component requests count up from 1 in the order the browser sends them.
 */
const newestResponses = new WeakMap<Store, Map<string, number>>()

/** A delivery that starts or refreshes a page is the first response for it, so the order starts over. */
export function startResponseOrder(store: Store) {
  newestResponses.set(store, new Map())
}

/**
 * Keep the delivered entries that no later response has delivered, and record this response as theirs. Returns the
 * same object when it keeps every entry, and `undefined` when it keeps none.
 *
 * Server responses for one delivery are ordered by when the browser sent their requests. An entry that a later
 * response delivered keeps its result when an earlier response delivers it again. The browser's own RTK Query requests
 * are not part of this order. RTK Query doesn't expose the order in which a store starts its requests, so a delivered
 * result applies when it arrives, as `hydrateDeliveredQueries` describes.
 */
export function claimDeliveredQueries(
  store: Store,
  queries: QueryChanges | undefined,
  response: number,
): QueryChanges | undefined {
  if (!queries) return undefined

  let newest = newestResponses.get(store)
  if (!newest) newestResponses.set(store, (newest = new Map()))

  let claimed: QueryChanges | undefined
  let droppedAny = false
  for (const [reducerPath, entries] of Object.entries(queries)) {
    for (const [queryCacheKey, entry] of Object.entries(entries)) {
      const id = entryId(reducerPath, queryCacheKey)
      if ((newest.get(id) ?? 0) > response) {
        droppedAny = true
        continue
      }

      newest.set(id, response)
      claimed ??= {}
      claimed[reducerPath] ??= {}
      claimed[reducerPath][queryCacheKey] = entry
    }
  }

  return droppedAny ? claimed : queries
}

/**
 * Waypoint has already ordered server responses by the request that produced them. Trust those results even if
 * the browser clock is ahead. An older browser request can still settle its status, but cannot replace the data.
 */
export function hydrateDeliveredQueries(store: DocumentStore, queries: QueryChanges) {
  const dispatch = store.dispatch as QueryDispatch
  const state: Record<string, unknown> = store.getState()

  for (const api of queryApisOf(store)) {
    const { reducerPath } = api
    const delivered = queries[reducerPath]
    if (!delivered) continue

    const slice = state[reducerPath]
    const browserQueries = isQuerySlice(reducerPath, slice) ? slice.queries : {}
    const missingEndpoints = new Set<string>()
    const idle: DeliveredQuery[] = []
    const running: DeliveredQuery[] = []

    for (const [queryCacheKey, entry] of Object.entries(delivered)) {
      if (!Object.hasOwn(api.endpoints, entry.endpointName)) {
        missingEndpoints.add(entry.endpointName)
        continue
      }

      if (browserQueries[queryCacheKey]?.status === 'pending') running.push(entry)
      else idle.push(entry)
    }

    if (missingEndpoints.size) {
      const names = Array.from(missingEndpoints, (name) => `"${name}"`).join(', ')
      console.error(
        `RTK Query endpoints ${names} are not defined on the browser API "${reducerPath}", so Waypoint skipped ` +
          'their delivered cache entries. Define or inject endpoints that loaders use in a module the store imports.',
      )
    }

    function hydrate(entries: DeliveredQuery[], keepRequestState: boolean) {
      if (!entries.length) return
      dispatch(
        api.util.hydrate(
          { version: 1, reducerPath, queries: entries },
          {
            runLifecycles: true,
            shouldReplaceEntry: () => true,
            ignoreEarlierFetches: true,
            keepRequestState,
          },
        ),
      )
    }

    // Settled entries also have request IDs. Keeping their status would hide a failure or leave an old error
    // in place after a success. Only a request that is still running should keep control of its status.
    hydrate(idle, false)
    hydrate(running, true)
  }
}

/** A query subscription as RTK Query's `initiate` returns it. */
type QuerySubscription = { unsubscribe(): void; isSubscribed(): boolean }

/** Waypoint's subscriptions for the page that is shown, by reducer path and query cache key. */
type PageQueries = Map<string, QuerySubscription>

const shownPages = new WeakMap<Store, PageQueries>()

/**
 * Retention only adds lifetime. These options override an API's `refetchOnMountOrArgChange`, and they leave refetching
 * on focus and reconnect to the query hooks that ask for it.
 */
const retentionOptions = {
  forceRefetch: false,
  subscriptionOptions: { refetchOnFocus: false, refetchOnReconnect: false },
}

/** Subscribing never starts a request for these entries: it joins a running request or reuses a result. */
function isRetainable(entry: QueryEntry) {
  return entry?.status === 'pending' || entry?.fulfilledTimeStamp !== undefined
}

/**
 * Keep delivered entries subscribed while the page that received them is shown, so views that only select them keep
 * their data. Each page has one subscription per key. A delivery that starts a page moves the previous page's
 * subscriptions for keys it delivers again, and unsubscribes the rest. RTK Query then collects those entries after
 * `keepUnusedDataFor`, unless another subscriber still uses them.
 */
export function retainDeliveredQueries(store: DocumentStore, queries: QueryChanges | undefined, startsPage: boolean) {
  const apis = queryApisOf(store)
  if (!apis.length) return

  const previous = startsPage ? shownPages.get(store) : undefined
  const page: PageQueries = startsPage ? new Map() : (shownPages.get(store) ?? new Map())
  shownPages.set(store, page)

  // RTK Query requires the thunk middleware, so this store dispatches `initiate` thunks and returns their result.
  const subscribe = store.dispatch as (initiation: unknown) => QuerySubscription
  const state: Record<string, unknown> = store.getState()

  for (const api of apis) {
    const delivered = queries?.[api.reducerPath]
    const slice = state[api.reducerPath]
    if (!delivered || !isQuerySlice(api.reducerPath, slice)) continue

    for (const [queryCacheKey, { endpointName, originalArgs }] of Object.entries(delivered)) {
      const endpoint = Object.hasOwn(api.endpoints, endpointName) ? api.endpoints[endpointName] : undefined
      if (!endpoint || !isRetainable(slice.queries[queryCacheKey])) continue

      // RTK Query drops every subscriber when an entry is removed, so a stored subscription may have ended.
      const id = entryId(api.reducerPath, queryCacheKey)
      if (page.get(id)?.isSubscribed()) continue

      const previousSubscription = previous?.get(id)
      if (previous && previousSubscription?.isSubscribed()) {
        page.set(id, previousSubscription)
        previous.delete(id)
        continue
      }

      page.set(id, subscribe(endpoint.initiate(originalArgs, retentionOptions)))
    }
  }

  // Leaving a page never aborts a request, which other subscribers may share.
  for (const subscription of previous?.values() ?? []) subscription.unsubscribe()
}

/**
 * Reset each API when a request's page ends. This releases loader subscriptions without arming their
 * `keepUnusedDataFor` timers, clears RTK Query's other timers, and aborts upstream requests that are still running.
 *
 * The reset settles those requests' `initiate` promises with an `AbortError` result instead of rejecting them, so
 * loader code chained on one keeps running. A request that code starts afterward is not released. Loaders that request
 * more after a result arrives should stop once their request signal aborts, or chain on `unwrap()`, which rejects with
 * that `AbortError`.
 */
export function releaseQueries(store: Store) {
  for (const api of queryApisOf(store)) store.dispatch(api.util.resetApiState())
}
