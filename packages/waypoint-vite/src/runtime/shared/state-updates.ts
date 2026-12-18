import type { Deferred } from './deferred'
import type { DocumentState, DocumentStore, StateChanges } from './flight-model'

import { deliverQueries, finishDelivery, updateDelivery, stateChanges } from '@reduxjs/waypoint/internal/hydration'

import { deferred } from './deferred'

/**
 * A finite Flight sequence of net reducer changes. Its owner decides when to sample
 * the request store and closes the sequence when its rendering work ends. A component response sends only RTK Query
 * entries, and reports the whole slices it leaves out to `dropSlices`.
 */
export class StateUpdates {
  private unsubscribe: (() => void) | undefined
  private controller: ReadableStreamDefaultController<StateChanges> | undefined

  readonly stream = new ReadableStream<StateChanges>({
    start: (controller) => {
      this.controller = controller
    },
    cancel: () => {
      this.stopFollowing()
      this.controller = undefined
    },
  })

  private previous?: DocumentState
  private position = 0

  constructor(
    private readonly store: DocumentStore,
    private readonly dropSlices?: (keys: readonly string[]) => void,
  ) {}

  /** Remember the first snapshot. For later snapshots, send the slices and settled cache entries that changed. */
  capture(state = this.store.getState()) {
    if (!this.controller) return

    const previous = this.previous
    this.previous = state
    if (!previous || previous === state) return

    let changes = stateChanges(previous, this.store)
    if (this.dropSlices) {
      const dropped = Object.keys(changes.slices)
      if (dropped.length) this.dropSlices(dropped)

      changes = changes.queries ? { slices: {}, queries: changes.queries } : { slices: {} }
    }

    if (!Object.keys(changes.slices).length && !changes.queries) return

    this.controller.enqueue(changes)
    this.position++
  }

  /**
   * Send the changes made so far and return how many frames precede this point. The browser renders a view stamped
   * with this count only after applying that many frames. Before the first snapshot there is nothing to send: the
   * document snapshot or refresh checkpoint taken later covers that state.
   */
  mark() {
    if (this.previous) this.capture()

    return this.position
  }

  /** Check for changes whenever the store notifies subscribers, until the stream closes. */
  follow() {
    if (!this.controller || this.unsubscribe) return

    this.previous = this.store.getState()
    this.unsubscribe = this.store.subscribe(() => this.capture())
  }

  /**
   * Sample the store once more so changes since the last sample are not lost. The owner may never follow the store,
   * and RTK delays subscriber notifications for auto-batched actions, including RTK Query results.
   */
  close() {
    this.stopFollowing()
    this.capture()

    this.controller?.close()
    this.controller = undefined
  }

  private stopFollowing() {
    this.unsubscribe?.()
    this.unsubscribe = undefined
  }
}

/** Apply one update frame. The browser delivers RTK Query results through their APIs, while SSR only dispatches. */
export type DeliverUpdate = (update: ReturnType<typeof updateDelivery>) => void

export interface ReceivedUpdates {
  /**
   * Deliver buffered frames immediately and later frames as they arrive, while the store owns the delivery. Later
   * calls return the first call's promise, so a commit that fails after attaching cannot apply a frame twice. The
   * promise settles once reading stops. If the current delivery fails, call `recover` once with the error. That
   * includes a stream that ends without a frame that a view waits for, or that a view asks for later.
   */
  attach(
    store: DocumentStore,
    deliveryId: string,
    deliver: DeliverUpdate,
    recover: (error: unknown) => void,
  ): Promise<void>

  /**
   * Like `attach`, for a component response, which adds RTK Query results to the page that is shown. Its frames apply
   * until the signal aborts, and it starts and finishes no route delivery. `response` is this response's place among
   * the delivery's component requests.
   */
  attachQueries(store: DocumentStore, response: number, recover: (error: unknown) => void): Promise<void>

  /**
   * Wait until the first `position` frames have reached this browser, whether or not a store has applied them. Also
   * settle once reading stops without them. The delivery reports what went missing as `attach` and `reached` describe.
   */
  arrived(position: number): Promise<void>

  /**
   * Wait until the store has applied the first `position` frames. Return `undefined` once it has, or once the delivery
   * retires. Otherwise return the same promise for every call with this position, so React can suspend on it. If the
   * delivery fails, that promise never settles: the view must not render without the frames sent before it, and the
   * delivery's owner recovers. Asking a complete delivery for a frame it never sent fails it.
   */
  reached(position: number): Promise<void> | undefined
}

const missingFrames = 'The update stream ended before the frames a view needs.'

/** A page accepts frames while its delivery ID is current. Component requests apply individual query entries. */
type UpdateTarget = { acceptsUpdates(): boolean; deliver(frame: StateChanges): void; finish(): void }

type Attachment = {
  target: UpdateTarget
  recover(error: unknown): void
  done: Promise<void>
}

