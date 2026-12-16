import type { RequestErrorReporter, RequestMiddleware } from '@reduxjs/waypoint'
import type {
  ComponentCall,
  ComponentDocument,
  ComponentEndpoint,
  MatchedDocument,
  ModuleTable,
  RenderDocument,
  RenderLifetime,
  ReportFailure,
  RouteNode,
} from '@reduxjs/waypoint/internal/server'

import type {
  ClientViews,
  ComponentContent,
  DestinationShell,
  FlightDestination,
  RefreshCheckpoint,
  RenderHtml,
  StoreFactory,
} from '../shared/flight-model'
import type { ComponentModules, ComponentRequest } from './component-request'

import { documentAttributes, documentNonce } from '@reduxjs/waypoint'
import { stateChanges, withoutQuerySlices } from '@reduxjs/waypoint/internal/hydration'
import { RouteLocationProvider } from '@reduxjs/waypoint/internal/navigation'
import { componentResultKey } from '@reduxjs/waypoint/internal/selection'
import {
  browserLoadableComponents,
  copyDocumentAttributes,
  createRequestHandler,
  readRefreshComponents,
  varyOn,
  withVisibleRedirect,
} from '@reduxjs/waypoint/internal/server'

import { ComponentFrameWriter } from '../shared/component-frames'
import { ShownFrame } from '../shared/component-view'
import { deferred } from '../shared/deferred'
import { flightType, flightVary, pageFlightKind } from '../shared/flight-protocol'
import { StateUpdates } from '../shared/state-updates'
import { componentRequest } from './component-request'
import { DocumentSlots } from './document-slots'
import { encodeDelivery, encodeFlight, isReportedFlightError } from './flight-encoder'
import { discoverNavigationComponents } from './navigation-discovery'
import { renderRouteChain } from './route-content'

/**
 * Discovery renders the frames a refresh names beside the route tree. Give them the tree's component scope, so a
 * managed component inside one reaches its own frame, and the location of the destination's deepest route.
 */
function shownContent(components: ComponentRequest, document: MatchedDocument, keys: readonly string[]) {
  // A matched destination always has at least one node in its ancestor chain.
  const deepestRoute = document.routes.at(-1)!

  return components.root(
    <RouteLocationProvider location={deepestRoute.location}>
      {keys.map((key) => (
        <ShownFrame key={key} frameKey={key} />
      ))}
    </RouteLocationProvider>,
  )
}

type PageResponseOptions = Pick<FlightHandlerOptions, 'views' | 'renderHtml'> & {
  document: MatchedDocument
  lifetime: RenderLifetime
  updates: StateUpdates
  components?: ComponentRequest | undefined
}

type NavigationResponseOptions = PageResponseOptions & {
  revalidate: boolean
  shown?: readonly ComponentCall[] | undefined
}

