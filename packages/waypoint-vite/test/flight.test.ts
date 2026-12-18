import type { QueryChanges } from '@reduxjs/waypoint/internal/hydration'
import type * as FlightServer from '@vitejs/plugin-rsc/rsc/server'
import type { ViteDevServer } from 'vite'

import type {
  ComponentFrame,
  DocumentSnapshot,
  FlightRecord,
  StateChanges,
  StoreFactory,
} from '../src/runtime/shared/flight-model'
import type * as SsrCodec from '../src/runtime/ssr/flight-decoder'

import { createApi, fakeBaseQuery } from '@reduxjs/toolkit/query'
import { defineStore } from '@reduxjs/waypoint'
import { deliverChanges, startDelivery, withoutQuerySlices } from '@reduxjs/waypoint/internal/hydration'
import { fileURLToPath } from 'node:url'
import { createLogger, createServer, isRunnableDevEnvironment } from 'vite'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'

import { expectMatchingConsoleError } from '../../../test/expected-console-error'
import { createPromiseReader, observeRecord } from '../../waypoint/src/modules/promise-reader'
import { ModuleSelection } from '../../waypoint/src/server/selection-readiness'
import { createDefaultStore } from '../../waypoint/src/store'
import { visits } from '../../waypoint/test/fixtures/visits'
import { deferred } from '../../waypoint/test/helpers/async'
import { waypoint } from '../src'
import { entries } from '../src/application-entries'
import { runtimeModulePath } from '../src/module-ids'
import { inlineFlightInput, receiveDocument } from '../src/runtime/shared/document-context'
import {
  createFlightRecordDecoder,
  createFlightRecordEncoder,
  decodeRouteInputs,
  encodeRouteInputs,
} from '../src/runtime/shared/flight-model'
import { readStateUpdates } from '../src/runtime/shared/state-updates'
import { sourceAliases } from './source-aliases'

let server: ViteDevServer
let handle: (request: Request) => Promise<Response>
let encode: typeof FlightServer.renderToReadableStream
let decode: typeof SsrCodec.decodeFlight
let decodeDelivery: typeof SsrCodec.decodeDelivery

beforeAll(async () => {
  const logger = createLogger()
  const { info } = logger

  // Prebundling progress depends on the cache state and how quickly dependencies build.
  logger.info = (message, options) => {
    if (
      message === '[optimizer] bundling dependencies...' ||
      message === 'Re-optimizing dependencies because vite config has changed' ||
      message === 'Re-optimizing dependencies because lockfile has changed'
    )
      return

    info(message, options)
  }

  server = await createServer({
    root: fileURLToPath(new URL('./fixtures/flight/', import.meta.url)),
    configFile: false,
    cacheDir: '.artifacts/flight-cache',
    customLogger: logger,
    resolve: { alias: sourceAliases },
    plugins: [waypoint()],
    server: { middlewareMode: true, hmr: false, watch: null, ws: false },
  })

  const { rsc: producer, ssr: consumer } = server.environments
  if (!producer || !consumer || !isRunnableDevEnvironment(producer) || !isRunnableDevEnvironment(consumer)) {
    throw new Error('Expected the RSC and SSR module runners')
  }

  handle = (await producer.runner.import<{ default: typeof handle }>(entries.rsc)).default
  encode = (await producer.runner.import<typeof FlightServer>('@vitejs/plugin-rsc/rsc/server')).renderToReadableStream

  const codec = await consumer.runner.import<typeof SsrCodec>(runtimeModulePath('ssr/flight-decoder.ts'))
  decode = codec.decodeFlight
  decodeDelivery = codec.decodeDelivery
})

afterAll(async () => {
  await server?.close()
})

test('a server route can use a class and a function while its managed component receives a Map of Dates', async () => {
  const response = await handle(new Request('http://localhost/'))
  const html = await response.text()

  expect(html).toContain('<h1>WAYPOINT</h1>')
  expect(html).toContain('<p>2027-01-01T00:00:00.000Z</p>')
})

function isFlightFunctionError(error: unknown) {
  return error instanceof Error && error.message.includes('Functions cannot be passed directly to Client Components')
}

test('a component request logs the filename alongside the original Flight error in development', async () => {
  const file = 'components/Schedule.tsx'
  const label = `Rendering "${file}" failed.`
  expectMatchingConsoleError((...args) => args.length === 2 && args[0] === label && isFlightFunctionError(args[1]))

  const response = await handle(
    new Request('http://localhost/?invalid=1', {
      headers: {
        Accept: 'text/x-component',
        'Sec-Fetch-Site': 'same-origin',
        'X-Waypoint-Component': encodeURIComponent(file),
        'X-Waypoint-Component-Props': encodeURIComponent('{}'),
      },
    }),
  )
  const flight = await response.text()

  expect(flight).toContain('waypoint-document')
  expect(flight).not.toContain(JSON.stringify(label))
})

