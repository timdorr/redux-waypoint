import type { BaseQueryApi } from '@reduxjs/toolkit/query'

import type { ActionArgs, LoaderArgs, RequestContext, RequestMiddleware } from '../../src'
import type { RouteNode } from '../../src/routing/route-tree'
import type { ComponentDataModule } from '../../src/server/component-loaders'

import { createApi, fakeBaseQuery } from '@reduxjs/toolkit/query'
import { createElement } from 'react'
import { describe, expect, test, vi } from 'vitest'

import { action, createContextKey, defineRoutes, requestContext, response, route } from '../../src'
import { actionIdentity } from '../../src/actions/protocol'
import { deliverChanges, startDelivery, stateChanges } from '../../src/internal/hydration'
import { createRequestContext } from '../../src/request-context'
import { actionOwnerId } from '../../src/server/actions'
import { componentLoaders } from '../../src/server/component-loaders'
import { createRequestHandler } from '../../src/server/request'
import { defineStore } from '../../src/store'
import { createDocumentHandler } from '../fixtures/document'
import { deferred } from '../helpers/async'

type Book = { id: string; title: string; reader: string }
type Loan = { id: string; due: string }

/**
 * A reader's shelf, which only the server can open. The API module declares what it provides, so it needs no import
 * from the server code that implements it.
 */
interface Shelf {
  find(id: string): Promise<Book | undefined>
  borrow(id: string): Promise<Loan>
}

/** Middleware sets the signed-in reader's shelf for every request. */
const shelf = createContextKey<Shelf>('shelf')

/**
 * `SERVER_ONLY` answers a request where there is no shelf, such as in the browser, and `SERVER_ERROR` one whose shelf
 * failed.
 */
type ShelfError = { status: 404 } | { status: 'SERVER_ONLY' | 'SERVER_ERROR'; error: string }

/** A request's data, or an error that the browser may see. */
type ShelfResult<Result> = { data: Result } | { error: ShelfError }

/**
 * Run a request with the reader's shelf. An error that the shelf throws can describe the server, and a mutation's
 * result has it as RTK Query serialized it, so the endpoint logs it and returns `SERVER_ERROR` instead. The cache
 * entry, the request's result and an action's answer all have the returned error.
 */
async function fromShelf<Result>(
  api: BaseQueryApi,
  run: (reading: Shelf) => Promise<ShelfResult<Result>>,
): Promise<ShelfResult<Result>> {
  const reading = requestContext(api)?.get(shelf)
  if (!reading) return { error: { status: 'SERVER_ONLY', error: `"${api.endpoint}" runs only on the server.` } }

  try {
    return await run(reading)
  } catch (error) {
    console.error(`"${api.endpoint}" failed.`, error)
    return { error: { status: 'SERVER_ERROR', error: `"${api.endpoint}" failed on the server.` } }
  }
}

const booksApi = createApi({
  reducerPath: 'booksApi',
  baseQuery: fakeBaseQuery<ShelfError>(),
  tagTypes: ['Book'],
  endpoints: (build) => ({
    getBook: build.query<Book, string>({
      providesTags: (_result, _error, id) => [{ type: 'Book', id }],
      queryFn: (id, api) =>
        fromShelf(api, async (reading) => {
          const book = await reading.find(id)
          return book ? { data: book } : { error: { status: 404 } }
        }),
    }),
    borrowBook: build.mutation<Loan, string>({
      queryFn: (id, api) => fromShelf(api, async (reading) => ({ data: await reading.borrow(id) })),
    }),
  }),
})

const createStore = defineStore({ apis: [booksApi] })
type BookStore = ReturnType<typeof createStore>

// The thunk extra must be the exact reader the loader or action received.
function loadBook(id: string | undefined, store: BookStore, context: RequestContext) {
  if (!id) throw new Error('Missing book ID')

  const reader = store.dispatch((_dispatch, _getState, extra) => requestContext({ extra }))
  expect(reader).toBe(context)
  expect(reader).not.toHaveProperty('set')

  return store.dispatch(booksApi.endpoints.getBook.initiate(id)).unwrap()
}

/** The library's connection string. The implementation has it, and no page, state or answer may show it. */
const connection = 'postgres://library:hunter2@db.internal'

/** The book that can't be borrowed, because the library can't reach its database to record the loan. */
const lost = 'lost'

/**
 * Open the reader's shelf on the server. A test can delay a reader's lookups and let them finish later, so requests can
 * overlap.
 */
function createLibrary() {
  const held = new Map<string, Promise<void>>()
  const lookups: string[] = []

  const shelfFor = (reader: string) => ({
    connection,
    async find(id: string) {
      lookups.push(`${reader}:${id}`)
      await held.get(reader)

      return { id, title: `Book ${id}`, reader }
    },
    async borrow(id: string) {
      if (id === lost) throw new Error(`Unable to connect to ${connection}`)

      return { id, due: '2027-01-05' }
    },
  })

  /** Bind the shelf to the reader that the request names, as session middleware binds a database client. */
  const openShelf: RequestMiddleware = ({ request, context }) => {
    context.set(shelf, shelfFor(request.headers.get('X-Reader') ?? 'guest'))
  }

  return { held, lookups, shelfFor, middleware: [openShelf] }
}

