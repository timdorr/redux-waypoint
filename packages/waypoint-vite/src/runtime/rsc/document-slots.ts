import type { ReactNode } from 'react'

import type { Deferred } from '../shared/deferred'
import type {
  DocumentContent,
  DocumentSlot,
  DocumentSnapshot,
  DocumentState,
  DocumentStore,
  RenderComponent,
  ServerSlots,
  Slot,
} from '../shared/flight-model'
import type { StateUpdates } from '../shared/state-updates'

import { stateChanges, withoutQuerySlices } from '@reduxjs/waypoint/internal/hydration'

import { ComponentFrameWriter } from '../shared/component-frames'
import { deferred } from '../shared/deferred'

/**
 * A registered slot waits until SSR renders that part of the tree. Once RSC sends the content, the slot waits
 * for SSR to acknowledge it.
 */
type SlotState =
  | { status: 'registered'; render(): ReactNode; content: Deferred<ReactNode> }
  | { status: 'sent'; received: Deferred<void> }

type RouteSlots = Partial<Record<Slot, SlotState>>

/**
 * RSC registers content inside-out. SSR requests only the slots its layouts render.
 * Hydration replays their Flight promises and never calls back into this object.
 */
export class DocumentSlots implements ServerSlots {
  private readonly initialState = deferred<DocumentSnapshot>()
  private captured = false
  private finished = false

  /** The key is the route's index in this request's matched chain. */
  private readonly routes = new Map<number, RouteSlots>()

  private readonly components?: ComponentFrameWriter

  constructor(
    private readonly store: DocumentStore,
    private readonly beforeLoaders: DocumentState,
    private readonly updates: StateUpdates,
    renderComponent?: RenderComponent,
  ) {
    if (renderComponent) this.components = new ComponentFrameWriter(renderComponent)
  }

  reachComponent = (position: string, file: string, caller: string) => {
    this.components?.reach(position, file, caller)
  }

  content(root: ReactNode): DocumentContent {
    const snapshot = this.initialState.promise
    return this.components ? { root, snapshot, components: this.components.stream } : { root, snapshot }
  }

  /** Save the render function until SSR asks for this view or its Pending fallback. */
  register(id: number, kind: Slot, render: () => ReactNode): DocumentSlot {
    const routeSlots = this.routes.get(id) ?? {}
    const content = deferred<ReactNode>()

    routeSlots[kind] = { status: 'registered', render, content }
    this.routes.set(id, routeSlots)

    return { id, slot: kind, result: content.promise }
  }

  request(id: number, kind: Slot) {
    const routeSlots = this.routes.get(id)
    const slot = routeSlots?.[kind]
    if (!routeSlots || slot?.status !== 'registered') return

    if (kind === 'pending') this.waitForSentContent(id)

    // A suspended render leaves the slot registered for React's next attempt.
    const content = slot.render()
    this.captureState()

    routeSlots[kind] = { status: 'sent', received: deferred<void>() }
    slot.content.resolve(content)
  }

  /** SSR has rendered this content. Any fallback waiting for it can now retry. */
  acknowledge(id: number, kind: Slot) {
    const routeSlots = this.routes.get(id)
    const slot = routeSlots?.[kind]
    if (!routeSlots || slot?.status !== 'sent') return

    slot.received.resolve()
    delete routeSlots[kind]
    if (!routeSlots.view && !routeSlots.pending) this.routes.delete(id)
  }

  /** Let Flight finish even when a layout omitted a child. Resolve slots SSR never requested with `null`. */
  finish() {
    if (this.finished) return
    this.finished = true
    this.captureState()

    this.components?.close()

    for (const routeSlots of this.routes.values()) {
      for (const slot of Object.values(routeSlots)) {
        if (slot.status === 'registered') slot.content.resolve(null)
        else slot.received.resolve()
      }
    }

    this.routes.clear()
  }

  /**
   * Give SSR a chance to render content we've already sent for this route or a child before showing a fallback
   * here.
   */
  private waitForSentContent(id: number) {
    for (const [depth, routeSlots] of this.routes) {
      if (depth >= id && routeSlots.view?.status === 'sent') throw routeSlots.view.received.promise
      if (depth > id && routeSlots.pending?.status === 'sent') throw routeSlots.pending.received.promise
    }
  }

  /**
   * The first snapshot initializes the browser store. After that, send changes. Managed component loaders can
   * dispatch between route renders, so subscribe to the store when the app uses them.
   */
  private captureState() {
    const state = this.store.getState()
    // dehydrate reads the live store. Capture the entries now, before another dispatch can reach the next frame.
    if (!this.captured) {
      this.captured = true
      const { slices, queries } = stateChanges(this.beforeLoaders, this.store)
      const waypoint = { ...state.waypoint, serverSlices: Object.keys(slices) }
      this.initialState.resolve({ state: { ...withoutQuerySlices(state), waypoint }, ...(queries && { queries }) })
    }
    this.updates.capture(state)

    if (this.components) this.updates.follow()
  }
}
