import type { NavigationAction, NavigationController, NavigationState } from '@reduxjs/waypoint/internal/navigation'

import type { StateChanges } from '../src/runtime/shared/flight-model'

import { createApi, fakeBaseQuery } from '@reduxjs/toolkit/query'
import { defineStore } from '@reduxjs/waypoint'
import { idleNavigation } from '@reduxjs/waypoint/internal/navigation'
import { serializeComponentInputs } from '@reduxjs/waypoint/internal/selection'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { deferred } from '../../waypoint/test/helpers/async'
import { createComponentLoads, createShownComponents } from '../src/runtime/browser/component-loading'

/** Flight payloads by the name a test stream sends in their place. */
const payloads = vi.hoisted(() => new Map<string, unknown>())

// The mocked decoder returns the payload that a test stream names, so a test builds responses from plain values.
vi.mock('@vitejs/plugin-rsc/browser', () => ({
  createFromReadableStream: async (stream: ReadableStream<Uint8Array>) =>
    payloads.get(await new Response(stream).text()),
}))

const route = { pathname: '/projects/alpha', pattern: '/projects/:id' }
const file = 'components/ProjectMembers.tsx'
const alpha = serializeComponentInputs({ project: 'alpha' })
const beta = serializeComponentInputs({ project: 'beta' })
// Another input whose loader also asks RTK Query for the alpha project's members.
const alphaFirstFive = serializeComponentInputs({ project: 'alpha', limit: 5 })

const projectsApi = createApi({
  reducerPath: 'projectsApi',
  baseQuery: fakeBaseQuery(),
  endpoints: (build) => ({
    getMembers: build.query<string[], string>({ queryFn: () => ({ data: [] }) }),
  }),
})

const createStore = defineStore({
  reducer: { [projectsApi.reducerPath]: projectsApi.reducer },
  middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(projectsApi.middleware),
  apis: [projectsApi],
})

const selectAlphaMembers = projectsApi.endpoints.getMembers.select('alpha')
const selectBetaMembers = projectsApi.endpoints.getMembers.select('beta')

/** An update frame with the members of each project, as a component's loader leaves them in RTK Query. */
function membersFrame(members: Record<string, string[]>): StateChanges {
  const entries = Object.entries(members).map(([project, data]) => [
    `getMembers("${project}")`,
    { status: 'fulfilled', endpointName: 'getMembers', originalArgs: project, data } as const,
  ])
  return { slices: {}, queries: { projectsApi: Object.fromEntries(entries) } }
}

let nextPayload = 0

/** A stream that stands in for the Flight encoding of `payload`. */
function flightStream(payload: unknown) {
  const name = `payload ${nextPayload++}`
  payloads.set(name, payload)
  return new Response(name).body!
}

/** The update stream of a component whose loader changed nothing. */
function noUpdates() {
  return new ReadableStream<StateChanges>({
    start(controller) {
      controller.close()
    },
  })
}

/** A component response as Waypoint sends it: the component's view, then the update frames its loader produced. */
function componentResponse(view: string, updates = noUpdates()) {
  const delivery = { content: flightStream({ component: view }), updates }
  return new Response(flightStream(delivery), { headers: { 'Content-Type': 'text/x-component' } })
}

/** Update frames that the test sends and fails. */
function controlledUpdates() {
  let controller!: ReadableStreamDefaultController<StateChanges>
  const stream = new ReadableStream<StateChanges>({
    start(streamController) {
      controller = streamController
    },
  })

  return {
    stream,
    send: (frame: StateChanges) => controller.enqueue(frame),
    fail: () => controller.error(new Error('The update stream failed')),
  }
}

/** Stub fetch so the test answers each request in order. As in a browser, aborting a request rejects it. */
function stubFetch() {
  const answers: ((response: Response) => void)[] = []

  const fetch = vi.fn((_url: string, init: RequestInit) => {
    const answer = deferred<Response>()
    init.signal?.addEventListener('abort', () => answer.reject(init.signal?.reason), { once: true })
    answers.push(answer.resolve)

    return answer.promise
  })
  vi.stubGlobal('fetch', fetch)

  return { fetch, answer: (request: number, response: Response) => answers[request]!(response) }
}