test.each(['text/html', 'text/x-component'])(
  'a shared %s render reports the Flight error once without guessing the file',
  async (accept) => {
    expectMatchingConsoleError((...args) => args.length === 1 && isFlightFunctionError(args[0]))

    const response = await handle(new Request('http://localhost/?invalid=1', { headers: { Accept: accept } }))
    const body = await response.text()

    if (accept === 'text/html') {
      expect(response.status).toBe(500)
      expect(body).not.toContain('Functions cannot be passed')
    } else {
      expect(body).toContain('waypoint-document')
    }
  },
)

test('decodes the envelope while both delivery streams are still open', async () => {
  const content = new TransformStream<Uint8Array, Uint8Array>()
  const updates = new TransformStream<StateChanges, StateChanges>()
  const flight = encode({ content: content.readable, updates: updates.readable })

  const delivery = await decodeDelivery(flight)
  const reader = delivery.updates.getReader()
  const writer = updates.writable.getWriter()
  const frame = { slices: { visits: 1 } }

  const [first] = await Promise.all([reader.read(), writer.write(frame)])
  expect(first).toEqual({ done: false, value: frame })
  expect(delivery.content.locked).toBe(false)

  await writer.close()
  await content.writable.close()
})

test.each([
  ['a missing envelope', null],
  ['a missing content stream', { updates: ReadableStream.from([]) }],
  ['an invalid update stream', { content: ReadableStream.from([]), updates: { getReader: true } }],
])('rejects %s before starting either reader', async (_description, model) => {
  await expect(decodeDelivery(encode(model))).rejects.toThrow('Unexpected Waypoint streams.')
})

test('shared Flight records retain identity within each decoded document', async () => {
  const raw = { ['__proto__']: 'captured', missing: undefined }
  Object.setPrototypeOf(raw, null)
  const pack = createFlightRecordEncoder()

  const first = pack(raw, () => Object.entries(raw))
  const second = pack(raw, () => {
    throw new Error('Shared loader fields were read twice')
  })

  const [a, b] = await decode<[FlightRecord, FlightRecord]>(encode([first, second]))
  const restore = createFlightRecordDecoder()
  const fields = restore(a)

  expect(restore(b)).toBe(fields)
  expect(Object.getPrototypeOf(fields)).toBeNull()
  expect(Object.entries(fields)).toEqual(Object.entries(raw))
  expect(createFlightRecordDecoder()(a)).not.toBe(fields)
})

test('selection can complete while a shared Flight field is still pending', async () => {
  const title = deferred<string>()
  const details = deferred<string>()
  const updated = new Date('2026-01-01T00:00:00Z')
  const project = { updated, bytes: Uint8Array.from(Buffer.from([1, 2, 3])) }
  const raw = {
    title: title.promise,
    details: details.promise,
    nested: { details: details.promise },
    project,
    byId: new Map([['42', project]]),
    tags: new Set(['project']),
  }

  const received = await decode<typeof raw>(encode(raw))

  expect(received.details).toBe(received.nested.details)
  expect(received.byId.get('42')).toBe(received.project)
  expect(received.project).toEqual(project)
  expect(received.tags).toEqual(raw.tags)

  const store = createDefaultStore({ pathname: '/projects/42', pattern: '/projects/:id' })
  const reader = createPromiseReader()
  const record = observeRecord(received, reader)
  if (!record) throw new Error('Expected a decoded loader record')

  const selection = new ModuleSelection(
    record,
    (_state, { read, loaderData }) => ({ title: read(loaderData.title) }),
    {
      file: 'project',
      reader,
      store,
      inputs: { params: { id: '42' }, search: {} },
      signal: new AbortController().signal,
    },
    () => {},
  )
  const pending = selection.current()
  if (pending.status !== 'pending') throw new Error('Expected the selection to suspend')

  title.resolve('Projects')

  const { data, loaderData } = await pending.work

  expect(data).toEqual({ title: 'Projects' })
  expect(loaderData).toBe(received)

  details.resolve('Project details')
  expect(await received.nested.details).toBe('Project details')
})