const routes = defineRoutes([route('books/:id', 'book')])

/**
 * A book page whose loader and action look the book up. The loader records each state it reads. The middleware opens
 * the library's shelves unless a test passes its own.
 */
function libraryApp(library = createLibrary(), states: unknown[] = [], middleware = library.middleware) {
  return createDocumentHandler(
    routes,
    {
      book: {
        async loader({ params, store, context }: LoaderArgs<BookStore>) {
          const book = await loadBook(params.id, store, context)
          states.push(store.getState())

          return { book }
        },
        actions: {
          borrow: action({
            async handler(_input, { params, store, context }: ActionArgs<BookStore>) {
              const book = await loadBook(params.id, store, context)

              return { borrowed: `${book.title} for ${book.reader}` }
            },
          }),
          /** Answer with the mutation's result as it is, error included. */
          checkOut: action({
            async handler(_input, { params, store }: ActionArgs<BookStore>) {
              if (!params.id) throw new Error('Missing book ID')
              return await store.dispatch(booksApi.endpoints.borrowBook.initiate(params.id))
            },
          }),
        },
        default: ({ data }) => createElement('p', null, `${data.book.title} for ${data.book.reader}`),
      },
    },
    createStore,
    middleware,
  )
}

function readBook(id: string, reader: string) {
  return new Request(`https://example.com/books/${id}`, { headers: { 'X-Reader': reader } })
}

