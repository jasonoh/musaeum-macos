import { reflowAvailable } from '@shared/book.types'
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import type { Book } from '@shared/book.types'
import { makeBook } from '../../../../test/helpers/book'
import { BOOK_CONTENT_TYPES } from '../book-bytes'
import { parseAskRequest } from './ask'
import { askBookDisclosurePayload, askBookDonePayload, askGatePayload } from './ask-book'
import { chaptersPayload } from './chapters'
import {
  API_ERRORS,
  API_VERSION,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  aiUnavailablePayload,
  askDeltaPayload,
  askDisclosurePayload,
  askDonePayload,
  askErrorPayload,
  askVerdictPayload,
  bookPayload,
  cannotReflowPayload,
  errorPayload,
  facetsPayload,
  healthPayload,
  importPayload,
  libraryPayload,
  membershipPayload,
  readingPayload,
  reflowPendingPayload,
  shelvesPayload,
  type HealthAi
} from './shape'

/**
 * The wire's shape, decided two ways at once.
 *
 * **The golden is the contract document itself.** `docs/rest-api.md` carries one
 * `json payload=<name>` block per payload, and every case below parses those
 * blocks and compares them to what the shaper actually builds from a fixture
 * book — so a field added to the shaper and not to the document (or the
 * reverse) fails here, which is exactly the drift this pair exists to catch
 * (AC19, D10). A second copy of the payloads in this file would be a third thing
 * to keep in step, and the first one to rot.
 *
 * The rest of the file decides what a document cannot: that the fields *omitted*
 * are omitted, that a book with nothing in it carries the same field list as one
 * with everything (a key that appears only sometimes is a client's crash), and
 * that the read path's imports contain no filesystem and no NAS (AC16's
 * evidence).
 */

const ID = '6f1a1f2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
const ADDED = '2026-08-13T18:04:21.000Z'
const TOUCHED = '2026-09-21T09:12:00.000Z'

/**
 * One book with every field a real row holds, and two deliberate departures
 * from the obvious fixture: `formats` is **not** in preference order (so the
 * payload's ordering is decided rather than copied), and the reading state is a
 * fraction with a CFI beside it (so the wire's omission of the CFI is visible
 * next to the member that does cross).
 */
const GOLDEN: Book = {
  ...makeBook(ID, 'Leviathan Wakes'),
  author: 'James S. A. Corey',
  authorSort: 'Corey, James S. A.',
  publisher: 'Orbit',
  publishedDate: '2011-06-15',
  language: 'en',
  description: 'Humanity has colonized the solar system — and the protomolecule is loose.',
  isbn10: '0316123266',
  isbn13: '9780316123265',
  goodreadsId: '8855321',
  openlibraryId: 'OL25167455W',
  seriesName: 'The Expanse',
  seriesIndex: 1,
  seriesTotal: 9,
  coverThumbPath: 'cover_thumb.jpg',
  coverFullPath: 'cover_full.jpg',
  formats: ['mobi', 'epub'],
  tags: ['space opera', 'science fiction'],
  rating: 5,
  dateAdded: ADDED,
  lastModified: TOUCHED,
  fileSizeBytes: 4731892,
  readStatus: 'reading',
  nasPath: 'books/Leviathan Wakes',
  readingState: {
    position: 'epubcfi(/6/14!/4/2/2[c01]/1:0)',
    percent: 0.42,
    updatedAt: TOUCHED
  }
}

/** The collision the upload's request answers by policy, for the wire's own case. */
const DUPLICATE = {
  existingBookId: 'a1b2c3d4-0000-4000-8000-000000000001',
  existingTitle: 'Leviathan Wakes',
  existingAuthor: 'James S. A. Corey',
  matchType: 'isbn' as const
}

/**
 * The app's own version, read from the one place that defines it.
 *
 * `package.json` is the single source: electron-builder names the DMG from it and
 * `app.getVersion()` answers it at runtime, so the health payload's `version` is a
 * *derived* value. The document's example has to state the same number, and the
 * deep-equality case below is what enforces it — which only works while this
 * fixture reads the version rather than restating it. Hard-coded on both sides,
 * the two literals agree with each other and with nothing else, so a release bump
 * leaves the contract advertising a version the server no longer speaks and no
 * case goes red.
 */
