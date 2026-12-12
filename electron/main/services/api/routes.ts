import type { CoverFileResult } from '../book-bytes'
import type { ApiError } from './shape'

/**
 * Which book route a path is, and what a resolver's refusal is called (D2, D10).
 *
 * Moved out of `api/rest.ts` for the same reason its sibling `query.ts` was:
 * these are decisions — is this `/api/books/{id}`, or `…/cover`, or `…/file`,
 * and what does a percent-escaped segment decode to — and a decision that can
 * be a pure function of a path belongs where the suite can make it without a
 * socket. The socket keeps what genuinely needs one: the byte writer, the
 * transfer budget, the status record and the auth check, all of which write
 * headers or hold a socket open.
 *
 * **The refusal mapping lives here so `API_ERRORS` has one home.** The cover
 * route used to answer from the resolver's status with
 * `cover.status === 400 ? 'badRequest' : 'notFound'` inline in the router —
 * a status→word table with two homes, which is how the words and the
 * document's error table drift apart. The union below is *derived from the
 * resolver's own result type*, so a third refusal status in
 * `services/book-bytes.ts` is a `npm run typecheck` failure here until its
 * word is named, exactly as `BOOK_CONTENT_TYPES` is for the format union.
 *
 * The import above is `import type` and is erased at build time: this module
 * has no runtime dependency on the filesystem or the NAS, which is what keeps
 * its cases socketless.
 */

/** Only `/api/books/`-prefixed paths reach the matcher below. */
export const BOOKS_PREFIX = '/api/books/'

/**
 * The collection itself — `POST /api/books` (design D1).
 *
 * **Exactly `BOOKS_PREFIX` without its trailing slash**, which is why the
 * matcher below has never seen it: `'/api/books'.startsWith('/api/books/')` is
 * false, so a bare collection path has always fallen through to the switch's
 * uniform 404. That was right while the collection answered nothing (there was
 * no way to *create* a book over the wire), and it is the reason this is a
 * second function rather than a third `BookResource`: `BookPath` is
 * `{ id, resource }` and a collection has no id to give it. Making `id` nullable
 * for one caller would put a null in every reader of the shape to serve a case
 * that has none of a book path's properties — no id, no resource, and a body.
 *
 * Matched on the **pathname only**, never on the query: `format` and `filename`
 * are that route's parameters and not part of what it matches on.
 */
export function isBooksCollection(pathname: string): boolean {
  return pathname === '/api/books'
}

/**
 * `POST /api/ai/ask` — the relay (phone-ask D3). Matched on the pathname only,
 * like the upload; the method decides, and a `GET` or `HEAD` of this path is a
 * known path behind a method it does not answer — the uniform 404 (D11).
 */
export const ASK_ROUTE = '/api/ai/ask'

export function isAskRoute(pathname: string): boolean {
  return pathname === ASK_ROUTE
}

/**
 * The resource a book path names. `''` is the book itself; `reading` is slice
 * 1c's write and is the only one a `PUT` may reach.
 */
export type BookResource = '' | 'cover' | 'file' | 'reading'

export interface BookPath {
  id: string
  resource: BookResource
}

/** A percent-escaped path segment, or null when the escape is malformed. */
export function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment)
  } catch {
    return null
  }
}

/**
 * `/api/books/{id}`, `/api/books/{id}/cover`, `/api/books/{id}/file`,
 * `/api/books/{id}/reading`.
 *
 * A book id is opaque and never touches the filesystem — it is a cache key, and
 * a traversing one is simply not a book (404). **Only `/api/books/`-prefixed
 * paths reach here**, and a path with extra segments is not one of the four
 * shapes, so it is not this route's business (`null`, and the switch's 404).
 *
 * Which *method* each resource answers is deliberately not decided here (the
 * router's policy does that): matching a path says what a client was aiming at,
 * not whether it may have it, and `unknown path` and `known path, wrong method`
 * are the same uniform 404 on the wire (D11).
 */
export function matchBookPath(pathname: string): BookPath | null {
  if (!pathname.startsWith(BOOKS_PREFIX)) return null

  const [segment, resource = '', ...rest] = pathname.slice(BOOKS_PREFIX.length).split('/')
  if (!segment || rest.length) return null
  if (resource !== '' && resource !== 'cover' && resource !== 'file' && resource !== 'reading') {
    return null
  }

  const id = decodeSegment(segment)
  return id ? { id, resource } : null
}

/**
 * `/api/books/{id}/ask/chapters` — the phone book rung's chapter list. The
 * decoded id, else null.
 *
 * **A second matcher rather than a fifth `BookResource`**, for the reason the
 * shelf position matcher is one: `matchBookPath` refuses a path with extra
 * segments, and that refusal is what keeps `…/file/junk` a uniform 404. Exactly
 * `{id}`, `ask`, `chapters` — nothing before, between or after. The method is
 * the router's business (D11).
 */
