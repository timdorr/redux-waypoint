import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createBuilder } from 'vite'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { defineRoutes, index, layout, route } from '../../waypoint/src/index'
import { deferred, readDocument } from '../../waypoint/test/helpers/async'
import { waypoint } from '../src'
import { expectServerError } from './expected-server-error'
import { sourceAliases } from './source-aliases'

type Handler = (request: Request) => Promise<Response>

let handle: Handler
let handleQueries: Handler
let handleComponents: Handler
const directories: string[] = []

/** Build the fixture application with these routes and store module, then return its request handler. */
async function buildFixture(
  routes: ReturnType<typeof defineRoutes>,
  store: string,
  root = './fixtures/',
): Promise<Handler> {
  const artifacts = fileURLToPath(new URL('../.artifacts/', import.meta.url))
  await mkdir(artifacts, { recursive: true })
  const directory = await mkdtemp(join(artifacts, 'presentation-'))
  directories.push(directory)

  const builder = await createBuilder({
    root: fileURLToPath(new URL(root, import.meta.url)),
    configFile: false,
    logLevel: 'silent',
    resolve: { alias: sourceAliases },
    plugins: [waypoint({ routes, store })],
    build: { outDir: directory },
  })

  await builder.buildApp()

  const entry = await import(pathToFileURL(join(directory, 'server.mjs')).href)
  return entry.default
}

beforeAll(async () => {
  const routes = defineRoutes([
    route(':mode', './delayed-layout.tsx', [index('./delayed-index.tsx')]),
    route('quiet/:id', './quiet-layout.tsx', [index('./hidden.server.tsx')]),
    layout('./navigation-menu.tsx', [
      route('nested/:id', './quiet-layout.tsx'),
      route('deferred', './deferred-revision.tsx'),
    ]),
    route('revision/:mode', './delayed-layout.tsx', [index('./revision.server.tsx')]),
  ])

  handle = await buildFixture(routes, './presentation-store.ts')
  handleQueries = await buildFixture(defineRoutes([route('summary/:id', './query-summary.tsx')]), './query-store.ts')
  handleComponents = await buildFixture(
    defineRoutes([route('projects/:id', './page.tsx')]),
    '../query-store.ts',
    './fixtures/component-requests/',
  )
}, 60_000)

afterAll(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 3 })))
})

