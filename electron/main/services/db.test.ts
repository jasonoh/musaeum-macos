import { rmSync } from 'fs'
import { join } from 'path'
import Database from 'better-sqlite3'
import { app } from 'electron'
import { beforeEach, describe, expect, it } from 'vitest'
import migration008 from '../schema/migrations/008_read_status_at.sql?raw'
import { makeBook } from '../../../test/helpers/book'
import {
  closeDb,
  deleteBook,
  findOtherByIsbn13,
  getBook,
  getBookDeviceIdentities,
  getBooks,
  getDb,
  getUnresolvedConflictCount,
  insertBook,
  insertConflict,
  logDeviceTransfer,
  normalizeDeviceUuid,
  putBookDeviceIdentity,
  replaceAllBooks,
  searchBooks,
  setOwnedFields,
  setReadingState,
  updateBook
} from './db'

beforeEach(() => {
  closeDb()
  const dir = app.getPath('userData')
  for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
    rmSync(join(dir, f), { force: true })
  }
})

describe('sorting', () => {
  /** Three books that order differently per field. */
  function seedSortable() {
    insertBook({
      ...makeBook('a', 'Charlie'),
      author: 'Adams',
      rating: 1,
      dateAdded: '2026-01-03T00:00:00Z'
    })
    insertBook({
      ...makeBook('b', 'Alpha'),
      author: 'Carter',
      rating: 5,
      dateAdded: '2026-01-01T00:00:00Z'
    })
    insertBook({
      ...makeBook('c', 'Bravo'),
      author: 'Baker',
      rating: 3,
      dateAdded: '2026-01-02T00:00:00Z'
    })
  }

  it('defaults to title ascending', () => {
    seedSortable()
    expect(getBooks().map((b) => b.title)).toEqual(['Alpha', 'Bravo', 'Charlie'])
  })

  it.each([
    ['title', 'asc', ['Alpha', 'Bravo', 'Charlie']],
    ['title', 'desc', ['Charlie', 'Bravo', 'Alpha']],
    ['author', 'asc', ['Charlie', 'Bravo', 'Alpha']],
    ['author', 'desc', ['Alpha', 'Bravo', 'Charlie']],
    ['rating', 'desc', ['Alpha', 'Bravo', 'Charlie']],
    ['date_added', 'desc', ['Charlie', 'Bravo', 'Alpha']],
    ['date_added', 'asc', ['Alpha', 'Bravo', 'Charlie']]
  ] as const)('orders by %s %s', (field, direction, expected) => {
    seedSortable()
    expect(getBooks({ sort: { field, direction } }).map((b) => b.title)).toEqual(expected)
  })

  it('applies the direction to every key of a multi-key sort', () => {
    insertBook({ ...makeBook('a', 'Two'), seriesName: 'Expanse', seriesIndex: 2 })
    insertBook({ ...makeBook('b', 'One'), seriesName: 'Expanse', seriesIndex: 1 })
    insertBook({ ...makeBook('c', 'Solo'), seriesName: 'Amber', seriesIndex: 1 })

    const asc = getBooks({ sort: { field: 'series', direction: 'asc' } })
    expect(asc.map((b) => b.title)).toEqual(['Solo', 'One', 'Two'])
    // Descending reverses the whole ordering, not just the index within a series
    const desc = getBooks({ sort: { field: 'series', direction: 'desc' } })
    expect(desc.map((b) => b.title)).toEqual(['Two', 'One', 'Solo'])
  })

  it('falls back to title ascending for an unknown field', () => {
    seedSortable()
    const sort = { field: 'nonsense' as never, direction: 'asc' } as const
    expect(getBooks({ sort }).map((b) => b.title)).toEqual(['Alpha', 'Bravo', 'Charlie'])
  })

  it('breaks ties in a fixed order across separate calls, even after physical row order changes', () => {
    // All three tie on author, so nothing in SORT_SQL.author distinguishes
    // them; only the id tiebreak should decide the order.
    insertBook({ ...makeBook('b', 'Bravo'), author: 'Same', rating: 3 })
    insertBook({ ...makeBook('a', 'Alpha'), author: 'Same', rating: 3 })
    insertBook({ ...makeBook('c', 'Charlie'), author: 'Same', rating: 3 })

    const first = getBooks({ sort: { field: 'author', direction: 'asc' } }).map((b) => b.id)

    // Simulate a rewrite that changes physical row order without touching any
    // sort-relevant column — e.g. a re-hydrate that rewrites a row. Without an
    // explicit tiebreak, ties fall back to physical scan order, which this
    // changes; with the id tiebreak the result must not move.
    getDb().prepare('DELETE FROM books WHERE id = ?').run('b')
    insertBook({ ...makeBook('b', 'Bravo'), author: 'Same', rating: 3 })

    const second = getBooks({ sort: { field: 'author', direction: 'asc' } }).map((b) => b.id)

    expect(first).toEqual(['a', 'b', 'c'])
    expect(second).toEqual(first)
  })
})