export function matchBookChaptersPath(pathname: string): string | null {
  if (!pathname.startsWith(BOOKS_PREFIX)) return null

  const [segment, ask, chapters, ...rest] = pathname.slice(BOOKS_PREFIX.length).split('/')
  if (!segment || rest.length || ask !== 'ask' || chapters !== 'chapters') return null
  return decodeSegment(segment) || null
}

/** Only `/api/shelves/`-prefixed paths reach the membership matcher below. */
export const SHELVES_PREFIX = '/api/shelves/'

export interface ShelfBookPath {
  shelfId: string
  bookId: string
}

/**
 * `/api/shelves/{shelfId}/books/{bookId}` — the membership write (bookshelves
 * D10), and the API's first `DELETE`.
 *
 * **Only `/api/shelves/`-prefixed paths reach here**, and only the one shape: a
 * shelf segment, the literal `books`, and a book segment — nothing before,
 * between or after. Matched on the **pathname only** (the path takes no
 * parameters, so a query is nobody's business here) and deliberately not on the
 * method: matching says what a client aimed at, and the router answers a known
 * path behind a method it does not take with the same uniform 404 as a path
 * that is nothing at all (D11).
 */
export function matchShelfMembershipPath(pathname: string): ShelfBookPath | null {
  if (!pathname.startsWith(SHELVES_PREFIX)) return null

  const [shelfSegment, books, bookSegment, ...rest] = pathname
    .slice(SHELVES_PREFIX.length)
    .split('/')
  if (rest.length || books !== 'books' || !shelfSegment || !bookSegment) return null

  const shelfId = decodeSegment(shelfSegment)
  const bookId = decodeSegment(bookSegment)
  return shelfId && bookId ? { shelfId, bookId } : null
}

export interface ShelfPositionPath {
  shelfId: string
  bookId: string
}

/**
 * `/api/shelves/{shelfId}/books/{bookId}/position` — the queue write
 * (reading-queue D6), the shelf surface's second book-level route.
 *
 * **A second matcher rather than a widened membership one, because both keep
 * the same property: extra segments are not a match.** `matchShelfMembershipPath`
 * refuses anything after the book segment (`rest.length`), which is what makes
 * `…/books/{bookId}/junk` a uniform 404 rather than a half-matched path; teaching
 * it to also return a "position" resource would mean dropping that check and
 * putting a nullable resource in every reader of `ShelfBookPath` to serve one
 * path — the same argument the collection matcher above makes against a nullable
 * `id`. With two matchers, one path can never have two meanings: this one
 * answers only the five-segment shape and the membership one only the four.
 *
 * Nothing before, between or after: a missing or empty segment, a trailing
 * slash, a sixth segment, or the membership path without its trailing segment
 * are all `null`. Both ids decode through `decodeSegment`, so an id with a space
 * or a slash is still an id and a malformed escape is not this route's path.
 * Matched on the **pathname only**, and deliberately not on the method — the
 * router answers a known path behind a method it does not take with the same
 * uniform 404 as a path that is nothing at all (D11).
 */
export function matchShelfPositionPath(pathname: string): ShelfPositionPath | null {
  if (!pathname.startsWith(SHELVES_PREFIX)) return null

  const [shelfSegment, books, bookSegment, resource, ...rest] = pathname
    .slice(SHELVES_PREFIX.length)
    .split('/')
  if (rest.length || books !== 'books' || resource !== 'position') return null
  if (!shelfSegment || !bookSegment) return null

  const shelfId = decodeSegment(shelfSegment)
  const bookId = decodeSegment(bookSegment)
  return shelfId && bookId ? { shelfId, bookId } : null
}

/**
 * The statuses `resolveCoverFile` can refuse with, read off its own result
 * rather than re-typed — see the note above.
 */
export type ResolverRefusalStatus = Extract<CoverFileResult, { ok: false }>['status']

/**
 * The refusal words, exhaustively. A `Record` over the derived union means the
 * table and the resolver cannot disagree silently, and the words themselves are
 * `ApiError` keys — so `docs/rest-api.md`'s error table, the shaper and this
 * mapping are one declaration with three readers.
 */
const REFUSAL_WORDS: Record<ResolverRefusalStatus, ApiError> = {
  400: 'badRequest',
  404: 'notFound'
}

/** What a resolver's refusal is called on the wire. */
export function refusalError(status: ResolverRefusalStatus): ApiError {
  return REFUSAL_WORDS[status]
}