/** Wait for the outer route or a failure it can present. Descendants suspend where React reaches them. */
async function navigationResponse(options: NavigationResponseOptions): Promise<Response | null> {
  const { document, views, lifetime, updates, renderHtml, components, revalidate, shown = [] } = options

  // A matched destination always has at least one node in its ancestor chain.
  const outerRoute = document.routes[0]!

  let outerOutcome = outerRoute.present('module')
  while (outerOutcome.status === 'pending') {
    await document.waitForChange()
    outerOutcome = outerRoute.present('module')
  }

  lifetime.signal.throwIfAborted()
  if (outerOutcome.status === 'failed' && !outerRoute.errorRegion.boundary) return null

  const { store } = document
  const state = store.getState()

  const root = renderRouteChain(document, { mode: 'navigation', views, updates })
  const frames = components && new ComponentFrameWriter(components.render)

  // A refresh renders the components the page shows, including those the browser loaded on its own, and commits once
  // their content is ready. A navigation frame has the same key.
  const shownFrames: string[] = []
  for (const { file, caller } of frames ? shown : []) {
    const key = componentResultKey(file, caller)
    frames?.reach(key, file, caller)
    shownFrames.push(key)
  }
  const shell = deferred<DestinationShell>()
  const checkpoint = revalidate ? deferred<RefreshCheckpoint | null>() : undefined
  const model: FlightDestination = {
    shell: shell.promise,
    ...(checkpoint && { refreshCheckpoint: checkpoint.promise }),
    ...(frames && { components: frames.stream }),
    root: components ? components.root(root) : root,
    ...(components && shownFrames.length > 0 && { shown: shownContent(components, document, shownFrames) }),
    route: state.waypoint,
    changes: checkpoint ? { slices: {} } : stateChanges(document.initialState, store),
  }

  if (!checkpoint) updates.follow()

  /**
   * Dispatches during SSR discovery belong to the refreshed tree's initial commit.
   * Subscribe at that same snapshot so the stream starts with the next dispatch.
   */
  function finishRefresh(successful: boolean) {
    if (!checkpoint) return
    if (!successful) {
      checkpoint.resolve(null)
      return
    }

    const state = store.getState()
    updates.follow()
    checkpoint.resolve({ state: withoutQuerySlices(state), changes: stateChanges(document.initialState, store) })
  }

  // The client modules this response has sent, by the id that Flight gives each one.
  const modules = new Set<string>()

  /**
   * The browser renders the shell once it has the component frames SSR read, plus the updates and client modules sent
   * before SSR finished rendering it. A boundary can show its fallback while later content streams.
   */
  function finishShell(componentFrames: readonly string[]) {
    shell.resolve({ through: updates.mark(), modules: [...modules], componentFrames })
  }

  function renderContent() {
    const flight = encodeFlight(model, lifetime.signal, lifetime.report, ({ id }) => modules.add(id))
    return discoverNavigationComponents(flight, store, lifetime.signal, renderHtml, {
      finishShell,
      frames,
      finishRefresh: checkpoint && finishRefresh,
      reportError(error) {
        if (!isReportedFlightError(error)) lifetime.report(error, { phase: 'discovery' })
      },
    })
  }

  const body = encodeDelivery(renderContent, updates, lifetime, lifetime.finishSelections)
  return new Response(body, { headers: { 'Content-Type': flightType } })
}

/**
 * Stream HTML with the Flight data the browser needs for hydration. Keep the slots available while React chooses
 * what to render. If a failure has no error boundary and the HTML shell hasn't started, the handler can still
 * return a 500.
 */
async function documentResponse(options: PageResponseOptions): Promise<Response | null> {
  const { document, views, lifetime, updates, renderHtml, components } = options
  const { signal } = lifetime

  function onError(error: unknown) {
    if (isReportedFlightError(error)) lifetime.failRender()
    else lifetime.onError(error)
  }

  const slots = new DocumentSlots(document.store, document.initialState, updates, components?.render)
  const root = renderRouteChain(document, { mode: 'document', views, updates, slots })
  const model = slots.content(components ? components.root(root) : root)
  model.attributes = copyDocumentAttributes(document.context.get(documentAttributes))

  /**
   * Once React has chosen the views, release the remaining slots and stop observing selections. Do the same if
   * rendering fails or the request ends early.
   */
  function finishSlots() {
    signal.removeEventListener('abort', finishSlots)
    slots.finish()
    lifetime.finishSelections()
  }

  signal.addEventListener('abort', finishSlots, { once: true })

  try {
    const nonce = document.context.get(documentNonce)
    if (nonce !== undefined) {
      lifetime.requireNoStore()
      // The payload injector writes the nonce into a quoted HTML attribute. Accept CSP nonce-source syntax only.
      if (typeof nonce !== 'string' || !/^[a-zA-Z0-9+/_-]+={0,2}$/.test(nonce)) {
        throw new TypeError('documentNonce must be a nonempty base64 or base64url string.')
      }
    }

    const flight = encodeDelivery(() => encodeFlight(model, signal, lifetime.report), updates, lifetime)
    const complete = document.rendering === 'complete'
    const html = renderHtml(flight, {
      mode: 'document',
      slots,
      signal,
      onError,
      onAllReady: finishSlots,
      complete,
      nonce,
    })
    const body = await Promise.race([html, document.rootFailure])
    if (!body) return null

    return new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
  } catch (error) {
    finishSlots()
    throw error
  }
}

/** Slices a component left out of its responses, by filename. Each is reported once per server process. */
const reportedSlices = new Set<string>()