async function actionRequest(name: 'borrow' | 'checkOut', id: string, reader: string) {
  const node: RouteNode = routes.find((candidate) => candidate.file === 'book')!

  return new Request(`https://example.com/books/${id}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://example.com',
      'Sec-Fetch-Site': 'same-origin',
      'X-Reader': reader,
      'X-Waypoint-Action': actionIdentity(await actionOwnerId(routes, node), name),
    },
  })
}

describe('a query with a server-only implementation', () => {
  test('runs in a loader with the implementation that middleware bound to the request', async () => {
    const library = createLibrary()
    const states: unknown[] = []
    const handle = libraryApp(library, states)

    const html = await (await handle(readBook('alpha', 'Ada'))).text()

    expect(html).toContain('<p>Book alpha for Ada</p>')
    expect(library.lookups).toEqual(['Ada:alpha'])
    expect(JSON.stringify(states)).toContain('Book alpha')
    expect(JSON.stringify(states) + html).not.toContain('hunter2')
  })

  test.each(['query', 'mutation'] as const)(
    'rejects a dispatched %s handle before the page selects or renders it',
    async (kind) => {
      const library = createLibrary()
      const select = vi.fn(() => ({ title: 'Ignores the handle' }))
      const handle = createDocumentHandler(
        routes,
        {
          book: {
            loader({ store }) {
              const request =
                kind === 'query'
                  ? store.dispatch(booksApi.endpoints.getBook.initiate('alpha'))
                  : store.dispatch(booksApi.endpoints.borrowBook.initiate('alpha'))
              const record = { work: request, sibling: Promise.reject(new Error('Another field failed')) }

              return kind === 'query' ? response(record) : record
            },
            select,
            default: () => null,
          },
        },
        createStore,
        library.middleware,
      )
      const report = vi.spyOn(console, 'error').mockImplementation(() => {})

      try {
        const page = await handle(readBook('alpha', 'Ada'))
        expect(page.status).toBe(500)
        expect(select).not.toHaveBeenCalled()
        expect(report).toHaveBeenCalledWith(
          expect.stringContaining('book'),
          expect.objectContaining({
            message: expect.stringMatching(/field "work".*RTK Query initiate\(\) handle.*Await request.unwrap\(\)/),
          }),
        )
        expect(await page.text()).not.toContain('initiate()')
      } finally {
        report.mockRestore()
      }
    },
  )

  test('uses each request’s own implementation when requests overlap', async () => {
    const library = createLibrary()
    const adaHeld = deferred<void>()
    library.held.set('Ada', adaHeld.promise)
    const handle = libraryApp(library)

    const ada = handle(readBook('alpha', 'Ada'))

    try {
      await vi.waitFor(() => expect(library.lookups).toEqual(['Ada:alpha']))
      const grace = await handle(readBook('alpha', 'Grace'))
      expect(await grace.text()).toContain('<p>Book alpha for Grace</p>')
    } finally {
      adaHeld.resolve()
    }

    expect(await (await ada).text()).toContain('<p>Book alpha for Ada</p>')
  })

  test('runs in an action with its request’s implementation, and the action answers with the result', async () => {
    const library = createLibrary()
    const handle = libraryApp(library)

    const answer = await handle(await actionRequest('borrow', 'beta', 'Grace'))

    expect(await answer.json()).toEqual({ data: { borrowed: 'Book beta for Grace' } })
    expect(library.lookups).toEqual(['Grace:beta'])
  })

  test('a component requested independently runs its query with the reader of its own request', async () => {
    const library = createLibrary()
    const card: ComponentDataModule = {
      async loader({ store, context, props }) {
        if (typeof props.id !== 'string') throw new Error('Expected a book ID')

        // The renderer's module table erases the application store type.
        return { book: await loadBook(props.id, store as BookStore, context) }
      },
    }

    const handle = createRequestHandler({
      routes,
      modules: { book: { default: () => null } },
      createStore,
      middleware: library.middleware,
      render: vi.fn(),
      components: {
        loadable: new Set(['BookCard']),
        async render({ file, caller }, document, lifetime, request) {
          const { store, context, rawInputs, selectionSignal, reader } = document
          const start = componentLoaders({ request, store, context }, rawInputs, selectionSignal, reader)
          const result = start(file, card, caller).current()
          if (result.status !== 'pending') throw new Error('Expected a pending book lookup')

          const fields = await result.work
          lifetime.finishSelections()

          return Response.json(fields.data)
        },
      },
    })

    const request = readBook('alpha', 'Grace')
    request.headers.set('X-Waypoint-Component', 'BookCard')
    request.headers.set('X-Waypoint-Component-Props', encodeURIComponent('{"id":"beta"}'))

    const answer = await handle(request)

    expect(await answer.json()).toEqual({ book: { id: 'beta', title: 'Book beta', reader: 'Grace' } })
    expect(library.lookups).toEqual(['Grace:beta'])
  })

  test('an action that answers with a mutation’s result sends the error that the endpoint returned', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      const handle = libraryApp()
      const answer = await (await handle(await actionRequest('checkOut', lost, 'Ada'))).text()

      expect(JSON.parse(answer)).toEqual({
        data: { error: { status: 'SERVER_ERROR', error: '"borrowBook" failed on the server.' } },
      })
      expect(answer).not.toContain('hunter2')
      expect(log).toHaveBeenCalledWith(
        '"borrowBook" failed.',
        expect.objectContaining({ message: expect.stringMatching(/hunter2/) }),
      )
    } finally {
      log.mockRestore()
    }
  })

  test('a missing key fails in the query and the response hides the server error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      const handle = libraryApp(createLibrary(), [], [])
      const response = await handle(readBook('alpha', 'Ada'))

      expect(response.status).toBe(500)
      expect(await response.text()).not.toContain('shelf')
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('getBook'),
        expect.objectContaining({ message: expect.stringMatching(/"shelf" has no value/) }),
      )
    } finally {
      log.mockRestore()
    }
  })

  test('fails with the endpoint’s error in a store without the request context, as in the browser', async () => {
    const browserStore = createStore({ pathname: '/books/alpha', pattern: '/books/:id' })

    const result = await browserStore.dispatch(booksApi.endpoints.getBook.initiate('alpha'))

    expect(result).toMatchObject({
      isError: true,
      error: { status: 'SERVER_ONLY', error: '"getBook" runs only on the server.' },
    })
  })
})

describe('a delivered entry in a browser store, which has no implementation', () => {
  const page = { pathname: '/books', pattern: '/books' }

  /** Look the books up in a server request's store, and deliver their entries to a browser store as a page does. */
  async function deliverBooks(ids: string[]) {
    const { middleware, loaders, seal } = createRequestContext()
    middleware.set(shelf, createLibrary().shelfFor('Ada'))
    seal()

    const server = createStore(page, undefined, loaders)
    const before = server.getState()
    await Promise.all(ids.map((id) => server.dispatch(booksApi.endpoints.getBook.initiate(id))))

    const browser = createStore(page)
    deliverChanges(browser, startDelivery(page, stateChanges(before, server)))

    return browser
  }

  test('fails with the endpoint’s error and keeps its data when it’s refetched, invalidated or polled', async () => {
    const browser = await deliverBooks(['alpha', 'beta', 'gamma'])
    const book = (id: string) => booksApi.endpoints.getBook.select(id)(browser.getState())

    await browser.dispatch(booksApi.endpoints.getBook.initiate('alpha', { forceRefetch: true }))

    browser.dispatch(booksApi.util.invalidateTags([{ type: 'Book', id: 'beta' }]))
    await Promise.all(browser.dispatch(booksApi.util.getRunningQueriesThunk()))

    const polling = browser.dispatch(
      booksApi.endpoints.getBook.initiate('gamma', { subscriptionOptions: { pollingInterval: 10 } }),
    )
    await vi.waitFor(() => expect(book('gamma').status).toBe('rejected'))
    polling.unsubscribe()

    for (const id of ['alpha', 'beta', 'gamma']) {
      expect(book(id)).toMatchObject({
        status: 'rejected',
        data: { id, reader: 'Ada' },
        error: { status: 'SERVER_ONLY' },
      })
    }
  })
})
