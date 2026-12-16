import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { findPackageJSON } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { serverBuiltins } from './server-builtins.ts'

const packages = fileURLToPath(new URL('../../', import.meta.url))
// Windows can spell TEMP with an 8.3 alias. Install and start Vite from the same canonical path its plugins resolve.
const root = await mkdtemp(join(await realpath(tmpdir()), 'waypoint-vite-'))
const app = join(root, 'application')
const modules = join(app, 'node_modules')
const viteWorkspace = join(packages, 'waypoint-vite')

/** Resolve through each importer's actual pnpm peer context, including its symlinks. */
async function installedPackage(name: string, from = join(app, 'package.json')) {
  const manifest = findPackageJSON(name, from)
  assert.ok(manifest, `Expected ${name} to resolve from ${from}`)
  return realpath(manifest)
}

/** Audit the generated Fetch application. The separate Node host owns HTTP, filesystem and TLS support. */
async function checkServerBuiltins(output: string, fixtureBuiltin: string) {
  // plugin-rsc installs AsyncLocalStorage. Rolldown uses createRequire for React DOM's Node renderer.
  const allowed = new Map([
    ['rsc', ['async_hooks', fixtureBuiltin]],
    ['ssr', ['module', 'async_hooks', 'crypto', 'stream', 'util']],
  ])
  const unexpected: string[] = []

  for (const file of await readdir(output, { recursive: true })) {
    if (!/\.[cm]?js$/.test(file) || file.startsWith('client' + sep)) continue

    // Each server chunk inherits its environment's allowance. The top-level server.mjs needs no built-ins.
    const environment = file.split(sep)[0]!
    const code = await readFile(join(output, file), 'utf8')
    for (const specifier of serverBuiltins(file, code)) {
      if (!allowed.get(environment)?.includes(specifier.replace(/^node:/, ''))) {
        unexpected.push(`${file} imports "${specifier}"`)
      }
    }
  }

  assert.equal(unexpected.length, 0, `Unexpected Node built-ins in ${output}\n${unexpected.sort().join('\n')}`)
}