describe('coAuthor filter', () => {
  it('finds a person whether first, later or sole author, and nothing else', () => {
    insertBook({ ...makeBook('a', 'Good Omens'), author: 'Neil Gaiman & Terry Pratchett' })
    insertBook({ ...makeBook('b', 'Mort'), author: 'Terry Pratchett' })
    insertBook({ ...makeBook('c', 'Coraline'), author: 'Neil Gaiman' })
    insertBook({ ...makeBook('d', 'Other'), author: 'Terry Pratchettson' })
    const titles = (coAuthor: string): string[] =>
      getBooks({ coAuthor, sort: { field: 'title', direction: 'asc' } }).map((b) => b.title)
    expect(titles('Terry Pratchett')).toEqual(['Good Omens', 'Mort'])
    expect(titles('Neil Gaiman')).toEqual(['Coraline', 'Good Omens'])
  })
})

describe('searchBooks ordering', () => {
  function seedMatches() {
    insertBook({ ...makeBook('a', 'Voyage Charlie'), author: 'Adams' })
    insertBook({ ...makeBook('b', 'Voyage Alpha'), author: 'Carter' })
    insertBook({ ...makeBook('c', 'Voyage Bravo'), author: 'Baker' })
  }

  it('applies the requested sort to matches', () => {
    seedMatches()
    const titles = searchBooks('Voyage', { field: 'author', direction: 'asc' }).map((b) => b.title)
    expect(titles).toEqual(['Voyage Charlie', 'Voyage Bravo', 'Voyage Alpha'])
  })

  it('returns all matches regardless of direction', () => {
    seedMatches()
    expect(
      searchBooks('Voyage', { field: 'title', direction: 'desc' }).map((b) => b.title)
    ).toEqual(['Voyage Charlie', 'Voyage Bravo', 'Voyage Alpha'])
  })

  it('sorts the whole library when the query is only punctuation', () => {
    seedMatches()
    expect(searchBooks('"', { field: 'title', direction: 'desc' }).map((b) => b.title)).toEqual([
      'Voyage Charlie',
      'Voyage Bravo',
      'Voyage Alpha'
    ])
  })

  it('keeps relevance rank when no sort is given', () => {
    seedMatches()
    expect(searchBooks('Voyage').length).toBe(3)
  })
})

describe('deleteBook', () => {
  it('deletes a book that was sent to a device, keeping the send history', () => {
    // Sending a book writes a device_history row. With the FK that used to sit
    // on device_history.book_id, that row made the book undeletable — "FOREIGN
    // KEY constraint failed" — which is the failure this pins.
    insertBook(makeBook('a', 'Fair Play'))
    logDeviceTransfer('a', 'kindle:Kindle', 'Kindle', 'azw3')

    expect(() => deleteBook('a')).not.toThrow()
    expect(getBook('a')).toBeNull()
    // The history outlives the book: it is a log of what this machine did,
    // which is also why `replaceAllBooks` keeps those rows
    expect(getDb().prepare('SELECT book_id, format_sent FROM device_history').all()).toEqual([
      { book_id: 'a', format_sent: 'azw3' }
    ])
  })

  it('deletes a book that carries unresolved conflicts', () => {
    insertBook(makeBook('b'))
    insertConflict('b', 'title', [{ source: 'google_books', value: 'Other Title' }])

    expect(() => deleteBook('b')).not.toThrow()
    expect(getUnresolvedConflictCount()).toBe(0)
  })
})