function waitForPosition(waiters: Map<number, Deferred<void>>, position: number) {
  const existing = waiters.get(position)
  if (existing) return existing.promise

  const pending = deferred<void>()
  waiters.set(position, pending)
  return pending.promise
}

function releaseWaiters(waiters: Map<number, Deferred<void>>, through = Infinity) {
  for (const [position, pending] of waiters) {
    if (position > through) continue

    waiters.delete(position)
    pending.resolve()
  }
}

/**
 * Read a delivery's update frames from the moment its response is decoded. Frames wait in a buffer until the
 * delivery attaches a store, so a navigation can apply them before its first render.
 */
export function readStateUpdates(stream: ReadableStream<StateChanges>, signal?: AbortSignal): ReceivedUpdates {
  const reader = stream.getReader()
  const buffered: StateChanges[] = []
  let attachment: Attachment | undefined

  const awaitingArrival = new Map<number, Deferred<void>>()
  let received = 0
  let stoppedReading = false

  const awaitingApplication = new Map<number, Deferred<void>>()
  let applied = 0
  let status: 'reading' | 'complete' | 'failed' | 'retired' = 'reading'

  // Canceling also settles a pending read, even if the server never sends another update.
  const cancel = () => {
    void reader.cancel(signal?.reason).catch(() => {})
  }

  function isCurrent(target: UpdateTarget) {
    return target.acceptsUpdates() && !signal?.aborted
  }

  function applyFrame(target: UpdateTarget, frame: StateChanges) {
    if (!isCurrent(target)) {
      cancel()
      return
    }

    target.deliver(frame)
    applied++
    releaseWaiters(awaitingApplication, applied)
  }

  async function readFrames() {
    signal?.addEventListener('abort', cancel, { once: true })

    try {
      while (!signal?.aborted) {
        const frame = await reader.read()
        if (frame.done) return

        if (attachment) applyFrame(attachment.target, frame.value)
        else buffered.push(frame.value)

        received++
        releaseWaiters(awaitingArrival, received)
      }
    } finally {
      stoppedReading = true
      releaseWaiters(awaitingArrival)

      signal?.removeEventListener('abort', cancel)
      cancel()
      reader.releaseLock()
    }
  }

  const reading = readFrames()
  // A read error waits for attach, which reports it only while the delivery is current.
  void reading.catch(() => {})

  async function applyUpdates(target: UpdateTarget) {
    try {
      for (const frame of buffered.splice(0)) applyFrame(target, frame)
      if (isCurrent(target)) await reading
    } catch (error) {
      if (!isCurrent(target)) return

      status = 'failed'
      throw error
    } finally {
      cancel()

      // Decide this before finish() clears the active delivery ID. Failed views must keep waiting for recovery.
      if (!isCurrent(target)) {
        status = 'retired'
        releaseWaiters(awaitingApplication)
      }

      target.finish()
    }

    if (status === 'retired') return

    // A subscriber can first ask for a missing frame during the final Redux dispatch.
    if (awaitingApplication.size) {
      status = 'failed'
      throw new Error(missingFrames)
    }

    status = 'complete'
  }

  function attachTarget(target: UpdateTarget, recover: (error: unknown) => void) {
    if (attachment) return attachment.done

    // A synchronous dispatch can re-enter attach while we drain the buffer.
    const done = deferred<void>()
    attachment = { target, recover, done: done.promise }
    done.resolve(applyUpdates(target).catch(recover))
    return done.promise
  }

  return {
    attach(store, deliveryId, deliver, recover) {
      const isCurrentDelivery = () => store.getState().waypoint.delivery?.id === deliveryId

      return attachTarget(
        {
          acceptsUpdates: isCurrentDelivery,
          deliver: (frame) => deliver(updateDelivery(deliveryId, frame)),
          finish: () => {
            if (isCurrentDelivery()) store.dispatch(finishDelivery(deliveryId))
          },
        },
        recover,
      )
    },

    attachQueries(store, response, recover) {
      return attachTarget(
        { acceptsUpdates: () => true, deliver: (frame) => deliverQueries(store, frame.queries, response), finish() {} },
        recover,
      )
    },

    arrived(position) {
      if (stoppedReading || received >= position) return Promise.resolve()

      return waitForPosition(awaitingArrival, position)
    },

    reached(position) {
      if (status === 'retired' || applied >= position) return undefined
      // The visit ended after its stream completed, so this view is leaving.
      if (status === 'complete' && signal?.aborted) return undefined

      // A complete stream sent every frame before it ended, so a view that asks for another one shows that frames went
      // missing. Recover outside React's render.
      if (status === 'complete' && attachment) {
        const { recover } = attachment
        status = 'failed'
        queueMicrotask(() => recover(new Error(missingFrames)))
      }

      return waitForPosition(awaitingApplication, position)
    },
  }
}