try {
  await mkdir(app)
  const dependencies: Record<string, string> = {}
  for (const name of ['waypoint', 'waypoint-vite']) {
    await cp(join(packages, name, '.artifacts/package.tgz'), join(app, name + '.tgz'))
    dependencies['@reduxjs/' + name] = 'file:./' + name + '.tgz'
  }

  // Install the same application dependencies as the workspace, but let pnpm resolve the artifacts' own dependencies
  // and peers. A manually linked node_modules would hide nested copies of React, Redux Toolkit or Waypoint.
  for (const name of [
    '@types/node',
    '@types/react',
    '@types/react-dom',
    '@vitejs/plugin-rsc',
    'react',
    'react-dom',
    'react-redux',
    'valibot',
    'vite',
  ]) {
    const installed = JSON.parse(await readFile(join(viteWorkspace, 'node_modules', name, 'package.json'), 'utf8'))
    dependencies[name] = installed.version
  }

  // The PR build reports the same package version as stable RTK, which lacks the hydration utilities.
  dependencies['@reduxjs/toolkit'] = 'https://pkg.pr.new/@reduxjs/toolkit@bcd7489'

  const reader = new URL('../../../examples/rsc/', import.meta.url)
  const typescript = JSON.parse(await readFile(new URL('node_modules/typescript/package.json', reader), 'utf8'))
  dependencies.typescript = typescript.version

  await writeFile(join(app, 'package.json'), JSON.stringify({ private: true, dependencies }))
  const pnpm = process.env.npm_execpath
  assert.ok(pnpm, 'Run this test through pnpm pack:check')
  execFileSync(pnpm, ['install', '--prefer-offline', '--strict-peer-dependencies', '--loglevel', 'warn'], {
    cwd: app,
    stdio: 'inherit',
  })

  const core = JSON.parse(await readFile(join(modules, '@reduxjs/waypoint/package.json'), 'utf8'))
  const plugin = JSON.parse(await readFile(join(modules, '@reduxjs/waypoint-vite/package.json'), 'utf8'))
  assert.equal(plugin.peerDependencies['@reduxjs/waypoint'], '~' + core.version)
  assert.match(core.peerDependencies['@reduxjs/toolkit'], /^\^/)
  assert.equal(plugin.dependencies['@reduxjs/waypoint'], undefined)
  assert.equal(core.dependencies?.['@reduxjs/toolkit'], undefined)
  assert.equal(core.dependencies?.['@standard-schema/spec'], undefined)

  for (const range of Object.values<string>({ ...core.dependencies, ...plugin.dependencies })) {
    assert.match(range, /^[~^]/)
  }

  const waypoint = await installedPackage('@reduxjs/waypoint')
  const toolkit = await installedPackage('@reduxjs/toolkit')
  const react = await installedPackage('react')

  // Resolve from the installed modules that register or consume Waypoint's React contexts.
  const runtime = join(modules, '@reduxjs/waypoint-vite/src/runtime')
  const importers = await Promise.all([
    realpath(join(runtime, 'rsc/route-content.tsx')),
    realpath(join(runtime, 'ssr/document-renderer.tsx')),
    realpath(join(runtime, 'browser/hydrate-document.tsx')),
    realpath(join(runtime, 'shared/component-view.tsx')),
  ])

  for (const importer of importers) {
    assert.equal(await installedPackage('@reduxjs/waypoint', importer), waypoint)
  }

  assert.equal(await installedPackage('@reduxjs/toolkit', waypoint), toolkit)
  for (const parent of [
    waypoint,
    ...importers,
    toolkit,
    await installedPackage('react-redux'),
    await installedPackage('react-dom'),
  ]) {
    assert.equal(await installedPackage('react', parent), react)
  }

  // Waypoint refers to RTK Query only in declarations, so applications without it load nothing new.
  const waypointDist = join(modules, '@reduxjs/waypoint/dist')
  for (const file of await readdir(waypointDist, { recursive: true })) {
    if (!file.endsWith('.mjs')) continue

    assert.doesNotMatch(await readFile(join(waypointDist, file), 'utf8'), /@reduxjs\/toolkit\/query/, file)
  }

  await cp(new URL('./fixtures/consumer.mts', import.meta.url), join(app, 'vite.config.mts'))
  await cp(new URL('./fixtures/packed-routes/', import.meta.url), join(app, 'ui/routes'), { recursive: true })
  await cp(new URL('./fixtures/packed-store.ts', import.meta.url), join(app, 'packed-store.ts'))
  await cp(new URL('./fixtures/packed-middleware.server.ts', import.meta.url), join(app, 'packed-middleware.server.ts'))
  await cp(new URL('./fixtures/packed-queries/', import.meta.url), join(app, 'queries'), { recursive: true })

  // Without a package type, NodeNext compiles the app's `.ts` files as CommonJS, which can't import the ESM-only
  // packages. An ESM copy checks the store's `apis` declarations as a NodeNext application sees them.
  await cp(new URL('./fixtures/packed-store.ts', import.meta.url), join(app, 'packed-store.nodenext.mts'))

  await cp(new URL('./fixtures/components/', import.meta.url), join(app, 'ui/components'), { recursive: true })

  // An installed React package still declares its own boundary. The Server Component
  // combines that reference with a public Link that reads its framework-provided route location.
  const widget = join(modules, 'packed-widget')
  await mkdir(widget)
  await writeFile(
    join(widget, 'package.json'),
    JSON.stringify({
      name: 'packed-widget',
      type: 'module',
      exports: './index.js',
      peerDependencies: { react: '*' },
    }),
  )
  await writeFile(
    join(widget, 'index.js'),
    `
    'use client'
    import { createElement, useState } from 'react'
    export function Widget() {
      const [label] = useState('Installed widget')
      return createElement('strong', null, label)
    }
  `,
  )
  await writeFile(
    join(app, 'ui/routes', 'detail.server.tsx'),
    `
    import { Link } from '@reduxjs/waypoint'
    import { Widget } from 'packed-widget'
    import { readTitle } from './title.server'
    export default function Detail() {
      return <section aria-label={readTitle()}><Link to="."><Widget /></Link></section>
    }
  `,
  )

  const tsc = join(modules, 'typescript/bin/tsc')
  execFileSync(
    process.execPath,
    [
      tsc,
      '--declaration',
      '--emitDeclarationOnly',
      '--outDir',
      'types',
      '--strict',
      '--skipLibCheck',
      '--module',
      'NodeNext',
      'vite.config.mts',
      'packed-store.nodenext.mts',
    ],
    {
      cwd: app,
      stdio: 'inherit',
    },
  )

  // Check the shipped hydration sources and the RTK Query store and route as the consumer's browser compiler sees them.
  await cp(new URL('./fixtures/packed-browser.mts', import.meta.url), join(app, 'packed-browser.mts'))
  const browserConfig = JSON.parse(
    await readFile(new URL('./fixtures/tsconfig.packed-browser.json', import.meta.url), 'utf8'),
  )
  // TypeScript treats an explicit source root literally. Use its installed location so its own dependencies resolve.
  browserConfig.files = await Promise.all(browserConfig.files.map((file: string) => realpath(join(app, file))))
  await writeFile(join(app, 'tsconfig.packed-browser.json'), JSON.stringify(browserConfig))

  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.packed-browser.json'], { cwd: app, stdio: 'inherit' })

  const browser = spawnSync(process.execPath, ['--conditions=browser', 'vite.config.mts'], {
    cwd: app,
    encoding: 'utf8',
  })

  if (browser.error) throw browser.error
  assert.notEqual(browser.status, 0)
  assert.match(browser.stderr, /ERR_PACKAGE_PATH_NOT_EXPORTED/)

  // The development server and the built handler answer the guarded route the same way. Only explicit mode configures
  // the application middleware, which marks each response after the route middleware answers.
  const checkGuarded = `
    async function checkGuarded(send, explicit) {
      const upload = await send('/upload', { method: 'PUT', body: 'packed upload' })
      assert.equal(upload.status, explicit ? 201 : 405)
      if (explicit) {
        assert.equal(await upload.text(), 'packed upload')
        const preflight = await send('/upload', { method: 'OPTIONS', headers: {
          Origin: 'https://client.example', 'Access-Control-Request-Method': 'PUT',
        } })
        assert.equal(preflight.status, 204)
        assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://client.example')
        assert.equal(preflight.headers.get('access-control-allow-methods'), 'PUT')
      }


      for (const method of ['GET', 'HEAD']) {
        const denied = await send('/guarded', { method })
        assert.equal(denied.status, 401)
        assert.equal(denied.headers.get('x-packed-middleware'), explicit ? 'app' : null)
        assert.equal(await denied.text(), method === 'GET' ? 'packed-middleware-only' : '')

        const headers = { 'x-packed-viewer': 'Ada', Cookie: 'packed-theme=dark' }
        const allowed = await send('/guarded', { method, headers })
        assert.equal(allowed.status, 200)
        assert.equal(allowed.headers.get('x-packed-middleware'), explicit ? 'app' : null)
        assert.deepEqual(allowed.headers.getSetCookie(), explicit ? [
          'packed-theme=dark; Path=/; HttpOnly; SameSite=Lax',
          'packed-notice=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax',
        ] : [])
        if (method === 'GET') assert.match(await allowed.text(), /Signed in as Ada/)
        else assert.equal(await allowed.text(), '')
      }
    }
  `

  const serve = `
    import assert from 'node:assert/strict'
    import { createServer } from 'vite'
    ${checkGuarded}
    const mode = process.argv[1]
    const server = await createServer({ mode, server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
    try {
      await server.listen()
      const { port } = server.httpServer.address()
      const response = await fetch('http://127.0.0.1:' + port + '/', { signal: AbortSignal.timeout(15000) })
      assert.equal(response.status, 200)
      const detail = await fetch('http://127.0.0.1:' + port + '/detail', { signal: AbortSignal.timeout(15000) })
      assert.equal(detail.status, 200)
      assert.ok((await detail.text()).includes('<section aria-label="Packed application"><a href="/detail"><strong>Installed widget</strong></a></section>'))
      const summary = await fetch('http://127.0.0.1:' + port + '/summary', { signal: AbortSignal.timeout(15000) })
      assert.equal(summary.status, mode === 'explicit' ? 200 : 404)
      if (mode === 'explicit') assert.match(await summary.text(), /Selected from server, hook from server, archived packed-query-implementation-only/)
      const html = await response.text()
      assert.ok(html.includes('<strong>Badge 42</strong>'))
      assert.match(html, /<h1>Packed application<\\/h1>/)
      const send = (path, init) => fetch('http://127.0.0.1:' + port + path, { ...init, signal: AbortSignal.timeout(15000) })
      await checkGuarded(send, mode === 'explicit')
    } finally {
      await server.close()
    }
  `
  const modes = ['discovered', 'explicit']
  const vite = join(modules, 'vite/bin/vite.js')

  for (const mode of modes) {
    if (mode === 'explicit') {
      // Adopt the conventional modules without changing the plugin's store or middleware options.
      await writeFile(join(app, 'store.ts'), "export { default } from './packed-store'")
      await writeFile(join(app, 'middleware.server.ts'), "export { middleware } from './packed-middleware.server'")
    }
    execFileSync(process.execPath, ['--input-type=module', '-e', serve, mode], {
      cwd: app,
      stdio: 'inherit',
      timeout: 20_000,
    })
    execFileSync(process.execPath, [vite, 'build', '--mode', mode, '--logLevel', 'error'], {
      cwd: app,
      stdio: 'inherit',
    })
    const output = join(root, mode)
    await rename(join(app, 'dist'), output)
    // The server-only title and badge helpers in the packed fixture use node:path.
    await checkServerBuiltins(output, 'path')
  }

  // Check the article reader's own projects and Vite config against the packages installed above.
  const readerApp = join(app, 'article-reader')
  await cp(reader, readerApp, {
    recursive: true,
    filter: (path) => !['node_modules', 'dist'].includes(basename(path)) && !path.endsWith('.tsbuildinfo'),
  })
  await writeFile(
    join(readerApp, 'browser-types.ts'),
    `document.title = 'Article reader'
    // @ts-expect-error The server project's Node globals must not leak into client components.
    type ServerProcess = typeof process
    `,
  )
  await writeFile(
    join(readerApp, 'environment.server.ts'),
    `export type ServerProcess = typeof process
    // @ts-expect-error Server data modules have no browser document.
    export type BrowserDocument = typeof document
    `,
  )
  execFileSync(process.execPath, [tsc, '-b'], { cwd: readerApp, stdio: 'inherit' })
  execFileSync(process.execPath, [vite, 'build', '--logLevel', 'error'], { cwd: readerApp, stdio: 'inherit' })
  // The article reader simulates a delayed read with node:timers/promises.
  await checkServerBuiltins(join(readerApp, 'dist'), 'timers/promises')

  // Serve only the built artifacts after removing the sources and npm installation.
  await rm(app, { recursive: true, force: true, maxRetries: 3 })
  const render = `
    import assert from 'node:assert/strict'
    import { readdir, readFile } from 'node:fs/promises'
    import handle from './server.mjs'
    ${checkGuarded}
    const response = await handle(new Request('https://example.test/'))
    assert.equal(response.status, 200)
    const html = await response.text()
    assert.match(html, /<h1>Packed application<\\/h1>/)
    assert.ok(html.includes('<a href="/">Home</a>'))
    assert.ok(html.includes('<strong>Badge 42</strong>'))
    const detail = await handle(new Request('https://example.test/detail'))
    const explicit = process.argv[1] === 'explicit'
    assert.equal(detail.status, 200)
    assert.ok((await detail.text()).includes('<section aria-label="Packed application"><a href="/detail"><strong>Installed widget</strong></a></section>'))
    const summary = await handle(new Request('https://example.test/summary'))
    assert.equal(summary.status, explicit ? 200 : 404)
    if (explicit) assert.match(await summary.text(), /Selected from server, hook from server, archived packed-query-implementation-only/)
    await checkGuarded((path, init) => handle(new Request('https://example.test' + path, init)), explicit)
    for (const asset of await readdir('client', { recursive: true })) {
      if (asset.endsWith('.js')) {
        const code = await readFile('./client/' + asset, 'utf8')
        assert.doesNotMatch(code, /packed-loader-only|packed-middleware-only|packed-query-implementation-only/)
        assert.doesNotMatch(code, /packed-theme|cookie maxAge is invalid|component-loader-only|__vite-browser-external/)
      }
    }
    const css = html.match(/href="([^"]+\\.css)"/)?.[1]
    assert.ok(css, 'The document should link the route stylesheet')
    assert.match(await readFile('./client' + css, 'utf8'), /navy|#000080/i)
  `

  for (const mode of modes) {
    execFileSync(process.execPath, ['--input-type=module', '-e', render, mode], {
      cwd: join(root, mode),
      stdio: 'inherit',
    })
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