/** Join the Flight chunks that a document embeds for hydration. */
function inlineFlight(html: string) {
  const chunks = html.matchAll(/\(self\.__FLIGHT_DATA\|\|=\[\]\)\.push\(("(?:[^"\\]|\\.)*")\)/g)

  return Array.from(chunks, ([, chunk = '']) => String(JSON.parse(chunk))).join('')
}

function updateFrames(flight: string) {
  const updates = /"updates":"\$(\w+)"/.exec(flight)?.[1]
  if (!updates) throw new Error('Expected an update stream')

  const rows = flight.match(new RegExp(`^${updates}:\\{.*$`, 'gm')) ?? []

  return rows.map((row) => JSON.parse(row.slice(updates.length + 1)))
}

/** Parse the Flight row that includes `marker`. A row can begin inside a binary chunk of the enclosing delivery. */
function flightRow(flight: string, marker: string) {
  const row = flight.split('\n').find((line) => line.includes(marker))
  const value = row && /^(?:\w+:o\w+,)?\w+:(.*)$/.exec(row)?.[1]
  if (!value) throw new Error(`Expected a Flight row with ${marker}`)

  return JSON.parse(value)
}

/** Marks the row that tells the browser what a navigation's shell needs. */
const shellMarker = '"modules":['

/** Read the client module ids in Flight data. Outside a production build, plugin-rsc tags each one. */
function clientModules(flight: string) {
  return Array.from(flight.matchAll(/"(\w+)\$\$cache=\w+"/g), ([, id]) => id)
}

/** Read how many update frames the browser applies before it renders the first view with `view` in its Flight props. */
function through(flight: string, view: string) {
  const start = flight.indexOf(view)
  if (start < 0) throw new Error(`Expected a view with ${view}`)

  return Number(/^.*?"through":(\d+)/.exec(flight.slice(start))?.[1])
}

/** The Flight props that precede `through` in each view of `/revision/:mode`. */
const revisionViews = {
  layout: '"file":"./delayed-layout.tsx"',
  routePending: '"slot":"pending","snapshot"',
  route: '"slot":"view","snapshot"',
  componentPending: '"caller":"{}","snapshot"',
  component: '"file":"components/RevisionNote.tsx"',
}

/**
 * Request `/revision/:mode` and let its loaders dispatch one at a time. The layout's deferred field dispatches once
 * `/release` answers. Then the server-only child's deferred field dispatches once `/revise` answers, and fails in the
 * `failed` mode. Its managed component dispatches as it loads. A navigation sends its shell before the layout's field
 * settles. Return the Flight data that the browser receives.
 */
async function revisionFlight(delivery: 'document' | 'navigation', mode: 'updated' | 'failed') {
  const release = deferred<void>()
  const revise = deferred<void>()
  const upstream = createServer(async (request, response) => {
    await (request.url === '/revise' ? revise : release).promise
    response.end('continue')
  })

  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')

  try {
    const address = upstream.address()
    if (typeof address !== 'object' || !address) throw new Error('Expected a TCP listener')

    const url = `http://127.0.0.1:${address.port}/revision/${mode}`

    if (delivery === 'document') {
      const read = readDocument(await handle(new Request(url)))
      let html = await read('Waiting for the child')

      // SSR renders the child's Pending view once the layout reveals it.
      release.resolve()
      html += await read('Waiting for the server revision')

      revise.resolve()
      return inlineFlight(html + (await read()))
    }

    const read = readDocument(await handle(new Request(url, { headers: { Accept: 'text/x-component' } })))
    let flight = await read(shellMarker)

    release.resolve()
    flight += await read('{"revision":1')

    revise.resolve()
    return flight + (await read())
  } finally {
    release.resolve()
    revise.resolve()
    const closed = once(upstream, 'close')
    upstream.close()
    upstream.closeAllConnections()
    await closed
  }
}

test('a ready Flight layout renders its children without showing its Pending view', async () => {
  const html = await (await handle(new Request('http://localhost/ready'))).text()
  const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')

  expect(markup).toContain('<p>Selected 0, hook 0</p>')
  expect(markup).not.toContain('Waiting for layout data')
})

test.each([
  ['updated', '<p>Selected 1, hook 1</p>'],
  ['failed', '<p>Child unavailable</p>'],
])('checks an initially ready child again when its streamed layout reveals it (%s)', async (mode, expected) => {
  if (mode === 'failed') expectServerError('private selection details', 'Module "./delayed-index.tsx" failed.')

  const release = deferred<void>()
  const upstream = createServer(async (_request, response) => {
    await release.promise
    response.end('continue')
  })

  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')

  try {
    const address = upstream.address()
    if (typeof address !== 'object' || !address) throw new Error('Expected a TCP listener')

    const read = readDocument(await handle(new Request(`http://127.0.0.1:${address.port}/${mode}`)))
    const shell = await read('<p>Waiting for the child</p>')
    expect(shell).toContain('<h1>Ready layout</h1>')

    release.resolve()
    const tail = await read()

    expect(tail).toContain(expected)
    expect(tail).not.toContain('private selection details')
  } finally {
    release.resolve()
    const closed = once(upstream, 'close')
    upstream.close()
    upstream.closeAllConnections()
    await closed
  }
})

test('a document view revealed after a loader dispatch waits for the update frame with that change', async () => {
  const release = deferred<void>()
  const upstream = createServer(async (_request, response) => {
    await release.promise
    response.end('continue')
  })

  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')

  try {
    const address = upstream.address()
    if (typeof address !== 'object' || !address) throw new Error('Expected a TCP listener')

    const read = readDocument(await handle(new Request(`http://127.0.0.1:${address.port}/updated`)))
    const shell = await read('<p>Waiting for the child</p>')

    release.resolve()
    const flight = inlineFlight(shell + (await read()))

    // The document snapshot covers the layout. The layout's deferred field dispatches before it reveals the child.
    expect(updateFrames(flight)).toEqual([{ slices: { revision: 1, title: 'loaded' } }])
    expect(through(flight, '"file":"./delayed-layout.tsx"')).toBe(0)
    expect(through(flight, '"file":"./delayed-index.tsx"')).toBe(1)
  } finally {
    release.resolve()
    const closed = once(upstream, 'close')
    upstream.close()
    upstream.closeAllConnections()
    await closed
  }
})

test('a navigation view presented after a deferred field dispatches waits for the update frame with that change', async () => {
  const release = deferred<void>()
  const upstream = createServer(async (_request, response) => {
    await release.promise
    response.end('continue')
  })

  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')

  try {
    const address = upstream.address()
    if (typeof address !== 'object' || !address) throw new Error('Expected a TCP listener')

    const url = `http://127.0.0.1:${address.port}/deferred`
    const read = readDocument(await handle(new Request(url, { headers: { Accept: 'text/x-component' } })))
    let flight = await read('"changes":')

    release.resolve()
    flight += await read()

    // The navigation commits before the route's deferred field dispatches.
    expect(flightRow(flight, '"changes":').changes).toEqual({ slices: {} })
    expect(updateFrames(flight)).toEqual([{ slices: { revision: 1, title: 'loaded' } }])
    expect(through(flight, '"file":"./deferred-revision.tsx"')).toBe(1)
  } finally {
    release.resolve()
    const closed = once(upstream, 'close')
    upstream.close()
    upstream.closeAllConnections()
    await closed
  }
})

test('a navigation sends what its route loaders dispatch before they return in its changes, not in update frames', async () => {
  const response = await handle(
    new Request('http://localhost/nested/seed', { headers: { Accept: 'text/x-component' } }),
  )
  const flight = await response.text()

  // The route's loader dispatches after an await, and the navigation commits once that loader returns.
  expect(flightRow(flight, '"changes":').changes).toEqual({ slices: { revision: 1, title: 'loaded' } })
  expect(updateFrames(flight)).toEqual([])
  expect(through(flight, '"file":"./quiet-layout.tsx"')).toBe(0)
})

test.each([
  ['document', 1],
  ['navigation', 0],
] as const)(
  'in a %s, views of a server-only route and its managed component wait for the dispatches made before they render',
  async (delivery, routePending) => {
    const flight = await revisionFlight(delivery, 'updated')
    const stamps = Object.fromEntries(
      Object.entries(revisionViews).map(([view, props]) => [view, through(flight, props)]),
    )

    expect(updateFrames(flight)).toEqual([
      { slices: { revision: 1, title: 'loaded' } },
      { slices: { revision: 2 } },
      { slices: { revision: 3 } },
    ])

    // A document renders the route's Pending view after the layout's dispatch reveals it, but a navigation sends it
    // with the layout. The route's view and its component's Pending view follow the dispatch of the route's deferred
    // field. The component's view follows its own loader's dispatch.
    expect(stamps).toEqual({ layout: 0, routePending, route: 2, componentPending: 2, component: 3 })
  },
)

test('a navigation shell names the update frames and client modules sent before it, not those of later content', async () => {
  const flight = await revisionFlight('navigation', 'updated')
  const shellAt = flight.indexOf(shellMarker)
  const sentBefore = clientModules(flight.slice(0, shellAt))
  const sentLater = clientModules(flight.slice(shellAt))

  // The layout's Suspense boundary shows its fallback until the route and its managed component arrive, so the
  // browser can show the shell while their frames and code are still on the way.
  expect(flightRow(flight, shellMarker)).toEqual({ through: 0, modules: sentBefore, componentFrames: [] })
  expect(sentLater).not.toEqual([])
  expect(sentLater.filter((id) => sentBefore.includes(id))).toEqual([])
})

test.each(['document', 'navigation'] as const)(
  'in a %s, a route ErrorBoundary waits for the dispatch its deferred field made before failing',
  async (delivery) => {
    expectServerError('private revision failure', 'Module "./revision.server.tsx" failed.')
    const flight = await revisionFlight(delivery, 'failed')

    expect(updateFrames(flight)).toEqual([{ slices: { revision: 1, title: 'loaded' } }, { slices: { revision: 2 } }])
    expect(through(flight, revisionViews.route)).toBe(2)
  },
)

test('an ignored rejected field and an unreachable pending RSC child let the document finish', async () => {
  expectServerError('private unused field')
  const html = await (await handle(new Request('http://localhost/quiet/rejected'))).text()

  expect(html).toContain('<p>Selected 1, hook 1, store 1</p>')
  expect(html).not.toContain('private unused field')
  expect(html).not.toContain('An unreachable Server Component')
})

test('Flight preserves top-level raw record keys and null-prototype dictionaries', async () => {
  const html = await (await handle(new Request('http://localhost/quiet/record'))).text()

  expect(html).toContain('<p>Null prototype true, own captured, empty true</p>')
})

test('HEAD and GET answer a loader failure that no ErrorBoundary can show with a safe 500', async () => {
  expectServerError('private root loader failure', 'Module "./quiet-layout.tsx" failed.', 2)
  const url = 'http://localhost/quiet/failure'
  const head = await handle(new Request(url, { method: 'HEAD' }))

  expect(head.status).toBe(500)
  expect(head.body).toBeNull()

  const response = await handle(new Request(url))
  expect(response.status).toBe(500)

  const html = await response.text()
  expect(html).toContain('<h1>Internal Server Error</h1>')
  expect(html).not.toContain('private root loader failure')
})

test('a navigation returns a complete Flight representation without an HTML renderer or a client acknowledgment', async () => {
  const response = await handle(new Request('http://localhost/ready', { headers: { Accept: 'text/x-component' } }))

  expect(response.status).toBe(200)
  expect(response.headers.get('Content-Type')).toBe('text/x-component')
  expect(response.headers.get('Vary')).toContain('Accept')

  const body = await response.text()
  expect(body.length).toBeGreaterThan(0)
  expect(body).not.toContain('<!DOCTYPE html>')

  const html = await handle(new Request('http://localhost/ready'))

  expect(html.headers.get('Vary')).toContain('Accept')
  expect(html.headers.get('Content-Type')).toContain('text/html')

  await html.text()
})

test('an unowned loader failure before the first presentation still chooses the HTTP status', async () => {
  expectServerError('private root loader failure', 'Module "./quiet-layout.tsx" failed.')

  const started = deferred<void>()
  const release = deferred<void>()
  const upstream = createServer(async (_request, response) => {
    started.resolve()
    await release.promise
    response.end()
  })

  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')

  try {
    const address = upstream.address()
    if (!address || typeof address === 'string') throw new Error('Expected a TCP listener')

    const pending = handle(new Request(`http://127.0.0.1:${address.port}/quiet/failure?wait`))
    await started.promise
    release.resolve()

    const response = await pending

    expect(response.status).toBe(500)
    expect(await response.text()).toContain('<h1>Internal Server Error</h1>')
  } finally {
    release.resolve()
    const closed = once(upstream, 'close')
    upstream.close()
    upstream.closeAllConnections()
    await closed
  }
})

test('an application without RTK Query sends only slices in its document snapshot and navigation changes', async () => {
  const document = inlineFlight(await (await handle(new Request('http://localhost/quiet/seed'))).text())
  expect(flightRow(document, '{"state":')).toEqual({
    state: { field: 'cached', omitChild: false, revision: 1, title: 'loaded', note: '', waypoint: expect.anything() },
  })

  const navigation = await handle(
    new Request('http://localhost/nested/seed', { headers: { Accept: 'text/x-component' } }),
  )
  expect(flightRow(await navigation.text(), '"changes":').changes).toEqual({ slices: { revision: 1, title: 'loaded' } })
})

const settledSummaries = ['getSummary("alpha")', 'getSummary("missing")']

test('a document snapshot sends settled RTK Query entries apart from the state that initializes the browser store', async () => {
  const flight = inlineFlight(await (await handleQueries(new Request('http://localhost/summary/alpha'))).text())
  const { state, queries } = flightRow(flight, '{"state":')

  expect(state).toEqual({
    visits: 1,
    waypoint: { pathname: '/summary/alpha', pattern: '/summary/:id', serverSlices: ['visits'] },
  })
  expect(Object.keys(queries.projectsApi)).toEqual(settledSummaries)
  expect(queries.projectsApi['getSummary("missing")']).toMatchObject({ status: 'rejected', originalArgs: 'missing' })

  // The view's own hydration snapshot is the request store's state, so RTK Query hooks render from its whole API slice.
  expect(flight).toContain('"status":"pending","endpointName":"getSummary"')
})

test('navigation changes send settled RTK Query entries, never the API slice', async () => {
  const response = await handleQueries(
    new Request('http://localhost/summary/alpha', { headers: { Accept: 'text/x-component' } }),
  )
  const { changes } = flightRow(await response.text(), '"changes":')

  expect(changes).toEqual({
    slices: { visits: 1 },
    queries: {
      projectsApi: {
        'getSummary("alpha")': {
          status: 'fulfilled',
          endpointName: 'getSummary',
          originalArgs: 'alpha',
          data: { id: 'alpha', openTasks: 3 },
          startedTimeStamp: expect.any(Number),
          fulfilledTimeStamp: expect.any(Number),
        },
        'getSummary("missing")': {
          status: 'rejected',
          endpointName: 'getSummary',
          originalArgs: 'missing',
          error: { status: 404 },
          startedTimeStamp: expect.any(Number),
        },
      },
    },
  })
})

test('a refresh checkpoint sends settled RTK Query entries, and its state has no API slice', async () => {
  const response = await handleQueries(
    new Request('http://localhost/summary/alpha', {
      headers: { Accept: 'text/x-component', 'X-Waypoint-Revalidate': '1' },
    }),
  )
  const checkpoint = flightRow(await response.text(), '{"state":')

  expect(Object.keys(checkpoint.state)).toEqual(['visits', 'waypoint'])
  expect(checkpoint.changes.slices).toEqual({ visits: 1 })
  expect(Object.keys(checkpoint.changes.queries.projectsApi)).toEqual(settledSummaries)
})

/** Ask for `components/ProjectSummary.tsx` with these props, as the browser loads a component it shows. */
function requestSummary(props: string) {
  return handleComponents(
    new Request('http://localhost/projects/alpha', {
      headers: {
        Accept: 'text/x-component',
        'Sec-Fetch-Site': 'same-origin',
        'X-Waypoint-Component': encodeURIComponent('components/ProjectSummary.tsx'),
        'X-Waypoint-Component-Props': encodeURIComponent(props),
      },
    }),
  )
}

test('a component request answers with the component and the RTK Query entry its loader settles', async () => {
  const response = await requestSummary('{"projectId":"beta"}')

  expect(response.status).toBe(200)
  expect(response.headers.get('Content-Type')).toBe('text/x-component')
  expect(response.headers.get('Cache-Control')).toBe('no-store')

  const flight = await response.text()

  // The page's route loader never ran, so neither its visit nor its summary of alpha arrives.
  expect(updateFrames(flight)).toEqual([
    {
      slices: {},
      queries: {
        projectsApi: {
          'getSummary("beta")': {
            status: 'fulfilled',
            endpointName: 'getSummary',
            originalArgs: 'beta',
            data: { id: 'beta', openTasks: 3 },
            startedTimeStamp: expect.any(Number),
            fulfilledTimeStamp: expect.any(Number),
          },
        },
      },
    },
  ])

  // The component's view renders the caller's props and waits for the frame with its query result.
  const [[, , , view]] = flightRow(flight, '"file":"components/ProjectSummary.tsx"')
  expect(view).toMatchObject({
    caller: '{"projectId":"beta"}',
    data: { entries: [['openTasks', 3]] },
    through: 1,
  })
})

test('a component request whose loader fails answers with a retryable failure and no server details', async () => {
  expectServerError('private summary failure', 'Component "components/ProjectSummary.tsx" failed.')
  const response = await requestSummary('{"projectId":"private"}')
  const flight = await response.text()

  // The failure renders the component's ErrorBoundary, so the request itself succeeds.
  expect(response.status).toBe(200)
  expect(response.headers.get('Content-Type')).toBe('text/x-component')
  expect(flight).toContain('"retryable":true,"failed":true')
  expect(flight).not.toContain('private summary failure')
})

test('a loader can reject untrusted component props before starting a query', async () => {
  expectServerError('Invalid project ID', 'Component "components/ProjectSummary.tsx" failed.')
  const response = await requestSummary('{"projectId":42}')
  const flight = await response.text()

  expect(response.status).toBe(200)
  expect(flight).toContain('"retryable":true,"failed":true')
  expect(flight).not.toContain('getSummary')
  expect(flight).not.toContain('Invalid project ID')
})

test('a refresh discovers the managed components inside a component it names', async () => {
  const shown = [['components/SummaryCard.tsx', '{"projectId":"beta"}']]
  const response = await handleComponents(
    new Request('http://localhost/projects/alpha', {
      headers: {
        Accept: 'text/x-component',
        'X-Waypoint-Revalidate': '1',
        'X-Waypoint-Refresh-Components': encodeURIComponent(JSON.stringify(shown)),
      },
    }),
  )
  const flight = await response.text()

  // Discovery rendered the card without failing, so the refresh can commit with beta's summary.
  const checkpoint = flightRow(flight, '{"state":')
  expect(Object.keys(checkpoint.changes.queries.projectsApi)).toEqual(['getSummary("alpha")', 'getSummary("beta")'])

  // The summary inside the card has a frame with the navigation key, though the refresh never named it.
  const summaryKey = JSON.stringify(['components/ProjectSummary.tsx', '{"projectId":"beta"}'])
  expect(flight).toContain(JSON.stringify({ key: summaryKey }).slice(1, -1))

  // The page also renders alpha's summary, so look for the view with beta's props.
  const summaryViews = flight
    .split('\n')
    .filter((row) => row.includes('"file":"components/ProjectSummary.tsx"'))
    .map((row) => flightRow(row, '"file":"components/ProjectSummary.tsx"')[0][3])
  const betaSummary = summaryViews.find((view) => view.caller === '{"projectId":"beta"}')

  expect(betaSummary).toMatchObject({ data: { entries: [['openTasks', 3]] } })
})