function reportDroppedSlices(file: string, report: ReportFailure) {
  return (keys: readonly string[]) => {
    for (const key of keys) {
      const id = JSON.stringify([file, key])
      if (reportedSlices.has(id)) continue

      reportedSlices.add(id)
      report(
        `Managed component "${file}" changed Redux slice "${key}" while loading for the browser. Only RTK Query ` +
          'results reach the browser from a component request, so the browser keeps its own value.',
        { phase: 'component-state', file },
      )
    }
  }
}

/**
 * Answer a component request with the component's content and the RTK Query results its loader settles. No route
 * loader seeded the store, so the update stream follows it from the start and the view waits for every result before
 * it.
 */
async function componentResponse(
  { file, caller }: ComponentCall,
  document: ComponentDocument,
  lifetime: RenderLifetime,
  request: Request,
  modules: ComponentModules,
) {
  const updates = new StateUpdates(document.store, reportDroppedSlices(file, lifetime.report))
  updates.follow()

  const components = componentRequest({
    document,
    request,
    modules,
    updates,
    isDocument: false,
    report: lifetime.report,
  })
  const model: ComponentContent = { component: components.render(file, caller) }

  const body = encodeDelivery(
    () => encodeFlight(model, lifetime.signal, (error) => lifetime.report(error, { phase: 'render', file })),
    updates,
    lifetime,
    lifetime.finishSelections,
  )
  return new Response(body, { headers: { 'Content-Type': flightType } })
}

/** Bindings supplied by the generated RSC entry for this application. */
interface FlightHandlerOptions {
  routes: readonly RouteNode[]
  modules: ModuleTable
  views: ClientViews
  createStore: StoreFactory
  renderHtml: RenderHtml
  componentModules: ComponentModules
  middleware: readonly RequestMiddleware[]
  reportError: RequestErrorReporter | undefined
}

/**
 * Return HTML for a document request and Flight for a client navigation. Set `Vary: Accept` so caches can
 * distinguish the two responses at the same URL.
 */
export function createFlightHandler({
  routes,
  modules,
  views,
  createStore,
  renderHtml,
  componentModules,
  middleware,
  reportError,
}: FlightHandlerOptions) {
  // Only a client route view receives the `actions` prop. A server-only route's component never runs in the browser.
  for (const [file, module] of Object.entries(modules)) {
    if (!views.has(file) && Object.hasOwn(module, 'actions')) {
      throw new Error(`Server-only route "${file}" cannot export actions; declare them in a route with a client view.`)
    }
  }

  const loadable = browserLoadableComponents(componentModules)

  const render: RenderDocument = async (document, lifetime, request) => {
    const kind = pageFlightKind(request)
    const updates = new StateUpdates(document.store)
    const components = componentModules.size
      ? componentRequest({
          document,
          request,
          modules: componentModules,
          updates,
          isDocument: kind === undefined,
          report: lifetime.report,
        })
      : undefined
    const page = { document, views, lifetime, updates, renderHtml, components }

    if (kind !== undefined) {
      lifetime.requireNoStore()
      const revalidate = kind === 'revalidation'
      const shown = revalidate ? readRefreshComponents(request, loadable) : undefined
      return navigationResponse({ ...page, revalidate, shown })
    }

    return documentResponse(page)
  }

  const endpoint: ComponentEndpoint | undefined = loadable.size
    ? {
        loadable,
        render: (call, document, lifetime, request) =>
          componentResponse(call, document, lifetime, request, componentModules),
      }
    : undefined

  // A client route's selector also runs in the browser, which has none of a server-only route's data.
  const browserFiles = new Set(views.keys())
  const handle = createRequestHandler({
    routes,
    modules,
    createStore,
    render,
    middleware,
    components: endpoint,
    browserFiles,
    reportError,
  })

  return async (request: Request) => {
    const kind = pageFlightKind(request)
    let response = await handle(request)

    // Preserve the exact Location for Flight, before Fetch hides whether the redirect supplied a fragment.
    if (kind === 'navigation' && [301, 302, 303, 307, 308].includes(response.status)) {
      response = withVisibleRedirect(response)
    }

    // A component request and a refresh ask for the same URL with the same Accept as a navigation, so a cache must
    // tell them apart. Without an endpoint the handler still answers a component request with a 404. Routes and
    // middleware may vary on other fields too.
    varyOn(response.headers, flightVary)

    return response
  }
}