const APP_VERSION = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'))
  .version as string

/**
 * The shelf the goldens' book is on — **one id, on both sides of the pair**: the
 * document's blocks carry it, and the shaper is called with it, so a member the
 * two disagree about is exactly the drift AC19 exists to catch.
 */
const SHELF_ID = 'b2c3d4e5-6f70-4182-93a4-b5c6d7e8f901'
const SHELVES = [SHELF_ID]
/** The queue in the shelf list's golden — the second kind D6 puts on the wire. */
const QUEUE_ID = 'c3d4e5f6-7081-4293-a4b5-c6d7e8f90123'

/**
 * The Mac's AI state, as `healthPayload` takes it (phone-ask D3): a local model
 * the phone may reach, so the golden says what a client sees when Ask is on. The
 * document's `payload=health` block states the same five values.
 */
const AI: HealthAi = {
  available: true,
  reason: null,
  isLocal: true,
  host: 'localhost:11434',
  model: 'llama3.2'
}

/** A fixed clock for the chapters golden; the catalog fetch is stamped at the same instant, so `fetched today` holds in every timezone. */
const NOW_MS = Date.parse('2026-12-12T12:00:00Z')

/** The payloads the document must describe. Built by the shaper, never by hand. */
const PAYLOADS: Record<string, unknown> = {
  health: healthPayload({ version: APP_VERSION, books: 7100, online: true, ai: AI }),
  book: bookPayload(GOLDEN, SHELVES),
  library: libraryPayload({
    books: [GOLDEN],
    total: 1,
    limit: DEFAULT_PAGE_LIMIT,
    offset: 0,
    shelves: new Map([[ID, SHELVES]])
  }),
  facets: facetsPayload({
    authors: [{ value: 'James S. A. Corey', count: 9 }],
    series: [{ value: 'The Expanse', count: 9 }],
    tags: [{ value: 'space opera', count: 412 }],
    formats: [{ value: 'epub', count: 5324 }],
    readStatus: [{ value: 'reading', count: 1 }]
  }),
  // Slice 5's payload: the shelf list, and the reading queue's second kind. The
  // manual row's `count` and the book member's membership tell one story; the
  // queue row is the shape D6 adds, so a client written against the document
  // sees both kinds in the one golden.
  shelves: shelvesPayload([
    { id: SHELF_ID, name: 'To Read', kind: 'manual', count: 3, updatedAt: TOUCHED },
    {
      id: QUEUE_ID,
      name: 'Up Next',
      kind: 'queue',
      count: 7,
      updatedAt: '2026-11-18T14:36:03.570Z'
    }
  ]),
  // The membership write's answer — the book, wrapped like every other write's
  membership: membershipPayload({ book: GOLDEN, shelves: SHELVES }),
  // Slice 1c's answer: the one write's payload. Its `book` member is the same
  // `bookPayload`, so the goldens prove the two routes describe a book alike.
  reading: readingPayload({ applied: true, book: GOLDEN, shelves: SHELVES }),
  // Slice 2's answer: the second write, whose `book` member is that same shaper
  // again — three routes, one book shape. The document's block carries a
  // *non-null* `duplicate` so every member of the collision reaches the contract
  // a client is written against; `null` is the ordinary case and the case below
  // decides it.
  import: importPayload({ book: GOLDEN, duplicate: DUPLICATE, shelves: SHELVES }),
  // The ask route's five stream events (phone-ask D3). Built by the shapers the
  // socket frames into `event:`/`data:` lines, so the *event* both sides agree
  // on is the payload in the document, field for field.
  'ask-disclosure': askDisclosurePayload({
    text: 'Sends: title, author, section “Chapter 4”, position (42%), your question → http://localhost:11434/v1 · llama3.2',
    members: ['title', 'author', 'section', 'position', 'question'],
    rung: 'pointer',
    windowed: false,
    truncated: [],
    host: 'localhost:11434',
    isLocal: true,
    model: 'llama3.2'
  }),
  'ask-verdict': askVerdictPayload('weak'),
  'ask-delta': askDeltaPayload('That passage is'),
  'ask-done': askDonePayload('stop'),
  'ask-error': askErrorPayload(
    'Nothing is listening at http://localhost:11434/v1 — is your local model server running?'
  ),
  // The book rung's three additions (slice 3b): the `gate` event, the disclosure's
  // `book` member and the `done` event's `usage`. Fixed inputs, so each golden is
  // a pure function of the shapers the socket frames.
  'ask-gate': askGatePayload(
    {
      kind: 'approve',
      firstUsd: 0.31,
      perFollowUpUsd: 0.04,
      suggestedBudget: 0.5,
      minimumBudget: 0.31
    },
    { spent: 0, budget: 0, estimated: false, freeSendUsed: false }
  ),
  'ask-disclosure-book': askBookDisclosurePayload(
    askDisclosurePayload({
      text: 'Sends: title, author, section “Chapter 4”, position (42%), your question, 2 chapters (~18k tokens) → https://openrouter.ai/api/v1 · openai/gpt-4o',
      members: ['title', 'author', 'section', 'position', 'question', 'book'],
      rung: 'book',
      windowed: false,
      truncated: [],
      host: 'openrouter.ai',
      isLocal: false,
      model: 'openai/gpt-4o'
    }),
    { chapters: 2, tokens: 18400, estimateUsd: 0.0473 }
  ),
  'ask-done-book': askBookDonePayload('stop', { costUsd: 0.0473, estimated: false }),
  // The phone book rung's chapter list (slice 3a). A fixed three-document book
  // with a two-entry TOC (so `Front matter` is in the golden) and the figures
  // the OpenRouter catalog would give a hosted model, on a fixed clock.
  'ask-chapters': chaptersPayload({
    sections: {
      sections: [
        { href: 'OEBPS/cover.xhtml', text: 'Moby-Dick; or, The Whale. Herman Melville.' },
        {
          href: 'OEBPS/ch01.xhtml',
          text: 'Call me Ishmael. Some years ago, never mind how long precisely.'
        },
        { href: 'OEBPS/ch02.xhtml', text: 'I stuffed a shirt or two into my old carpet-bag.' }
      ],
      toc: [
        { label: 'Loomings', href: 'OEBPS/ch01.xhtml#loomings', depth: 0 },
        { label: 'The Carpet-Bag', href: 'OEBPS/ch02.xhtml', depth: 0 }
      ]
    },
    model: 'openai/gpt-4o',
    figures: {
      contextWindow: 128000,
      inputPerMTok: 2.5,
      outputPerMTok: 10,
      cachedInputPerMTok: 1.25,
      source: 'catalog',
      catalogFetchedAt: NOW_MS,
      candidates: [],
      localHint: null,
      overridden: [],
      catalogFailed: false
    },
    isLocal: false,
    thresholdUsd: 0.5,
    now: NOW_MS
  }),
  error: errorPayload('notFound')
}