test('selection reads a Flight field that has arrived without waiting for another task', async () => {
  const raw = { title: Promise.resolve('Projects'), details: Promise.reject(new Error('Details unavailable')) }
  const stream = encode(raw, { onError: () => 'project-unavailable' })

  // Decode the whole response first, so both fields have arrived before anything reads them.
  const [decoding, complete] = stream.tee()
  const received = await decode<typeof raw>(decoding)
  await new Response(complete).arrayBuffer()

  const store = createDefaultStore({ pathname: '/projects/42', pattern: '/projects/:id' })
  const reader = createPromiseReader()
  const record = observeRecord(received, reader)
  if (!record) throw new Error('Expected a decoded loader record')

  const selection = new ModuleSelection(
    record,
    (_state, { read, loaderData }) => ({ title: read(loaderData.title) }),
    {
      file: 'project',
      reader,
      store,
      inputs: { params: { id: '42' }, search: {} },
      signal: new AbortController().signal,
    },
    () => {},
  )

  expect(selection.current()).toMatchObject({ status: 'ready', fields: { data: { title: 'Projects' } } })
  expect(() => reader.read(received.details)).toThrow(expect.objectContaining({ digest: 'project-unavailable' }))
})

test('Flight preserves the digest for a rejected loader field', async () => {
  const field = deferred<string>()
  const received = await decode<{ field: Promise<string> }>(
    encode({ field: field.promise }, { onError: () => 'project-unavailable' }),
  )
  const rejected = expect(Promise.resolve(received.field)).rejects.toMatchObject({ digest: 'project-unavailable' })

  field.reject(new Error('private database error'))
  await rejected
})

test('aborting the Flight stream rejects its outstanding loader fields', async () => {
  const controller = new AbortController()
  const field = deferred<void>()
  const raw = { field: field.promise }
  const received = await decode<typeof raw>(
    encode(raw, { signal: controller.signal, onError: () => 'request-aborted' }),
  )
  const rejected = expect(Promise.resolve(received.field)).rejects.toMatchObject({ digest: 'request-aborted' })

  controller.abort(new Error('Disconnected'))
  await rejected
  field.resolve()
})

test('an aborted delivery stops a blocked state read before another frame arrives', async () => {
  const store = createDefaultStore({ pathname: '/', pattern: '/' }, { waypoint: { pathname: '/', pattern: '/' } })
  const delivery = startDelivery(store.getState().waypoint, { slices: {} })
  store.dispatch(delivery)

  const requested = deferred<void>()
  const resume = deferred<void>()
  const abort = new AbortController()
  let canceled = false
  const updates = new ReadableStream<StateChanges>({
    pull() {
      requested.resolve()
      return resume.promise
    },
    cancel() {
      canceled = true
    },
  })

  const receiving = readStateUpdates(updates, abort.signal).attach(
    store,
    delivery.meta,
    (update) => deliverChanges(store, update),
    (error) => {
      throw error
    },
  )
  try {
    await requested.promise
    abort.abort()
    await receiving

    expect(canceled).toBe(true)
    expect(updates.locked).toBe(false)
    expect(store.getState().waypoint).toEqual({ pathname: '/', pattern: '/', localEdits: [] })
  } finally {
    resume.resolve()
  }
}, 2000)

test('retiring inline Flight detaches the decoder and drains later document script chunks', async () => {
  const html = new TransformStream<Uint8Array, Uint8Array>()
  const writer = html.writable.getWriter()
  const delivery = new AbortController()
  const decoder = inlineFlightInput(html.readable, delivery.signal).getReader()
  const first = Uint8Array.of(1)
  const [chunk] = await Promise.all([decoder.read(), writer.write(first)])

  expect(chunk.value).toBe(first)
  const retired = expect(decoder.read()).rejects.toBeInstanceOf(Error)
  delivery.abort()
  await retired
  decoder.releaseLock()

  await writer.write(Uint8Array.of(2))
  await writer.close()
})

test('retiring a delivery before its snapshot arrives cancels both streams without creating a document store', async () => {
  const snapshot = deferred<DocumentSnapshot>()
  const lifetime = new AbortController()
  const createStore = vi.fn(createDefaultStore)
  const cancelUpdates = vi.fn()
  const cancelComponents = vi.fn()

  const model = {
    root: null,
    snapshot: snapshot.promise,
    updates: new ReadableStream<StateChanges>({ cancel: cancelUpdates }),
    components: new ReadableStream<ComponentFrame>({ cancel: cancelComponents }),
  }
  const { store } = receiveDocument(model, {
    mode: 'browser',
    createStore,
    onError: vi.fn(),
    signal: lifetime.signal,
  })

  lifetime.abort()
  expect(cancelUpdates).toHaveBeenCalledExactlyOnceWith(lifetime.signal.reason)
  expect(cancelComponents).toHaveBeenCalledExactlyOnceWith(lifetime.signal.reason)

  snapshot.resolve({ state: { waypoint: { pathname: '/', pattern: '/' } } })
  await expect(store).rejects.toBe(lifetime.signal.reason)
  expect(createStore).not.toHaveBeenCalled()
})