/**
 * A controller showing one page. A test starts a navigation or refresh with `startLoading`, then ends it with
 * `cancelLoading`, which keeps the page, or `commitLoading`, which replaces it.
 */
function controllerOnPage() {
  const listeners = new Set<() => void>()
  let visit = {}
  let state: NavigationState = idleNavigation

  function publish(next: NavigationState) {
    state = next
    for (const notify of listeners) notify()
  }

  const navigation = {
    revalidate: vi.fn(async () => {}),
    revalidateAfterAction: vi.fn(async () => {}),
    navigate: vi.fn(),
    follow: vi.fn(),
    submit: vi.fn(),
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => state,
    currentVisit: () => visit,
  } satisfies NavigationController

  return {
    navigation,
    startLoading(action: NavigationAction | 'revalidate') {
      publish({ state: 'loading', destination: '/projects/beta', action })
    },
    cancelLoading() {
      publish(idleNavigation)
    },
    commitLoading() {
      visit = {}
      publish(idleNavigation)
    },
  }
}

/**
 * The browser side of one delivery: its store, the requests it starts, the signal that ends it, and the navigation
 * controller that a redirect moves.
 */
function delivery() {
  const store = createStore(route)
  const page = new AbortController()
  const { navigation, ...loading } = controllerOnPage()
  const components = createComponentLoads(store, page.signal, navigation)

  return { store, page, navigation, ...loading, components }
}

/** An answer from middleware that sends the page to `/login`. */
function redirectToLogin() {
  return new Response(null, { status: 204, headers: { 'X-Waypoint-Redirect': '/login' } })
}

/** Resolve after the tasks already queued have run. */
function nextTask() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** Resolve with `'waiting'` if the promise is still pending after the next task, or `'settled'` otherwise. */
function settledYet(promise: Promise<unknown> | undefined) {
  return Promise.race([promise?.then(() => 'settled'), new Promise((resolve) => setTimeout(resolve, 0, 'waiting'))])
}