const DOC = readFileSync(join(process.cwd(), 'docs', 'rest-api.md'), 'utf8')

/** Every `json payload=<name>` block in the contract document, parsed. */
function docPayloads(): Map<string, unknown> {
  const found = new Map<string, unknown>()
  for (const [, name, body] of DOC.matchAll(/```json payload=([a-z-]+)\n([\s\S]*?)\n```/g)) {
    found.set(name!, JSON.parse(body!))
  }
  return found
}

/**
 * The ask route's request examples (`json request=ask`, `json request=ask-book`),
 * by name, parsed afresh on every call. `request=ask` is the pointer/passage
 * example the phone's contract test vendors under its own name: it keeps that
 * shape, and the book rung's body is a second example.
 */
function askExamples(): Map<string, Record<string, unknown>> {
  const found = new Map<string, Record<string, unknown>>()
  for (const [, name, body] of DOC.matchAll(/```json request=(ask[a-z-]*)\n([\s\S]*?)\n```/g)) {
    found.set(name!, JSON.parse(body!) as Record<string, unknown>)
  }
  if (!found.has('ask')) throw new Error('docs/rest-api.md has no `json request=ask` block')
  if (!found.has('ask-book'))
    throw new Error('docs/rest-api.md has no `json request=ask-book` block')
  return found
}

