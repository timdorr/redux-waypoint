import type { Reducer, UnknownAction } from '@reduxjs/toolkit'

import type { DocumentState, DocumentStore, RouteState } from '../store'
import type { QueryChanges } from './query-cache'

import { createAction, nanoid } from '@reduxjs/toolkit'

import {
  changedQueries,
  claimDeliveredQueries,
  isQuerySlice,
  retainDeliveredQueries,
  startResponseOrder,
  hydrateDeliveredQueries,
} from './query-cache'

export type { DocumentState, DocumentStore } from '../store'
export type { DeliveredQuery, QueryChanges } from './query-cache'

export { withoutQuerySlices } from './query-cache'

type Slices = Record<string, unknown>

/**
 * Redux changes sent from the server. `slices` has the new values of changed slices, which the browser replaces
 * whole. `queries` has changed RTK Query cache entries, which the browser applies one at a time. Without them,
 * `queries` is omitted.
 */
export type StateChanges = { slices: Slices; queries?: QueryChanges }

/** Waypoint owns its own slice and applies RTK Query API slices by entry. It replaces every other slice whole. */
function isWholeSlice(key: string, value: unknown) {
  return key !== 'waypoint' && !isQuerySlice(key, value)
}

/** Compare whole slices by identity. If a loader assigns the existing value, there's no change to send. */
function changedSlices(previous: Slices, state: Slices): Slices {
  return Object.fromEntries(
    Object.entries(state).filter(([key, value]) => isWholeSlice(key, value) && !Object.is(previous[key], value)),
  )
}

export function stateChanges(previous: Slices, store: DocumentStore): StateChanges {
  const slices = changedSlices(previous, store.getState())
  const queries = changedQueries(previous, store)

  return queries ? { slices, queries } : { slices }
}

/** Read previously delivered slices from this request, including values equal to their reducer defaults. */
function pickServerSlices(state: Slices, keys: readonly string[] = []): Slices {
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(state, key)).map((key) => [key, state[key]]))
}

/**
 * Start this route's delivery with the first set of changes. Generate the ID when creating the action so
 * replaying it uses the original ID.
 */
export const startDelivery = createAction(
  '@@waypoint/delivery/start',
  (route: RouteState, changes: StateChanges, id = nanoid(), restoredSlices?: readonly string[]) => ({
    payload: { route, changes, restoredSlices },
    meta: id,
  }),
)

/** Start a new response for the same page, preserving every slice edited since the page arrived. */
export const refreshDelivery = createAction(
  '@@waypoint/delivery/refresh',
  (changes: StateChanges, checkpoint: Slices) => ({
    payload: { changes, checkpoint },
    meta: nanoid(),
  }),
)

/**
 * Apply one streamed update to the current delivery. Keep the historical Redux type and action shape for replay.
 */
export const updateDelivery = createAction('@@waypoint/delivery/restore', (id: string, changes: StateChanges) => ({
  payload: changes,
  meta: id,
}))

export const finishDelivery = createAction<string>('@@waypoint/delivery/finish')

/**
 * Flush the batched cache updates from a component response. A component response adds to the page that is
 * shown, so it starts no delivery and leaves every other slice alone.
 */
export const deliverComponentQueries = createAction<QueryChanges>('@@waypoint/delivery/component-queries')

export type DeliveryAction =
  | ReturnType<typeof startDelivery>
  | ReturnType<typeof refreshDelivery>
  | ReturnType<typeof updateDelivery>

export function deliveryIdOf(action: DeliveryAction | ReturnType<typeof finishDelivery>): string {
  return finishDelivery.match(action) ? action.payload : action.meta
}

/** Starting or refreshing a delivery always applies. Its later updates apply only while it is the current delivery. */
function isCurrentDelivery(state: DocumentState, action: DeliveryAction) {
  return !updateDelivery.match(action) || state.waypoint.delivery?.id === deliveryIdOf(action)
}

/** Remember delivered slices even when their values match the browser, so a future refresh can reset them. */
function applyDeliveredSlices<State extends DocumentState & Slices>(state: State, changes: Slices): State {
  const { serverSlices = [], localEdits = [] } = state.waypoint
  const delivered = Object.entries(changes).filter(
    ([key]) => Object.hasOwn(state, key) && isWholeSlice(key, state[key]) && !localEdits.includes(key),
  )
  const updates = delivered.filter(([key, value]) => !Object.is(state[key], value))
  const added = delivered.map(([key]) => key).filter((key) => !serverSlices.includes(key))

  if (!updates.length && !added.length) return state

  const waypoint = added.length ? { ...state.waypoint, serverSlices: [...serverSlices, ...added] } : state.waypoint
  return { ...state, ...Object.fromEntries(updates), waypoint }
}

/**
 * Mark a slice as edited in the same reducer call that changes it, including actions dispatched by middleware. A
 * later edit back to the original value still counts as a client edit. RTK Query changes its API slices for its own
 * bookkeeping, and deliveries apply their entries individually, so they are never edits.
 */
function recordLocalEdits<State extends DocumentState & Slices>(previous: State, next: State): State {
  const { localEdits } = previous.waypoint
  if (!localEdits || next === previous) return next

  const newlyEdited = Object.keys(next).filter(
    (key) => isWholeSlice(key, next[key]) && !Object.is(next[key], previous[key]) && !localEdits.includes(key),
  )
  if (!newlyEdited.length) return next

  return {
    ...next,
    waypoint: { ...next.waypoint, localEdits: [...localEdits, ...newlyEdited] },
  }
}