beforeEach(() => {
  vi.stubGlobal('location', { pathname: '/projects/alpha', search: '?tab=members' })
  vi.stubGlobal('reportError', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

test('asks the page for the component by name and props without caching or following redirects', async () => {
  const { fetch, answer } = stubFetch()
  const { page, components } = delivery()

  const entry = components.load(file, alpha)
  answer(0, componentResponse('Members of alpha'))

  expect(await entry.loaded).toMatchObject({ content: 'Members of alpha' })
  expect(fetch).toHaveBeenCalledExactlyOnceWith('/projects/alpha?tab=members', {
    headers: {
      Accept: 'text/x-component',
      'X-Waypoint-Component': 'components%2FProjectMembers.tsx',
      'X-Waypoint-Component-Props': '%7B%22project%22%3A%22alpha%22%7D',
    },
    signal: expect.any(AbortSignal),
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'manual',
  })

  // The request ends with its delivery.
  page.abort()
  expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true)
})

test('equivalent props share one request, while different props each ask for their own', () => {
  const { fetch } = stubFetch()
  const { components } = delivery()

  const first = components.load(file, serializeComponentInputs({ project: 'alpha', limit: 5 }))
  const again = components.load(file, serializeComponentInputs({ limit: 5, project: 'alpha' }))
  const other = components.load(file, serializeComponentInputs({ project: 'beta', limit: 5 }))

  expect(again).toBe(first)
  expect(other).not.toBe(first)
  expect(fetch).toHaveBeenCalledTimes(2)
})

test('each delivery asks the page it belongs to, with request ids that never repeat', () => {
  const { fetch } = stubFetch()
  const { components: earlier } = delivery()

  // During Back or Forward, the address can change before the next page replaces this one.
  vi.stubGlobal('location', { pathname: '/projects/beta', search: '' })
  const { components: later } = delivery()

  const first = earlier.load(file, alpha)
  const second = later.load(file, alpha)

  expect(fetch.mock.calls.map(([page]) => page)).toEqual(['/projects/alpha?tab=members', '/projects/beta'])
  expect(second.id).not.toBe(first.id)
})

test('a view waits until the store has applied the update frames sent ahead of it', async () => {
  const { answer } = stubFetch()
  const { store, components } = delivery()
  const updates = controlledUpdates()

  const entry = components.load(file, alpha)
  answer(0, componentResponse('Members of alpha', updates.stream))
  const { updates: fence } = await entry.loaded

  const firstFrame = fence.reached(1)
  expect(firstFrame).toBeInstanceOf(Promise)

  updates.send(membersFrame({ alpha: ['Ada', 'Grace'] }))
  await firstFrame

  expect(selectAlphaMembers(store.getState())).toMatchObject({ status: 'fulfilled', data: ['Ada', 'Grace'] })
  expect(fence.reached(1)).toBeUndefined()
})

test('a view waiting for update frames fails with its response, and the failure is reported', async () => {
  const { answer } = stubFetch()
  const { components } = delivery()
  const updates = controlledUpdates()

  const entry = components.load(file, alpha)
  answer(0, componentResponse('Members of alpha', updates.stream))
  const { updates: fence } = await entry.loaded

  const firstFrame = fence.reached(1)
  updates.fail()

  await expect(firstFrame).rejects.toThrow('The update stream failed')
  expect(reportError).toHaveBeenCalledExactlyOnceWith(new Error('The update stream failed'))
})

test('a redirect from middleware takes the page to its address, and the component never shows', async () => {
  const { answer } = stubFetch()
  const { navigation, components } = delivery()

  const entry = components.load(file, alpha)
  answer(0, redirectToLogin())

  expect(await settledYet(entry.loaded)).toBe('waiting')
  expect(navigation.navigate).toHaveBeenCalledExactlyOnceWith('/login', false)
})

test.each(['push', 'traverse'] as const)(
  'a redirect leaves a %s that is loading to decide where the user goes',
  async (action) => {
    const { answer } = stubFetch()
    const { navigation, startLoading, components } = delivery()

    startLoading(action)
    const entry = components.load(file, alpha)
    answer(0, redirectToLogin())

    expect(await settledYet(entry.loaded)).toBe('waiting')
    expect(navigation.navigate).not.toHaveBeenCalled()
  },
)

test('a redirect that waited for a navigation moves the page once the navigation ends without leaving it', async () => {
  const { answer } = stubFetch()
  const { navigation, startLoading, cancelLoading, components } = delivery()

  startLoading('push')
  const entry = components.load(file, alpha)
  answer(0, redirectToLogin())
  await settledYet(entry.loaded)
  cancelLoading()
  // The redirect waits one more task after the navigation ends.
  await nextTask()

  expect(await settledYet(entry.loaded)).toBe('waiting')
  expect(navigation.navigate).toHaveBeenCalledExactlyOnceWith('/login', false)
})

test('a redirect that waited for a navigation moves no page once that navigation replaces it', async () => {
  const { answer } = stubFetch()
  const { navigation, startLoading, commitLoading, components } = delivery()

  startLoading('traverse')
  const entry = components.load(file, alpha)
  answer(0, redirectToLogin())
  await settledYet(entry.loaded)
  commitLoading()
  await nextTask()

  expect(await settledYet(entry.loaded)).toBe('waiting')
  expect(navigation.navigate).not.toHaveBeenCalled()
})

test('a redirect that waited for a navigation moves no page once its delivery ends', async () => {
  const { answer } = stubFetch()
  const { page, navigation, startLoading, cancelLoading, components } = delivery()

  startLoading('push')
  const entry = components.load(file, alpha)
  answer(0, redirectToLogin())
  await settledYet(entry.loaded)
  page.abort()
  cancelLoading()
  // The redirect waits one more task after the navigation ends.
  await nextTask()

  expect(await settledYet(entry.loaded)).toBe('waiting')
  expect(navigation.navigate).not.toHaveBeenCalled()
})

test('a redirect while the page refreshes still moves the page, since a refresh keeps it', async () => {
  const { answer } = stubFetch()
  const { navigation, startLoading, components } = delivery()

  startLoading('revalidate')
  const entry = components.load(file, alpha)
  answer(0, redirectToLogin())

  expect(await settledYet(entry.loaded)).toBe('waiting')
  expect(navigation.navigate).toHaveBeenCalledExactlyOnceWith('/login', false)
})

test('a redirect that arrives as its delivery ends moves no page', async () => {
  const { answer } = stubFetch()
  const { page, navigation, components } = delivery()

  const entry = components.load(file, alpha)
  answer(0, redirectToLogin())
  // The fetch has already resolved, so ending the delivery can't reject it. The request reads the redirect anyway.
  page.abort()

  expect(await settledYet(entry.loaded)).toBe('waiting')
  expect(navigation.navigate).not.toHaveBeenCalled()
})

test.each([
  ['an error status', new Response('Server error', { status: 500 })],
  [
    'a non-200 Flight response',
    new Response('Missing', { status: 404, headers: { 'Content-Type': 'text/x-component' } }),
  ],
  ['a Flight response without a body', new Response(null, { headers: { 'Content-Type': 'text/x-component' } })],
  ['a non-web redirect', new Response(null, { status: 204, headers: { 'X-Waypoint-Redirect': 'javascript:void(0)' } })],
  ['a response that is not Flight', new Response('<!DOCTYPE html>', { headers: { 'Content-Type': 'text/html' } })],
])('a request fails on %s', async (_, response) => {
  const { answer } = stubFetch()
  const { navigation, components } = delivery()

  const entry = components.load(file, alpha)
  answer(0, response)

  await expect(entry.loaded).rejects.toThrow(`Managed component "${file}" failed to load (${response.status}).`)
  expect(navigation.navigate).not.toHaveBeenCalled()
})

test('props too large for a request header fail without asking the server', async () => {
  const { fetch } = stubFetch()
  const { components } = delivery()

  const entry = components.load(file, serializeComponentInputs({ notes: 'n'.repeat(4096) }))

  await expect(entry.loaded).rejects.toThrow(`The props for "${file}" are too large to send.`)
  expect(fetch).not.toHaveBeenCalled()
})

test('a request the delivery abandons never settles, and a later load asks for nothing', async () => {
  const { fetch } = stubFetch()
  const { page, components } = delivery()

  const abandoned = components.load(file, alpha)
  page.abort()
  const later = components.load(file, beta)

  expect(await settledYet(abandoned.loaded)).toBe('waiting')
  expect(await settledYet(later.loaded)).toBe('waiting')
  expect(fetch).toHaveBeenCalledOnce()
})

test('update frames that arrive after the delivery ends never reach the store', async () => {
  const { answer } = stubFetch()
  const { store, page, components } = delivery()
  const updates = controlledUpdates()

  const entry = components.load(file, alpha)
  answer(0, componentResponse('Members of alpha', updates.stream))
  const { updates: fence } = await entry.loaded

  updates.send(membersFrame({ alpha: ['Ada'] }))
  await fence.reached(1)

  // The next frame is already on its way when a navigation replaces the delivery.
  updates.send(membersFrame({ alpha: ['Ada', 'Grace'] }))
  page.abort()
  await settledYet(undefined)

  expect(selectAlphaMembers(store.getState())).toMatchObject({ data: ['Ada'] })
  expect(fence.reached(2)).toBeUndefined()
  expect(reportError).not.toHaveBeenCalled()
})

test.each([
  ['the later response arrives first', [1, 0]],
  ['the responses arrive in the order they were sent', [0, 1]],
])('a later component request keeps the members it delivered when %s', async (_, arrivalOrder) => {
  const { answer } = stubFetch()
  const { store, components } = delivery()

  // Both inputs load the alpha project's members. The browser sends the earlier request first.
  const requests = [
    { entry: components.load(file, alpha), updates: controlledUpdates(), members: ['Ada'] },
    { entry: components.load(file, alphaFirstFive), updates: controlledUpdates(), members: ['Ada', 'Grace'] },
  ]

  const fences = []
  for (const index of arrivalOrder) {
    const { entry, updates, members } = requests[index]!
    answer(index, componentResponse('Members of alpha', updates.stream))
    const { updates: fence } = await entry.loaded
    fences.push(fence)

    updates.send(membersFrame({ alpha: members }))
    await fence.reached(1)
  }

  expect(selectAlphaMembers(store.getState())).toMatchObject({ status: 'fulfilled', data: ['Ada', 'Grace'] })
  // The earlier response's view still renders, and reads the members the later one delivered.
  for (const fence of fences) expect(fence.reached(1)).toBeUndefined()
  expect(reportError).not.toHaveBeenCalled()
})

test('an earlier component request still delivers the entries a later one did not', async () => {
  const { answer } = stubFetch()
  const { store, components } = delivery()
  const earlierUpdates = controlledUpdates()
  const laterUpdates = controlledUpdates()

  const earlier = components.load(file, alpha)
  const later = components.load(file, alphaFirstFive)

  answer(1, componentResponse('First five members of alpha', laterUpdates.stream))
  const { updates: laterFence } = await later.loaded
  laterUpdates.send(membersFrame({ alpha: ['Ada', 'Grace'] }))
  await laterFence.reached(1)

  answer(0, componentResponse('Members of alpha', earlierUpdates.stream))
  const { updates: earlierFence } = await earlier.loaded
  earlierUpdates.send(membersFrame({ alpha: ['Ada'], beta: ['Linus'] }))
  await earlierFence.reached(1)

  expect(selectAlphaMembers(store.getState())).toMatchObject({ data: ['Ada', 'Grace'] })
  expect(selectBetaMembers(store.getState())).toMatchObject({ status: 'fulfilled', data: ['Linus'] })
})

test('a retry ends the request it replaces, so its later frames never reach the store', async () => {
  const { fetch, answer } = stubFetch()
  const { store, page, components } = delivery()
  const updates = controlledUpdates()

  const replaced = components.load(file, alpha)
  answer(0, componentResponse('Members of alpha', updates.stream))
  const { updates: fence } = await replaced.loaded

  updates.send(membersFrame({ alpha: ['Ada'] }))
  await fence.reached(1)

  // The next frame is already on its way when an occurrence retries.
  updates.send(membersFrame({ alpha: ['Ada', 'Grace'] }))
  components.retry(file, alpha, replaced)
  components.load(file, alpha)
  await settledYet(undefined)

  expect(selectAlphaMembers(store.getState())).toMatchObject({ data: ['Ada'] })
  expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true)
  expect(fetch.mock.calls[1]![1].signal?.aborted).toBe(false)
  expect(page.signal.aborted).toBe(false)
  expect(reportError).not.toHaveBeenCalled()
})

test('a retry after the content fails to decode ends the update stream that is still open', async () => {
  const { fetch, answer } = stubFetch()
  const { store, components } = delivery()
  const updates = controlledUpdates()

  const failed = components.load(file, alpha)
  const unexpected = { content: flightStream({}), updates: updates.stream }
  answer(0, new Response(flightStream(unexpected), { headers: { 'Content-Type': 'text/x-component' } }))
  await expect(failed.loaded).rejects.toThrow('Unexpected Waypoint component.')

  // A frame is already on its way when the ErrorBoundary retries.
  updates.send(membersFrame({ alpha: ['Ada'] }))
  components.retry(file, alpha, failed)
  components.load(file, alpha)
  await settledYet(undefined)

  expect(selectAlphaMembers(store.getState())).toMatchObject({ status: 'uninitialized' })
  expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true)
  expect(reportError).not.toHaveBeenCalled()
})