/** The union of every example's leaf paths, sorted: what the request table must name. */
function askExampleMembers(): string[] {
  return [...new Set([...askExamples().values()].flatMap((e) => keyPaths(e)))].sort()
}

/**
 * The members the ask route's request table names, dotted and sorted: the first
 * table after the request example whose header cell is `Member`, one backticked
 * name per row.
 */
function askTableMembers(): string[] {
  const after = DOC.slice(DOC.indexOf('```json request=ask'))
  const table = after.match(/\n\| Member +\|[^\n]*\n\| -+ \|[^\n]*\n((?:\|[^\n]*\n)+)/)
  if (!table) throw new Error('docs/rest-api.md has no member table after the ask request example')
  return table[1]!
    .trimEnd()
    .split('\n')
    .map((row) => {
      const name = row.match(/^\| `([^`]+)` +\|/)
      if (!name) throw new Error(`a member row without a backticked name: ${row.slice(0, 60)}`)
      return name[1]!
    })
    .sort()
}

/** Every object key in a value, dotted — the field list, however nested. */
function keyPaths(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) {
    if (!prefix) return []
    // An empty array is still a field that is present, and a client decodes it
    // unconditionally — so the *path* is a key even when nothing is in it.
    if (!value.length) return [prefix]
    return [...new Set(value.flatMap((item) => keyPaths(item, prefix)))]
  }
  if (value === null || typeof value !== 'object') return prefix ? [prefix] : []
  return [
    ...new Set(
      Object.entries(value).flatMap(([key, inner]) =>
        keyPaths(inner, prefix ? `${prefix}.${key}` : key)
      )
    )
  ]
}

describe('the contract document and the goldens (AC19)', () => {
  it('describes every payload, and only payloads the shaper builds', () => {
    expect([...docPayloads().keys()].sort()).toEqual(Object.keys(PAYLOADS).sort())
  })

  it.each(Object.keys(PAYLOADS))('matches the document field for field: %s', (name) => {
    // Deep equality rather than a key-set comparison: the document's example is
    // the golden, so a changed type, a renamed field or a dropped value all fail
    expect(docPayloads().get(name)).toEqual(PAYLOADS[name])
  })

  it('names every route this surface matches, with the paths a client types', () => {
    for (const path of [
      '/api/health',
      '/api/library',
      '/api/library/facets',
      '/api/shelves',
      '/api/books/{id}',
      '/api/books/{id}/cover',
      '/api/books/{id}/file',
      '/api/books/{id}/reading',
      '/api/books/{id}/ask/chapters'
    ]) {
      expect(DOC).toContain(path)
    }
    // Slice 2's route: the collection itself, which is a path a client POSTs to
    // rather than one with an `{id}` in it. Asserted separately because it is a
    // *prefix* of every other book path, so `toContain` would find it in them and
    // the loop above would pass without the document naming it at all.
    expect(DOC).toContain('POST /api/books?format=')
    // Slice 5's membership writes, asserted in the method+path form for the same
    // reason: the read route's own path is a prefix of it
    expect(DOC).toContain('/api/shelves/{id}/books/{bookId}')
    // The reading queue's write (slice 3): a book's place in a queue. Asserted
    // separately for the same prefix reason — the membership path is a prefix of
    // this one, so `toContain` would find it inside the older route's name.
    expect(DOC).toContain('/api/shelves/{id}/books/{bookId}/position')
  })

  it('names every refusal word, every media type and the page bounds', () => {
    for (const word of Object.values(API_ERRORS)) expect(DOC).toContain(word)
    for (const type of Object.values(BOOK_CONTENT_TYPES)) expect(DOC).toContain(type)
    expect(DOC).toContain(String(DEFAULT_PAGE_LIMIT))
    expect(DOC).toContain(String(MAX_PAGE_LIMIT))
  })

  it('names the reflow words where a client looks for them (slice 4)', () => {
    // Scoped to the section or table row that owns each word, so a word that
    // survives only in the changelog-style header paragraph does not pass.
    const section = DOC.split(/^#### `format=reflow`$/m)[1]?.split(/^#{1,4} /m)[0] ?? ''
    expect(DOC).toContain('#### `format=reflow`')
    expect(DOC).toContain('GET /api/books/{id}/file?format=reflow')
    expect(section).toContain('**422**')
    expect(section).toContain(`"error": "${API_ERRORS.cannotReflow}"`)
    expect(section).toContain('reflow.available')

    const row = DOC.split('\n').find((l) => l.includes(`\`${API_ERRORS.cannotReflow}\``)) ?? ''
    expect(row).toMatch(/^\| 422\s+\|/)

    // The payload side: the member is documented as a field of the book payload
    expect(DOC).toMatch(/- \*\*`reflow`\*\* says whether/)
    expect(DOC).toContain('"reflow": {')
  })

  it('states the HTTP method policy instead of leaving HEAD unstated', () => {
    // 1a's health route matched GET only, so a URLSession probe — HEAD — met a
    // 404 where the connect check belongs. Whatever the policy is, the document
    // has to say it, which is what this asserts.
    expect(DOC).toMatch(/HEAD/)
    expect(DOC).toMatch(/GET-only/)
  })
})