/**
 * Reconcile whole slices for the current page. `serverSlices` records keys the server has supplied. A key can also
 * appear in `localEdits`, in which case the browser value takes precedence. RTK Query entries are updated separately.
 *
 * | Event | Effect on whole slices |
 * | --- | --- |
 * | Document hydration | Seed server ownership from the snapshot and start tracking local edits. |
 * | Navigation commit | Start fresh ownership lists. Existing values carry over unless the destination supplies them. |
 * | Revalidation | Keep both lists. Read prior server slices from the checkpoint, then overlay the delivered changes. |
 * | Streamed update | Accept unedited slices from the active delivery. Even an equal value establishes ownership. |
 * | Local reducer change | Protect the whole slice until navigation, even if a later edit restores its old value. |
 * | Delivery finish | Retire the delivery ID. Both ownership lists stay with the page. |
 */
function reconcilePageSlices<State extends DocumentState & Slices>(
  state: State,
  action: UnknownAction,
  reduce: Reducer<State>,
): State {
  let next = state
  let changes: StateChanges

  if (startDelivery.match(action)) {
    const { route, restoredSlices } = action.payload
    const waypoint = {
      pathname: route.pathname,
      pattern: route.pattern,
      delivery: { id: deliveryIdOf(action) },
      localEdits: [],
      ...(restoredSlices?.length && { serverSlices: restoredSlices }),
    }

    next = { ...state, waypoint }
    changes = action.payload.changes
  } else if (refreshDelivery.match(action)) {
    const page = state.waypoint
    const { changes: refreshed, checkpoint } = action.payload
    const previouslyOwned = pickServerSlices(checkpoint, page.serverSlices)
    const waypoint = { ...page, delivery: { id: deliveryIdOf(action) }, localEdits: page.localEdits ?? [] }

    next = { ...state, waypoint }
    changes = { ...refreshed, slices: { ...previouslyOwned, ...refreshed.slices } }
  } else if (updateDelivery.match(action)) {
    if (!isCurrentDelivery(state, action)) return state
    changes = action.payload
  } else {
    return recordLocalEdits(state, reduce(state, action))
  }

  return applyDeliveredSlices(next, changes.slices)
}

/**
 * Keep the active delivery ID and the page's edited slice names in Redux state so action replay
 * reconstructs both. Only document restoration or a navigation starts a new page.
 */
export function withDocumentHydration<State extends DocumentState & Slices>(reduce: Reducer<State>): Reducer<State> {
  return (state, action) => {
    if (!state) return reduce(state, action)

    if (deliverComponentQueries.match(action)) return state

    if (finishDelivery.match(action)) {
      if (state.waypoint.delivery?.id !== deliveryIdOf(action)) return state

      const { delivery: _finished, ...waypoint } = state.waypoint
      return { ...state, waypoint }
    }

    return reconcilePageSlices(state, action, reduce)
  }
}

/** A delivery's request was sent before any component request for its page. */
const deliveryResponse = 0

/** Drop the update's cache entries that a component response for the shown delivery has delivered since. */
function withoutNewerQueries(store: DocumentStore, update: ReturnType<typeof updateDelivery>) {
  const { slices, queries } = update.payload
  if (!queries || !isCurrentDelivery(store.getState(), update)) return update

  const claimed = claimDeliveredQueries(store, queries, deliveryResponse)
  if (claimed === queries) return update

  return updateDelivery(deliveryIdOf(update), claimed ? { slices, queries: claimed } : { slices })
}

/**
 * Apply a delivery in the browser. RTK Query results go through their APIs first. RTK auto-batches those updates, so
 * the unbatched Waypoint action that follows sends the delivery's only immediate store notification. Once the store
 * accepts the delivery, its entries stay subscribed while their page is shown. RTK Query copies those subscriptions
 * into the store later, on its own timer.
 *
 * The delivery's own response comes before the component requests made for its page. Its update frames never replace
 * an entry that one of those component responses delivered. A delivery that starts or refreshes a page starts that
 * order over once the store accepts it.
 */
export function deliverChanges(store: DocumentStore, delivered: DeliveryAction) {
  const action = updateDelivery.match(delivered) ? withoutNewerQueries(store, delivered) : delivered
  const { queries } = updateDelivery.match(action) ? action.payload : action.payload.changes
  if (queries && isCurrentDelivery(store.getState(), action)) hydrateDeliveredQueries(store, queries)

  store.dispatch(action)

  if (store.getState().waypoint.delivery?.id !== deliveryIdOf(action)) return
  // The page's component requests start after this commit, and the previous delivery's stop with it.
  if (!updateDelivery.match(action)) startResponseOrder(store)
  retainDeliveredQueries(store, queries, startDelivery.match(action))
}

/**
 * Apply the RTK Query results that a component response delivered, as a delivery applies its own. They're kept for the
 * page that is shown. Whole slices never arrive this way: a component's own store starts from reducer defaults, so its
 * slices would overwrite the page's state instead of adding to it.
 *
 * `response` is this response's place in the shown delivery's order: the delivery's own response is 0, and its
 * component requests count up from 1 in the order the browser sends them. For each entry, a result from an earlier
 * response never replaces one from a later response, whichever arrives first.
 */
export function deliverQueries(store: DocumentStore, queries: QueryChanges | undefined, response: number) {
  const claimed = claimDeliveredQueries(store, queries, response)
  if (!claimed) return

  hydrateDeliveredQueries(store, claimed)
  store.dispatch(deliverComponentQueries(claimed))
  retainDeliveredQueries(store, claimed, false)
}