test('SSR and hydration begin with identical Redux state while document updates are pending', async () => {
  const snapshot = Promise.resolve({ state: { waypoint: { pathname: '/', pattern: '/' } } })
  const lifetime = new AbortController()
  function restore(mode: 'document' | 'browser') {
    const model = { root: null, snapshot, updates: new ReadableStream<StateChanges>() }
    return receiveDocument(model, {
      mode,
      createStore: createDefaultStore,
      onError: console.error,
      signal: lifetime.signal,
    }).store
  }

  try {
    const [ssr, browser] = await Promise.all([restore('document'), restore('browser')])
    expect(browser.getState()).toEqual(ssr.getState())
  } finally {
    lifetime.abort()
  }
})

test('SSR and hydration begin with identical application slices, and only the browser applies query entries', async () => {
  const projectsApi = createApi({
    reducerPath: 'projectsApi',
    baseQuery: fakeBaseQuery(),
    endpoints: (build) => ({
      getOpenTasks: build.query<number, string>({ queryFn: () => ({ data: 3 }) }),
    }),
  })
  const createStore = defineStore({
    reducer: { visits: visits.reducer, [projectsApi.reducerPath]: projectsApi.reducer },
    middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(projectsApi.middleware),
    apis: [projectsApi],
  })

  const route = { pathname: '/', pattern: '/', serverSlices: ['visits'] }
  const queries: QueryChanges = {
    projectsApi: {
      'getOpenTasks("alpha")': { status: 'fulfilled', endpointName: 'getOpenTasks', originalArgs: 'alpha', data: 3 },
    },
  }
  const snapshot = Promise.resolve({ state: { waypoint: route, visits: 2 }, queries })
  const lifetime = new AbortController()

  const initial = createStore(route).getState()

  // Return the factory's own store, which RTK Query selectors accept. The factory's snapshot type lists every slice,
  // so fill the API slice a document snapshot omits with its initial state.
  async function restore(mode: 'document' | 'browser') {
    const restored = deferred<ReturnType<typeof createStore>>()
    const createDocumentStore: StoreFactory = (location, state, context) => {
      const store = createStore(location, { ...initial, ...state }, context)
      restored.resolve(store)
      return store
    }

    const model = { root: null, snapshot, updates: new ReadableStream<StateChanges>() }
    await receiveDocument(model, {
      mode,
      createStore: createDocumentStore,
      onError: console.error,
      signal: lifetime.signal,
    }).store
    return restored.promise
  }

  try {
    const [ssr, browser] = await Promise.all([restore('document'), restore('browser')])
    const selectAlphaTasks = projectsApi.endpoints.getOpenTasks.select('alpha')

    expect(ssr.dispatch((_dispatch, _getState, extra) => extra)).toBeUndefined()
    expect(browser.dispatch((_dispatch, _getState, extra) => extra)).toBeUndefined()

    expect(withoutQuerySlices(browser.getState())).toEqual(withoutQuerySlices(ssr.getState()))
    expect(selectAlphaTasks(browser.getState())).toMatchObject({ status: 'fulfilled', data: 3 })

    // SSR renders each view from its own snapshot, so its store starts no RTK Query cache work.
    expect(selectAlphaTasks(ssr.getState()).status).toBe('uninitialized')
  } finally {
    lifetime.abort()
  }
})

test('Flight preserves raw URL strings and own fields on prototype-free dictionaries', async () => {
  const params = Object.assign(Object.create(null), { id: '0042' })
  const search = Object.assign(Object.create(null), { ['__proto__']: ['a', '', 'b'], empty: '' })
  const input = encodeRouteInputs({ params, search }, createFlightRecordEncoder())
  const result = await decode<typeof input>(encode(input))
  const received = decodeRouteInputs(result, createFlightRecordDecoder())

  expect(received).toEqual({ params, search })
  expect(Object.getPrototypeOf(received.params)).toBeNull()
  expect(Object.getPrototypeOf(received.search)).toBeNull()
  expect(received.search.__proto__).toEqual(['a', '', 'b'])
})