describe('findOtherByIsbn13', () => {
  it('finds the other book holding the ISBN, never the asking one', () => {
    insertBook({ ...makeBook('a', 'Fair Play'), isbn13: '9781707274123' })
    insertBook({ ...makeBook('b', 'Summary of Fair Play'), isbn13: '9781707274123' })

    expect(findOtherByIsbn13('a', '9781707274123')?.id).toBe('b')
    expect(findOtherByIsbn13('b', '9781707274123')?.id).toBe('a')
  })

  it('returns null when no other book holds it', () => {
    insertBook({ ...makeBook('a', 'Fair Play'), isbn13: '9781707274123' })

    expect(findOtherByIsbn13('a', '9781707274123')).toBeNull()
    expect(findOtherByIsbn13('a', '9780547928227')).toBeNull()
    expect(findOtherByIsbn13('missing', '9781707274123')?.id).toBe('a')
  })
})

describe('replaceAllBooks', () => {
  it('swaps the whole table: removes, updates, inserts', () => {
    insertBook(makeBook('a', 'Alpha'))
    insertBook(makeBook('b', 'Beta'))
    replaceAllBooks([makeBook('b', 'Beta Revised'), makeBook('c', 'Gamma')])
    const byId = new Map(getBooks().map((bk) => [bk.id, bk]))
    expect([...byId.keys()].sort()).toEqual(['b', 'c'])
    expect(byId.get('b')?.title).toBe('Beta Revised')
  })

  it('keeps FTS in sync through the swap', () => {
    insertBook(makeBook('a', 'Distinctive Alpha Title'))
    replaceAllBooks([makeBook('c', 'Unmistakable Gamma Title')])
    expect(searchBooks('Unmistakable').map((b) => b.id)).toEqual(['c'])
    expect(searchBooks('Distinctive')).toEqual([])
  })

  it('tolerates device_history rows for books that vanish', () => {
    insertBook(makeBook('a'))
    logDeviceTransfer('a', 'kindle-1', 'Kindle', 'epub')
    expect(() => replaceAllBooks([makeBook('c')])).not.toThrow()
    const history = getDb().prepare('SELECT book_id FROM device_history').all() as {
      book_id: string
    }[]
    expect(history).toEqual([{ book_id: 'a' }])
  })

  it('prunes conflicts for removed books and keeps the rest', () => {
    insertBook(makeBook('a'))
    insertBook(makeBook('b'))
    insertConflict('a', 'title', [{ source: 'google_books', value: 'X' }])
    insertConflict('b', 'title', [{ source: 'google_books', value: 'Y' }])
    replaceAllBooks([makeBook('b')])
    expect(getUnresolvedConflictCount()).toBe(1)
  })

  it('re-enables foreign keys afterwards', () => {
    replaceAllBooks([])
    expect(getDb().pragma('foreign_keys', { simple: true })).toBe(1)
  })
})