describe('the chapters route in the document (phone book 3a)', () => {
  it('has its own section, says GET-only, and says what a 404 no text is', () => {
    const section =
      DOC.split(/^### `GET \/api\/books\/\{id\}\/ask\/chapters`$/m)[1]?.split(/^#{1,3} /m)[0] ?? ''
    expect(section).not.toBe('')
    expect(section).toContain('payload=ask-chapters')
    expect(section).toContain(`"error": "${API_ERRORS.noText}"`)
    expect(DOC).toMatch(/`GET \/api\/books\/\{id\}\/ask\/chapters` is \*\*GET-only\*\*/)
    const row =
      DOC.split('\n').find((l) => l.includes(`\`${API_ERRORS.noText}\``) && /^\| 404/.test(l)) ?? ''
    expect(row).not.toBe('')
  })
})

describe('the health payload', () => {
  it('carries the contract version the client checks (D12)', () => {
    expect(API_VERSION).toBe(1)
    expect(healthPayload({ version: 'x', books: 0, online: false, ai: AI }).apiVersion).toBe(
      API_VERSION
    )
  })

  it('maps the share to exactly two words, and counts what it is given', () => {
    expect(healthPayload({ version: '1.2.3', books: 7100, online: true, ai: AI })).toEqual({
      apiVersion: 1,
      version: '1.2.3',
      books: 7100,
      library: 'online',
      ai: AI
    })
    expect(healthPayload({ version: '1.2.3', books: 3, online: false, ai: AI }).library).toBe(
      'offline'
    )
  })
})

describe('the reading payload — the answer to the one write (AC19)', () => {
  it('carries a boolean and the book itself, never a bare status', () => {
    const applied = readingPayload({ applied: true, book: GOLDEN, shelves: [] })
    const refused = readingPayload({ applied: false, book: GOLDEN, shelves: [] })

    expect(applied.applied).toBe(true)
    expect(refused.applied).toBe(false)
    // The book is the same shaper the detail route answers with, so the write
    // and the read that follows it cannot describe one book two ways
    expect(applied.book).toEqual(bookPayload(GOLDEN, []))
  })

  it('keeps the same field list for a refusal, so decoding is unconditional', () => {
    // D6: a refused report answers the *current* state with `applied: false` —
    // the same members with different values, which is what lets a client read
    // the answer before it knows whether the write happened
    // …and the field list does not depend on the member's *value* either: an
    // empty array and a full one shape the same payload
    const refused = readingPayload({ applied: false, book: GOLDEN, shelves: SHELVES })
    const applied = readingPayload({ applied: true, book: GOLDEN, shelves: [] })
    expect(keyPaths(refused).sort()).toEqual(keyPaths(applied).sort())
  })
})

describe('the import payload — the answer to the second write (D6)', () => {
  it('carries the book and the collision, and nothing else', () => {
    const payload = importPayload({ book: GOLDEN, duplicate: DUPLICATE, shelves: SHELVES })

    // The container, whole: "a `book` and a `duplicate`" asserted member by
    // member would pass while a third key was written beside them
    expect(Object.keys(payload).sort()).toEqual(['book', 'duplicate'])
    // The book is the same shaper the detail route answers with (four routes,
    // one book shape), and the collision crosses field for field
    expect(payload.book).toEqual(bookPayload(GOLDEN, SHELVES))
    expect(payload.duplicate).toEqual(DUPLICATE)
  })

  it('carries a null collision when the import found none — the ordinary case', () => {
    // A book that arrived a moment ago is on no shelf; the member is still
    // present, because the field list is the contract
    const payload = importPayload({ book: GOLDEN, duplicate: null, shelves: [] })

    expect(payload.duplicate).toBeNull()
    expect(payload.book.shelves).toEqual([])
  })
})

describe('what the wire does not carry (D10)', () => {
  const FORBIDDEN = [
    'nasPath',
    'sortTitle',
    'authorSort',
    'coverThumbPath',
    'coverFullPath',
    'position'
  ]

  const mentions = (keys: string[]): string[] =>
    keys.filter((key) => FORBIDDEN.some((name) => key === name || key.endsWith(`.${name}`)))

  it('omits the derived sort keys, the library path and the CFI', () => {
    expect(mentions(keyPaths(PAYLOADS.book))).toEqual([])
    // …and the write's answer, whose `book` member is the same shaper: a CFI
    // that reached the wire through this route would be just as unusable (D5)
    expect(mentions(keyPaths(PAYLOADS.reading))).toEqual([])
    // The document is the other half of the same claim: a field it names that
    // the shaper does not build would pass the parity case above and still be a
    // field a client would look for and never find.
    const docKeys = [...docPayloads().values()].flatMap((payload) => keyPaths(payload))
    expect(mentions(docKeys)).toEqual([])
  })

  it('reports formats in preference order, not the row order', () => {
    // invariant 3: the row's array is whatever the writing source left
    expect((PAYLOADS.book as { formats: string[] }).formats).toEqual(['epub', 'mobi'])
    expect(GOLDEN.formats).toEqual(['mobi', 'epub'])
  })

  it('carries the cover as two booleans and the row clock, not as filenames', () => {
    expect((PAYLOADS.book as { cover: unknown }).cover).toEqual({
      thumb: true,
      full: true,
      version: TOUCHED
    })

    const noCover = bookPayload({ ...makeBook('bare'), lastModified: null }, [])
    expect(noCover.cover).toEqual({ thumb: false, full: false, version: null })
  })

  it('keeps the same field list for a book with nothing in it', () => {
    // A field present only on some books is the shape a client reads as
    // undefined and crashes on; the field list is the contract, so it is
    // identical for an empty row.
    const empty = bookPayload(makeBook('empty'), [])
    expect(keyPaths(empty).sort()).toEqual(keyPaths(PAYLOADS.book).sort())
    // …and the never-opened distinction survives as nulls rather than as zeros
    expect(empty.reading).toEqual({ status: 'unread', percent: null, updatedAt: null })
  })

  it('carries a co-authored book as one joined author string, with the same field list (AC24)', () => {
    // `author` stays the one string (2026-12-10 design, D11); `authorNames` is
    // the same string as `coAuthor` reads it, so a client never splits it itself
    const co = bookPayload(
      {
        ...makeBook('co'),
        author: 'Neil Gaiman & Terry Pratchett',
        authorSort: 'Gaiman, Neil & Pratchett, Terry'
      },
      []
    )
    expect(co.author).toBe('Neil Gaiman & Terry Pratchett')
    expect(co.authorNames).toEqual(['Neil Gaiman', 'Terry Pratchett'])
    expect(bookPayload({ ...makeBook('none'), author: null }, []).authorNames).toEqual([])
    expect(keyPaths(co).sort()).toEqual(keyPaths(PAYLOADS.book).sort())
  })
})

describe('the read path does not touch the NAS (AC16)', () => {
  it('is evidenced by its imports: no filesystem, no nas-manager', () => {
    // D9's decision is that list, detail and search answer from SQLite and never
    // touch the share. This module is where those payloads are built, so its
    // import list is the evidence — asserted as the whole list, not as a
    // negative, because a new import is what the claim is about.
    const source = readFileSync(
      join(process.cwd(), 'electron', 'main', 'services', 'api', 'shape.ts'),
      'utf8'
    )
    const imports = source.split('\n').filter((line) => line.startsWith('import '))

    expect(imports).toEqual([
      "import type { Book, DuplicateContext, LibraryFacets, ReadStatus } from '@shared/book.types'",
      "import { orderedFormats, reflowAvailable, splitAuthors } from '@shared/book.types'"
    ])
  })
})

describe('the shelves member, on every book payload (bookshelves D10)', () => {
  it('is always present, [] on a book no shelf holds, with the same field list', () => {
    const bare = bookPayload(makeBook('bare'), [])
    expect(bare.shelves).toEqual([])
    // A key that appears only sometimes is a client's crash: the field list is
    // identical whether the book is on three shelves or none
    expect(keyPaths(bare).sort()).toEqual(keyPaths(PAYLOADS.book).sort())
  })

  it('fills a page from one map, and [] for an id the map does not hold', () => {
    const page = libraryPayload({
      books: [GOLDEN, makeBook('other')],
      total: 2,
      limit: DEFAULT_PAGE_LIMIT,
      offset: 0,
      shelves: new Map([[ID, SHELVES]])
    })

    expect(page.books[0]!.shelves).toEqual(SHELVES)
    expect(page.books[1]!.shelves).toEqual([])
  })

  it('is on every write answer too — reading, import and the membership toggle', () => {
    expect(readingPayload({ applied: false, book: GOLDEN, shelves: SHELVES }).book.shelves).toEqual(
      SHELVES
    )
    expect(importPayload({ book: GOLDEN, duplicate: null, shelves: [] }).book.shelves).toEqual([])
    expect(membershipPayload({ book: GOLDEN, shelves: SHELVES }).book.shelves).toEqual(SHELVES)
    // The membership answer's container is `{book}` and nothing else — the same
    // member the other two writes carry the book in
    expect(Object.keys(membershipPayload({ book: GOLDEN, shelves: [] }))).toEqual(['book'])
  })
})

describe('the shelves payload (slice 5)', () => {
  it('carries the five members and nothing else', () => {
    const row = {
      id: SHELF_ID,
      name: 'To Read',
      kind: 'manual' as const,
      count: 3,
      updatedAt: TOUCHED
    }
    expect(shelvesPayload([row])).toEqual({ shelves: [row] })
    expect(Object.keys(PAYLOADS.shelves as object)).toEqual(['shelves'])
  })
})

describe('reflow on the wire (D1, D8)', () => {
  it('reflow is available for a PDF with no EPUB, and for nothing else (D1)', () => {
    expect(reflowAvailable({ formats: ['pdf'] })).toBe(true)
    expect(reflowAvailable({ formats: ['mobi', 'pdf'] })).toBe(true) // the paper shelf
    expect(reflowAvailable({ formats: ['pdf', 'epub'] })).toBe(false) // order is irrelevant
    expect(reflowAvailable({ formats: ['epub'] })).toBe(false)
    expect(reflowAvailable({ formats: ['mobi'] })).toBe(false)
    expect(reflowAvailable({ formats: [] })).toBe(false)
  })

  it('the book payload reports reflow without touching formats', () => {
    const pdfOnly = bookPayload({ ...GOLDEN, formats: ['pdf'] }, [])
    expect(pdfOnly.reflow).toEqual({ available: true })
    expect(pdfOnly.formats).toEqual(['pdf']) // never a synthetic 'epub'
    expect(bookPayload(GOLDEN, []).reflow).toEqual({ available: false })
  })

  it('the pending and refusal bodies are exactly their documented members', () => {
    expect(reflowPendingPayload({ phase: 'layout', completed: 12, total: 24 })).toEqual({
      phase: 'layout',
      completed: 12,
      total: 24
    })
    expect(cannotReflowPayload('no page carries a text layer')).toEqual({
      error: 'cannot reflow',
      reason: 'no page carries a text layer'
    })
  })
})

/**
 * The ask route's half of the contract (phone-ask D3, D7). What a payload case
 * above cannot decide is the *prose*: that the document names the route, the new
 * refusal word and the heartbeat where a client looks, and that its request
 * example is one the parser actually accepts — an example that had drifted from
 * `parseAskRequest` would be a client written against a request this route
 * refuses.
 */
describe('the ask route on the wire (phone-ask D3, D7)', () => {
  it('names the route, the new refusal and the heartbeat where a client looks', () => {
    expect(DOC).toContain('POST /api/ai/ask')
    expect(DOC).toContain(`\`${API_ERRORS.aiUnavailable}\``)
    expect(DOC).toContain(': ping')
    expect(DOC).toContain('text/event-stream')
  })

  it("the document's request examples are requests the parser accepts", () => {
    for (const example of askExamples().values()) expect(parseAskRequest(example).ok).toBe(true)
  })

  it("the request table names every member the documents' examples carry, and only those", () => {
    expect(askTableMembers()).toEqual(askExampleMembers())
  })

  it('every member the request table names is one the parser reads', () => {
    // The parser ignores members it does not know (so the contract can grow
    // without a version bump), which is exactly why "the example parses" cannot
    // see a member the document promises and the parser drops. An object is the
    // wrong type for every member, so a member the parser reads refuses it.
    const unread = askTableMembers().filter((member) => {
      // The book example carries every member the table names, `book.*` included.
      const body = structuredClone(askExamples().get('ask-book')!)
      const path = member.split('.')
      let target = body
      for (const key of path.slice(0, -1)) target = target[key] as Record<string, unknown>
      target[path.at(-1)!] = { notA: 'value' }
      return parseAskRequest(body).ok
    })
    expect(unread).toEqual([])
  })

  it('the parser reads no member the request table does not name', () => {
    // The book example is the one that carries every member the parser reads.
    const parsed = parseAskRequest(askExamples().get('ask-book'))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(keyPaths(parsed.request).sort()).toEqual(askTableMembers())
  })

  it("the old done event still carries exactly its reason; usage is the book rung's alone", () => {
    expect(Object.keys(PAYLOADS['ask-done'] as object)).toEqual(['reason'])
    expect(Object.keys(PAYLOADS['ask-done-book'] as object)).toEqual(['reason', 'usage'])
  })

  it('carries the ai member on health with the same field list whether or not it is available', () => {
    const off = healthPayload({
      version: 'x',
      books: 0,
      online: false,
      ai: {
        available: false,
        reason: 'No model set — add one in Settings.',
        isLocal: true,
        host: 'localhost:11434',
        model: null
      }
    })
    expect(keyPaths(off).sort()).toEqual(keyPaths(PAYLOADS.health).sort())
  })

  it('builds the 503 body with a reason, the way 422 does', () => {
    expect(aiUnavailablePayload('No model set')).toEqual({
      error: 'ai unavailable',
      reason: 'No model set'
    })
  })

  it('discloses nothing beyond the named members', () => {
    // The disclosure is the one payload whose *members* are a promise to the
    // person reading the phone: every field is a thing that leaves the Mac, and
    // an extra key here would be a field the sentence above does not account for.
    expect(Object.keys(PAYLOADS['ask-disclosure'] as object).sort()).toEqual(
      ['endpoint', 'members', 'model', 'rung', 'text', 'truncated', 'windowed'].sort()
    )
    expect(
      Object.keys((PAYLOADS['ask-disclosure'] as { endpoint: object }).endpoint).sort()
    ).toEqual(['host', 'isLocal'])
  })
})