test('a retry replaces the failed request and tells every occurrence to read it', async () => {
  const { fetch, answer } = stubFetch()
  const { components } = delivery()
  const notified = vi.fn()
  components.subscribe(notified)

  const failed = components.load(file, alpha)
  const other = components.load(file, beta)
  answer(0, new Response('Server error', { status: 500 }))
  await expect(failed.loaded).rejects.toThrow()

  components.retry(file, alpha, failed)

  expect(notified).toHaveBeenCalledOnce()
  expect(components.getVersion()).toBe(1)

  const retried = components.load(file, alpha)
  expect(retried).not.toBe(failed)
  expect(retried.id).not.toBe(failed.id)
  expect(components.load(file, beta)).toBe(other)
  expect(fetch).toHaveBeenCalledTimes(3)

  answer(2, componentResponse('Members of alpha'))
  expect(await retried.loaded).toMatchObject({ content: 'Members of alpha' })
})

test('a retry from an occurrence that still shows an earlier failure keeps the newer request', async () => {
  const { fetch, answer } = stubFetch()
  const { components } = delivery()

  const failed = components.load(file, alpha)
  answer(0, new Response('Server error', { status: 500 }))
  await expect(failed.loaded).rejects.toThrow()

  components.retry(file, alpha, failed)
  const retried = components.load(file, alpha)

  components.retry(file, alpha, failed)

  expect(components.load(file, alpha)).toBe(retried)
  expect(components.getVersion()).toBe(2)
  expect(fetch).toHaveBeenCalledTimes(2)
})