describe('reading state', () => {
  it('round-trips through insert and read', () => {
    const book = makeBook('rs-1')
    book.readingState = {
      position: 'epubcfi(/6/4!/2/10)',
      percent: 0.42,
      updatedAt: '2026-08-13T10:00:00Z'
    }
    insertBook(book)

    expect(getBook('rs-1')?.readingState).toEqual({
      position: 'epubcfi(/6/4!/2/10)',
      percent: 0.42,
      updatedAt: '2026-08-13T10:00:00Z'
    })
  })

  it('is null for a book that has never been opened', () => {
    insertBook(makeBook('rs-2'))
    expect(getBook('rs-2')?.readingState).toBeNull()
  })

  it('setReadingState updates in place without touching last_modified', () => {
    const book = makeBook('rs-3')
    book.lastModified = '2020-01-01T00:00:00Z'
    insertBook(book)

    setReadingState('rs-3', { position: 'p1', percent: 0.1, updatedAt: '2026-08-13T10:00:00Z' })

    const updated = getBook('rs-3')!
    expect(updated.readingState?.percent).toBe(0.1)
    // Turning a page is not a metadata edit
    expect(updated.lastModified).toBe('2020-01-01T00:00:00Z')
  })
})

describe('updateBook — sort keys follow the fields they are derived from', () => {
  it('re-derives sortTitle when a patch changes the title', () => {
    insertBook({ ...makeBook('a', 'The Bakery Attack'), sortTitle: 'Bakery Attack, The' })
    updateBook('a', { title: 'After the Quake' })
    expect(getBook('a')?.sortTitle).toBe('After the Quake')
  })

  it('re-derives authorSort when a patch changes the author', () => {
    insertBook({ ...makeBook('a'), author: 'Haruki Murakami', authorSort: 'Murakami, Haruki' })
    updateBook('a', { author: 'Ursula K. Le Guin' })
    expect(getBook('a')?.authorSort).toBe('Le Guin, Ursula K.')
  })

  it('clears authorSort when the author is cleared', () => {
    insertBook({ ...makeBook('a'), author: 'Haruki Murakami', authorSort: 'Murakami, Haruki' })
    updateBook('a', { author: null })
    expect(getBook('a')?.authorSort).toBeNull()
  })

  it('keeps a sort key the patch supplies explicitly (the editor’s custom sort title)', () => {
    insertBook(makeBook('a', 'The Road'))
    updateBook('a', { title: 'The Road', sortTitle: 'Zzz custom' })
    expect(getBook('a')?.sortTitle).toBe('Zzz custom')
  })

  it('leaves sort keys alone when the patch touches neither field', () => {
    insertBook({ ...makeBook('a', 'The Road'), sortTitle: 'Road, The' })
    updateBook('a', { publisher: 'Knopf' })
    expect(getBook('a')?.sortTitle).toBe('Road, The')
  })
})

describe('owned_fields', () => {
  it('round-trips through insertBook and getBook', () => {
    insertBook({ ...makeBook('a'), ownedFields: { author: '2026-10-11T10:00:00.000Z' } })
    expect(getBook('a')?.ownedFields).toEqual({ author: '2026-10-11T10:00:00.000Z' })
  })

  it('reads a book that never had any as an empty map', () => {
    insertBook(makeBook('a'))
    expect(getBook('a')?.ownedFields).toEqual({})
  })

  it('setOwnedFields replaces the map and bumps last_modified', () => {
    insertBook({ ...makeBook('a'), lastModified: '2020-01-01T00:00:00.000Z' })
    setOwnedFields('a', { title: '2026-10-11T10:00:00.000Z' })
    const after = getBook('a')!
    expect(after.ownedFields).toEqual({ title: '2026-10-11T10:00:00.000Z' })
    expect(Date.parse(after.lastModified!)).toBeGreaterThan(Date.parse('2020-01-01T00:00:00.000Z'))
  })

  it('survives a wholesale replace, which is what adoption does', () => {
    replaceAllBooks([{ ...makeBook('a'), ownedFields: { tags: '2026-10-11T10:00:00.000Z' } }])
    expect(getBook('a')?.ownedFields).toEqual({ tags: '2026-10-11T10:00:00.000Z' })
  })

  it('reads a corrupt column as no locks instead of throwing', () => {
    insertBook(makeBook('a'))
    getDb().prepare('UPDATE books SET owned_fields = ? WHERE id = ?').run('{not json', 'a')
    expect(getBook('a')?.ownedFields).toEqual({})
  })
})

describe('read status clock', () => {
  it('round-trips readStatusAt through the row', () => {
    insertBook({ ...makeBook('clock'), readStatusAt: '2026-10-13T09:00:00.000Z' })
    expect(getBook('clock')?.readStatusAt).toBe('2026-10-13T09:00:00.000Z')
  })
})

describe('migration 008 — the read-status clock', () => {
  it('adds the column and seeds it from the old shared clock', () => {
    const d = new Database(':memory:')
    d.exec('CREATE TABLE books (id TEXT PRIMARY KEY, reading_updated_at TEXT)')
    d.prepare('INSERT INTO books (id, reading_updated_at) VALUES (?, ?)').run(
      'opened',
      '2026-08-13T10:00:00Z'
    )
    d.prepare('INSERT INTO books (id, reading_updated_at) VALUES (?, ?)').run('never', null)

    d.exec(migration008)

    expect(d.prepare('SELECT read_status_at FROM books WHERE id = ?').get('opened')).toEqual({
      read_status_at: '2026-08-13T10:00:00Z'
    })
    expect(d.prepare('SELECT read_status_at FROM books WHERE id = ?').get('never')).toEqual({
      read_status_at: null
    })
    d.close()
  })
})

describe('book_device_identity — the send receipts (migration 010)', () => {
  const columns = (): string[] =>
    (getDb().prepare("PRAGMA table_info('book_device_identity')").all() as { name: string }[]).map(
      (c) => c.name
    )

  it('exists on a fresh database', () => {
    expect(columns()).toEqual(['book_id', 'uuid', 'source', 'recorded_at'])
  })

  it('is added to a database that stands at 009, and keeps what it held', () => {
    getDb().exec('DROP TABLE book_device_identity')
    getDb().pragma('user_version = 9')
    insertBook(makeBook('a'))
    closeDb()

    expect(getDb().pragma('user_version', { simple: true })).toBe(10)
    expect(columns()).toEqual(['book_id', 'uuid', 'source', 'recorded_at'])
    expect(getBook('a')).not.toBeNull()
  })

  it('stores the value normalized: NUL padding and whitespace trimmed, lowercased', () => {
    expect(putBookDeviceIdentity('a', ' 5F8E82E4-AAAA\u0000\u0000 ')).toBe(true)
    expect(getBookDeviceIdentities()).toEqual([{ bookId: 'a', uuid: '5f8e82e4-aaaa' }])
    expect(normalizeDeviceUuid('AB\u0000')).toBe('ab')
  })

  it('refuses an empty identity, so an empty value can never match another empty one', () => {
    for (const empty of [null, '', '   ', '\u0000\u0000']) {
      expect(putBookDeviceIdentity('a', empty)).toBe(false)
    }
    expect(getBookDeviceIdentities()).toEqual([])
  })

  it('records the same pair once, and one book may hold several identities', () => {
    putBookDeviceIdentity('a', 'u1')
    putBookDeviceIdentity('a', 'U1')
    putBookDeviceIdentity('a', 'u2')
    expect(getBookDeviceIdentities().map((r) => r.uuid)).toEqual(['u1', 'u2'])
  })

  it('deleteBook removes that book’s receipts and no one else’s', () => {
    insertBook(makeBook('a'))
    insertBook(makeBook('b'))
    putBookDeviceIdentity('a', 'u1')
    putBookDeviceIdentity('b', 'u2')

    deleteBook('a')

    expect(getBookDeviceIdentities()).toEqual([{ bookId: 'b', uuid: 'u2' }])
  })

  it('replaceAllBooks keeps every receipt, like device_history', () => {
    insertBook(makeBook('a'))
    putBookDeviceIdentity('a', 'u1')
    putBookDeviceIdentity('gone', 'u2')

    replaceAllBooks([makeBook('b')])

    expect(
      getBookDeviceIdentities()
        .map((r) => r.uuid)
        .sort()
    ).toEqual(['u1', 'u2'])
  })
})