test('a listener that unsubscribes hears about no later retry', async () => {
  stubFetch()
  const { components } = delivery()
  const notified = vi.fn()
  const unsubscribe = components.subscribe(notified)

  const failed = components.load(file, alpha)
  unsubscribe()
  components.retry(file, alpha, failed)

  expect(notified).not.toHaveBeenCalled()
})

/** The components a refresh header names, decoded. */
function namedIn(header: string | undefined) {
  return header === undefined ? [] : JSON.parse(decodeURIComponent(header))
}

test('a refresh names each shown component once until its last occurrence hides', () => {
  const shown = createShownComponents()
  expect(shown.refreshHeader()).toBeUndefined()

  const hideFirst = shown.show(file, alpha)
  const hideSecond = shown.show(file, alpha)
  const hideBeta = shown.show(file, beta)
  expect(namedIn(shown.refreshHeader())).toEqual([
    [file, alpha],
    [file, beta],
  ])

  hideFirst()
  expect(namedIn(shown.refreshHeader())).toEqual([
    [file, alpha],
    [file, beta],
  ])

  hideSecond()
  expect(namedIn(shown.refreshHeader())).toEqual([[file, beta]])

  hideBeta()
  expect(shown.refreshHeader()).toBeUndefined()
})

test('a refresh names as many shown components as fit in its header', () => {
  const shown = createShownComponents()
  const notes = (project: number) => serializeComponentInputs({ project, notes: 'n'.repeat(1000) })
  for (let project = 0; project < 10; project++) shown.show(file, notes(project))

  const header = shown.refreshHeader()

  expect(header?.length).toBeLessThanOrEqual(4096)
  expect(namedIn(header)).toEqual([
    [file, notes(0)],
    [file, notes(1)],
    [file, notes(2)],
  ])
})

test('a refresh skips a component too large to name and still names the ones after it', () => {
  const shown = createShownComponents()
  const large = serializeComponentInputs({ notes: 'n'.repeat(4096) })

  shown.show(file, alpha)
  shown.show(file, large)
  shown.show(file, beta)

  expect(namedIn(shown.refreshHeader())).toEqual([
    [file, alpha],
    [file, beta],
  ])
})
