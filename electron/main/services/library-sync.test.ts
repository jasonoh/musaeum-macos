import { mkdtempSync, rmSync } from 'fs'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Book } from '@shared/book.types'
import type { ManualShelfEntry, ShelvesFile } from '@shared/shelf.types'
import { makeBook } from '../../../test/helpers/book'
import * as catalog from './catalog'
import { readCatalog, writeCatalog } from './catalog'
import {
  closeDb,
  getBook,
  getBooks,
  getConflictQueue,
  insertBook,
  insertConflict,
  updateBook
} from './db'
import { subscribe } from './events'
import * as librarySync from './library-sync'
import * as nas from './nas-manager'
import { noteStatusChange } from './reading-state'
import * as shelves from './shelves'
import { readShelvesFile, shelvesPath, writeShelvesFile } from './shelves-file'

let root: string

beforeEach(async () => {
  closeDb()
  const dir = app.getPath('userData')
  for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
    rmSync(join(dir, f), { force: true })
  }
  librarySync.resetForTests()
  root = mkdtempSync(join(tmpdir(), 'musaeum-sync-'))
  await nas.setLibraryRoot(root) // temp dir exists → state becomes 'connected'
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/**
 * A folder under books/ for each id: a Refresh lists books/ and drops a catalog
 * entry whose folder is gone, so a case that writes a catalog and means the book
 * to stay has to give it somewhere to live.
 */
async function bookFolders(...ids: string[]): Promise<void> {
  for (const id of ids) await fs.mkdir(join(root, 'books', id), { recursive: true })
}

describe('a book’s notes are not the catalog’s business (annotations D1, AC9)', () => {
  it('leaves annotations.json byte-identical through an adoption and a rebuild', async () => {
    const dir = join(root, 'books', 'a')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(join(dir, 'metadata.json'), JSON.stringify({ id: 'a', title: 'A' }), 'utf8')
    const text = `${JSON.stringify({ version: 1, book_id: 'a', annotations: [] }, null, 2)}\n`
    await fs.writeFile(join(dir, 'annotations.json'), text, 'utf8')

    await librarySync.syncOnConnect()
    await librarySync.flushForTests()
    expect(await fs.readFile(join(dir, 'annotations.json'), 'utf8')).toBe(text)

    // The rebuild is the walk that reads every book folder, so it is the path that could
    // plausibly learn about this file — and the one the design says must not.
    const outcome = await librarySync.rebuildCatalog()
    expect(outcome.books).toBe(1)

    const catalog = await fs.readFile(join(root, 'catalog.json'), 'utf8')
    expect(JSON.parse(catalog).books.map((b: { id: string }) => b.id)).toEqual(['a'])
    // Over the serialized whole, not the field one suspects: the notes are nowhere in it,
    // which is the whole reason they are not a member of the record the catalog mirrors (D1).
    expect(catalog).not.toContain('annotations')
    expect(await fs.readFile(join(dir, 'annotations.json'), 'utf8')).toBe(text)
  })
})

describe('resetForTests and the pending-write chain', () => {
  it('resetForTests drops a write a previous case left in flight', async () => {
    let release!: () => void
    const stuck = new Promise<void>((resolve) => (release = resolve))
    const write = vi.spyOn(catalog, 'upsertIntoCatalog').mockReturnValue(stuck)
    try {
      librarySync.upsertCatalog([makeBook('a')])
      librarySync.resetForTests()

      const outcome = await Promise.race([
        librarySync.flushForTests().then(() => 'flushed'),
        new Promise((resolve) => setTimeout(() => resolve('waited on the old write'), 200))
      ])
      expect(outcome).toBe('flushed')
    } finally {
      release()
      write.mockRestore()
      await librarySync.flushForTests()
    }
  })
})

describe('syncOnConnect', () => {
  it('adopts an existing catalog into the local cache', async () => {
    await writeCatalog(root, [makeBook('a'), makeBook('b')])
    await librarySync.syncOnConnect()
    expect(
      getBooks()
        .map((b) => b.id)
        .sort()
    ).toEqual(['a', 'b'])
  })

  it('bootstraps the catalog from a non-empty local cache when missing', async () => {
    insertBook(makeBook('local-1'))
    await librarySync.syncOnConnect()
    const cat = await readCatalog(root)
    expect(cat?.books.map((b) => b.id)).toEqual(['local-1'])
  })

  it('runs once per root per session', async () => {
    await writeCatalog(root, [makeBook('a')])
    await librarySync.syncOnConnect()
    insertBook(makeBook('locally-added'))
    await librarySync.syncOnConnect() // must not re-apply and wipe the new book
    expect(getBooks().length).toBe(2)
  })

  it('does not apply after skipRoot', async () => {
    await writeCatalog(root, [makeBook('a')])
    librarySync.skipRoot(root)
    await librarySync.syncOnConnect()
    expect(getBooks()).toEqual([])
  })

  it('never bootstraps over a corrupt catalog, and never replaces the local cache', async () => {
    await fs.writeFile(join(root, 'catalog.json'), 'not json{', 'utf8')
    const before = await fs.readFile(join(root, 'catalog.json'), 'utf8')
    insertBook(makeBook('local-1'))
    await librarySync.syncOnConnect()
    const after = await fs.readFile(join(root, 'catalog.json'), 'utf8')
    expect(after).toBe(before)
    expect(getBooks().map((b) => b.id)).toEqual(['local-1'])
  })

  it('preserves a local reading position that is newer than the catalog', async () => {
    const local = makeBook('rs-sync-newer')
    local.readingState = { position: 'cfi-local', percent: 0.5, updatedAt: '2026-08-13T12:00:00Z' }
    insertBook(local)

    const incoming = makeBook('rs-sync-newer')
    incoming.readingState = {
      position: 'cfi-stale',
      percent: 0.2,
      updatedAt: '2026-08-13T10:00:00Z'
    }
    await writeCatalog(root, [incoming])

    await librarySync.syncOnConnect()
    await librarySync.flushForTests()

    expect(getBook('rs-sync-newer')?.readingState).toEqual(local.readingState)
  })

  /**
   * The reported bug: three books marked Reading, two un-marked to Unread from
   * the detail panel, and all three Reading again after a restart. Two of the
   * three stores had the user's value — SQLite and the canonical
   * `metadata.json` — and the derived `catalog.json` still had the old one, so
   * adoption took the catalog's `read_status` (which this reconcile never
   * carried) and reverted the decision.
   */
  describe('a read status the user set', () => {
    /** A book the app had marked Reading, as the user's three were. */
    function readingBook(id: string): Book {
      const book = makeBook(id)
      book.readStatus = 'reading'
      book.readingState = {
        position: 'cfi-local',
        percent: 0.06,
        updatedAt: '2026-08-13T10:00:00Z'
      }
      insertBook(book)
      return book
    }

    /** The user's own decision: the write, then the clock that orders it. */
    function decideUnread(id: string, bookmark: Book): void {
      updateBook(id, { readStatus: 'unread' })
      noteStatusChange(id, { readStatus: 'unread' }, bookmark)
    }

    it('survives adoption of a catalog whose reading event is older', async () => {
      const local = readingBook('rs-manual')
      decideUnread('rs-manual', local)

      const incoming = makeBook('rs-manual')
      incoming.readStatus = 'reading'
      incoming.readingState = { ...local.readingState! }
      await writeCatalog(root, [incoming])

      await librarySync.syncOnConnect()

      expect(getBook('rs-manual')?.readStatus).toBe('unread')
      // …and the position the catalog was right about is still the catalog's
      expect(getBook('rs-manual')?.readingState?.position).toBe('cfi-local')
    })

    it('is pushed back to the catalog, so the next launch agrees', async () => {
      const local = readingBook('rs-manual-push')
      decideUnread('rs-manual-push', local)

      const incoming = makeBook('rs-manual-push')
      incoming.readStatus = 'reading'
      incoming.readingState = { ...local.readingState! }
      await writeCatalog(root, [incoming])

      await librarySync.syncOnConnect()
      await librarySync.flushForTests()

      const entry = (await readCatalog(root))?.books.find((b) => b.id === 'rs-manual-push')
      expect(entry?.readStatus).toBe('unread')
    })

    it('still loses to a reading event the catalog recorded later', async () => {
      const local = readingBook('rs-manual-later')
      decideUnread('rs-manual-later', local)

      // Another machine read further in it after the decision — the reading
      // event carries the status clock too, so both the position and the status
      // are the catalog's
      const incoming = makeBook('rs-manual-later')
      incoming.readStatus = 'reading'
      incoming.readStatusAt = '2099-01-01T00:00:00Z'
      incoming.readingState = {
        position: 'cfi-elsewhere',
        percent: 0.4,
        updatedAt: '2099-01-01T00:00:00Z'
      }
      await writeCatalog(root, [incoming])

      await librarySync.syncOnConnect()

      expect(getBook('rs-manual-later')?.readStatus).toBe('reading')
      expect(getBook('rs-manual-later')?.readingState?.position).toBe('cfi-elsewhere')
    })

    /** AC8 — a status decision here and a newer position from the catalog both survive. */
    it('keeps this machine’s status and takes the catalog’s newer position', async () => {
      const local = makeBook('rs-both')
      local.readStatus = 'unread'
      local.readStatusAt = '2026-08-13T12:00:00Z' // the decision
      local.readingState = { position: 'cfi-old', percent: 0.1, updatedAt: '2026-08-13T09:00:00Z' }
      insertBook(local)

      const incoming = makeBook('rs-both')
      incoming.readStatus = 'reading'
      incoming.readStatusAt = '2026-08-13T11:00:00Z' // older than the decision
      incoming.readingState = {
        position: 'cfi-new',
        percent: 0.4,
        updatedAt: '2026-08-13T11:00:00Z'
      }
      await writeCatalog(root, [incoming])

      await librarySync.syncOnConnect()
      await librarySync.flushForTests()

      expect(getBook('rs-both')?.readStatus).toBe('unread') // local status clock newer
      expect(getBook('rs-both')?.readingState?.position).toBe('cfi-new') // catalog position clock newer
    })

    /** AC9 — a newer catalog status beats an older local one. */
    it('takes a status the catalog recorded later than this machine’s', async () => {
      const local = makeBook('rs-cat-status')
      local.readStatus = 'unread'
      local.readStatusAt = '2026-08-13T09:00:00Z'
      insertBook(local)

      const incoming = makeBook('rs-cat-status')
      incoming.readStatus = 'read'
      incoming.readStatusAt = '2026-08-13T12:00:00Z'
      await writeCatalog(root, [incoming])

      await librarySync.syncOnConnect()

      expect(getBook('rs-cat-status')?.readStatus).toBe('read')
    })

    it('keeps the incoming status on a differently-spelled tie of instants', async () => {
      const local = makeBook('rs-status-tie')
      local.readStatus = 'read'
      local.readStatusAt = '2026-08-13T12:00:00Z'
      insertBook(local)

      const incoming = makeBook('rs-status-tie')
      incoming.readStatus = 'unread'
      incoming.readStatusAt = '2026-08-13T12:00:00.000Z' // the same instant
      await writeCatalog(root, [incoming])

      await librarySync.syncOnConnect()
      expect(getBook('rs-status-tie')?.readStatus).toBe('unread')
    })

    it('keeps the incoming status when neither side has a status clock', async () => {
      const local = makeBook('rs-no-clock')
      local.readStatus = 'read'
      insertBook(local)

      const incoming = makeBook('rs-no-clock')
      incoming.readStatus = 'unread'
      await writeCatalog(root, [incoming])

      await librarySync.syncOnConnect()
      expect(getBook('rs-no-clock')?.readStatus).toBe('unread')
    })
  })

  /**
   * Adoption is the other path that changes the review queue without anyone
   * resolving anything: `replaceAllBooks` deletes the conflicts of a book the
   * incoming catalog no longer has — it runs with the foreign keys off and
   * prunes them in the same transaction. The badge is a *number the renderer was
   * told*, so a prune that says nothing leaves it counting a book that is gone:
   * the same symptom as deleting one, through the other door.
   */
  it('announces the review count when an adoption drops a book that had conflicts', async () => {
    insertBook(makeBook('kept'))
    insertBook(makeBook('dropped'))
    insertConflict('dropped', 'author', [
      { source: 'embedded', value: 'Someone Else' },
      { source: 'google_books', value: 'Another Entirely' }
    ])
    await writeCatalog(root, [makeBook('kept')])

    const counts: number[] = []
    const unsubscribe = subscribe((event, payload) => {
      if (event === 'conflictQueueUpdated') counts.push(payload as number)
    })
    try {
      await librarySync.syncOnConnect()
    } finally {
      unsubscribe()
    }

    expect(counts).toEqual([0])
    expect(getConflictQueue()).toHaveLength(0)
  })
})

describe('applyCatalog', () => {
  it('replaces the cache and returns the count', async () => {
    insertBook(makeBook('stale'))
    await writeCatalog(root, [makeBook('a'), makeBook('b')])
    const count = await librarySync.applyCatalog(root)
    expect(count).toBe(2)
    expect(
      getBooks()
        .map((b) => b.id)
        .sort()
    ).toEqual(['a', 'b'])
  })

  it('preserves reading state across a catalog adoption', async () => {
    const book = makeBook('rs-adopt')
    book.readingState = {
      position: 'epubcfi(/6/4)',
      percent: 0.6,
      updatedAt: '2026-08-13T10:00:00Z'
    }
    await writeCatalog(root, [book])

    await librarySync.applyCatalog(root)

    expect(getBook('rs-adopt')?.readingState).toEqual(book.readingState)
  })

  it('keeps a local reading position that is strictly newer than the catalog', async () => {
    const local = makeBook('rs-local-newer')
    local.readingState = { position: 'cfi-local', percent: 0.5, updatedAt: '2026-08-13T12:00:00Z' }
    insertBook(local)

    const incoming = makeBook('rs-local-newer')
    incoming.readingState = {
      position: 'cfi-stale',
      percent: 0.2,
      updatedAt: '2026-08-13T10:00:00Z'
    }
    await writeCatalog(root, [incoming])

    await librarySync.applyCatalog(root)
    await librarySync.flushForTests()

    expect(getBook('rs-local-newer')?.readingState).toEqual(local.readingState)
  })

  it('adopts catalog reading state when it is newer than local', async () => {
    const local = makeBook('rs-catalog-newer')
    local.readingState = { position: 'cfi-local', percent: 0.2, updatedAt: '2026-08-13T10:00:00Z' }
    insertBook(local)

    const incoming = makeBook('rs-catalog-newer')
    incoming.readingState = {
      position: 'cfi-fresh',
      percent: 0.9,
      updatedAt: '2026-08-13T12:00:00Z'
    }
    await writeCatalog(root, [incoming])

    await librarySync.applyCatalog(root)

    expect(getBook('rs-catalog-newer')?.readingState).toEqual(incoming.readingState)
  })

  it('adopts the incoming record when timestamps are equal', async () => {
    const tie = '2026-08-13T11:00:00Z'
    const local = makeBook('rs-tie')
    local.readingState = { position: 'cfi-local', percent: 0.3, updatedAt: tie }
    insertBook(local)

    const incoming = makeBook('rs-tie')
    incoming.readingState = { position: 'cfi-incoming', percent: 0.7, updatedAt: tie }
    await writeCatalog(root, [incoming])

    await librarySync.applyCatalog(root)

    expect(getBook('rs-tie')?.readingState).toEqual(incoming.readingState)
  })

  it('compares timestamps numerically, not lexically, across differing precision', async () => {
    // Lexically, '...10:00:00.500Z' < '...10:00:00Z' ('.' sorts before 'Z'),
    // even though the millisecond-precision value is 500ms LATER in time. A
    // plain string comparison would wrongly let the incoming (chronologically
    // older) record win here.
    const local = makeBook('rs-precision')
    local.readingState = {
      position: 'cfi-local-ms',
      percent: 0.6,
      updatedAt: '2026-08-13T10:00:00.500Z'
    }
    insertBook(local)

    const incoming = makeBook('rs-precision')
    incoming.readingState = {
      position: 'cfi-incoming-sec',
      percent: 0.1,
      updatedAt: '2026-08-13T10:00:00Z'
    }
    await writeCatalog(root, [incoming])

    await librarySync.applyCatalog(root)
    await librarySync.flushForTests()

    expect(getBook('rs-precision')?.readingState).toEqual(local.readingState)
  })

  it('never lets an unparseable local timestamp win, even if it sorts high lexically', async () => {
    const local = makeBook('rs-garbage-time')
    local.readingState = { position: 'cfi-local', percent: 0.6, updatedAt: 'not-a-real-timestamp' }
    insertBook(local)

    const incoming = makeBook('rs-garbage-time')
    incoming.readingState = {
      position: 'cfi-incoming',
      percent: 0.1,
      updatedAt: '2026-08-13T10:00:00Z'
    }
    await writeCatalog(root, [incoming])

    await librarySync.applyCatalog(root)

    expect(getBook('rs-garbage-time')?.readingState).toEqual(incoming.readingState)
  })

  it('keeps local reading state when the incoming record has none (quit-while-offline)', async () => {
    const local = makeBook('rs-offline-quit')
    local.readingState = {
      position: 'cfi-stranded',
      percent: 0.4,
      updatedAt: '2026-08-13T09:00:00Z'
    }
    insertBook(local)

    const incoming = makeBook('rs-offline-quit')
    incoming.readingState = null
    await writeCatalog(root, [incoming])

    await librarySync.applyCatalog(root)
    await librarySync.flushForTests()

    expect(getBook('rs-offline-quit')?.readingState).toEqual(local.readingState)
  })

  it('keeps the incoming reading state when there is no local book, without crashing', async () => {
    const incoming = makeBook('rs-no-local')
    incoming.readingState = {
      position: 'cfi-new-machine',
      percent: 0.1,
      updatedAt: '2026-08-13T08:00:00Z'
    }
    await writeCatalog(root, [incoming])

    await expect(librarySync.applyCatalog(root)).resolves.toBe(1)
    expect(getBook('rs-no-local')?.readingState).toEqual(incoming.readingState)
  })

  it('pushes a locally-won reading state back to catalog.json', async () => {
    const local = makeBook('rs-pushback')
    local.readingState = { position: 'cfi-local', percent: 0.5, updatedAt: '2026-08-13T12:00:00Z' }
    insertBook(local)

    const incoming = makeBook('rs-pushback')
    incoming.readingState = {
      position: 'cfi-stale',
      percent: 0.2,
      updatedAt: '2026-08-13T10:00:00Z'
    }
    await writeCatalog(root, [incoming])

    await librarySync.applyCatalog(root)
    await librarySync.flushForTests()

    const cat = await readCatalog(root)
    const written = cat?.books.find((b) => b.id === 'rs-pushback')
    expect(written?.readingState).toEqual(local.readingState)
  })

  /**
   * The claim map is the second thing adoption reconciles (portable decisions,
   * slice 1): the catalog on disk is the other machine's view, the local DB is
   * this machine's.
   */
  describe('a claim the user made (portable decisions)', () => {
    it('a claim the other machine made becomes a held field here (AC4, service half)', async () => {
      insertBook(makeBook('a'))
      await writeCatalog(root, [
        { ...makeBook('a'), ownedFields: { author: '2026-10-11T10:00:00.000Z' } }
      ])
      await librarySync.applyCatalog(root)
      expect(getBook('a')!.ownedFields).toEqual({ author: '2026-10-11T10:00:00.000Z' })
    })

    it('a release on the other machine drops the claim here and leaves the value (AC5, service half)', async () => {
      insertBook({
        ...makeBook('a'),
        author: 'Eve',
        ownedFields: { author: '2026-10-11T10:00:00.000Z' }
      })
      await writeCatalog(root, [
        {
          ...makeBook('a'),
          author: 'Eve',
          lastModified: '2026-10-11T12:00:00.000Z',
          ownedFields: {}
        }
      ])
      await librarySync.applyCatalog(root)
      const b = getBook('a')!
      expect(b.ownedFields).toEqual({})
      expect(b.author).toBe('Eve')
    })

    it('a claim made here after the catalog was written survives adoption (Review Focus 3)', async () => {
      insertBook({ ...makeBook('a'), ownedFields: { author: '2026-10-11T12:00:00.000Z' } })
      await writeCatalog(root, [
        { ...makeBook('a'), lastModified: '2026-10-11T10:00:00.000Z', ownedFields: {} }
      ])
      await librarySync.applyCatalog(root)
      expect(getBook('a')!.ownedFields).toEqual({ author: '2026-10-11T12:00:00.000Z' })
    })

    it('a claim stamped at the upgrade survives a catalog entry written after the row but before the upgrade (seed vs. first adoption)', async () => {
      // Migration 007 seeds every claim at one instant (now) and runs before the first adoption; the other Mac may have written the book after this row's last_modified. That entry cannot carry a release, so the seed must win.
      const seededAt = new Date().toISOString()
      insertBook({
        ...makeBook('a'),
        lastModified: '2020-01-01T00:00:00.000Z',
        ownedFields: { author: seededAt }
      })
      await writeCatalog(root, [
        { ...makeBook('a'), lastModified: '2026-10-01T00:00:00.000Z', ownedFields: {} }
      ])
      await librarySync.applyCatalog(root)
      await librarySync.flushForTests()
      expect(getBook('a')!.ownedFields).toEqual({ author: seededAt })
    })

    it('pushes a surviving local claim back to catalog.json', async () => {
      insertBook({ ...makeBook('a'), ownedFields: { author: '2026-10-11T12:00:00.000Z' } })
      await writeCatalog(root, [
        { ...makeBook('a'), lastModified: '2026-10-11T10:00:00.000Z', ownedFields: {} }
      ])
      await librarySync.applyCatalog(root)
      await librarySync.flushForTests()
      expect((await readCatalog(root))!.books[0]!.ownedFields).toEqual({
        author: '2026-10-11T12:00:00.000Z'
      })
    })

    it('adoption of a book deleted elsewhere leaves nothing behind and does not throw (Review Focus 5)', async () => {
      insertBook({ ...makeBook('gone'), ownedFields: { title: '2026-10-11T10:00:00.000Z' } })
      await writeCatalog(root, [])
      await expect(librarySync.applyCatalog(root)).resolves.toBe(0)
      expect(getBook('gone')).toBeNull()
    })
  })
})

describe('refreshLibrary', () => {
  it('reloads the cache from the catalog', async () => {
    await writeCatalog(root, [makeBook('a')])
    await bookFolders('a')
    const result = await librarySync.refreshLibrary()
    expect(result).toEqual({ books: 1, canceled: false, gone: 0, unreadable: 0, filesMissing: 0 })
    expect(getBooks().map((b) => b.id)).toEqual(['a'])
  })

  it('falls back to a rebuild walk when no catalog exists', async () => {
    const dir = join(root, 'books', 'uuid-9')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(
      join(dir, 'metadata.json'),
      JSON.stringify({ id: 'uuid-9', title: 'Walked' })
    )
    const result = await librarySync.refreshLibrary()
    expect(result).toEqual({ books: 1, canceled: false, gone: 0, unreadable: 0, filesMissing: 0 })
    expect(getBooks()[0]?.title).toBe('Walked')
    expect((await readCatalog(root))?.books.length).toBe(1)
  })

  it('preserves a local reading position that is newer than the catalog', async () => {
    const local = makeBook('rs-refresh-newer')
    local.readingState = { position: 'cfi-local', percent: 0.5, updatedAt: '2026-08-13T12:00:00Z' }
    insertBook(local)

    const incoming = makeBook('rs-refresh-newer')
    incoming.readingState = {
      position: 'cfi-stale',
      percent: 0.2,
      updatedAt: '2026-08-13T10:00:00Z'
    }
    await writeCatalog(root, [incoming])
    await bookFolders('rs-refresh-newer')

    await librarySync.refreshLibrary()
    await librarySync.flushForTests()

    expect(getBook('rs-refresh-newer')?.readingState).toEqual(local.readingState)
  })
})

describe('rebuildCatalog', () => {
  it('preserves a local reading position that is newer than the metadata.json on disk', async () => {
    const dir = join(root, 'books', 'rs-rebuild-newer')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(
      join(dir, 'metadata.json'),
      JSON.stringify({
        id: 'rs-rebuild-newer',
        title: 'Walked',
        reading_state: { position: 'cfi-stale', percent: 0.2, updated_at: '2026-08-13T10:00:00Z' }
      })
    )

    const local = makeBook('rs-rebuild-newer')
    local.readingState = { position: 'cfi-local', percent: 0.5, updatedAt: '2026-08-13T12:00:00Z' }
    insertBook(local)

    const result = await librarySync.rebuildCatalog()
    await librarySync.flushForTests()

    expect(result).toEqual({ books: 1, canceled: false, gone: 0, unreadable: 0, filesMissing: 0 })
    expect(getBook('rs-rebuild-newer')?.readingState).toEqual(local.readingState)
  })

  // The cancel, end to end: driven off the same event stream the renderer's
  // status bar follows, through `events.subscribe` (which documents itself as
  // usable by a test for exactly this). The deciders are the numbers, not the
  // call: what must not change is the catalog's bytes and the cache's rows.
  it('stops the walk on cancel and writes nothing', async () => {
    for (const id of ['c1', 'c2', 'c3']) {
      const dir = join(root, 'books', id)
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(join(dir, 'metadata.json'), JSON.stringify({ id, title: id }))
    }
    await writeCatalog(root, [makeBook('listed-before')])
    const rawBefore = await fs.readFile(join(root, 'catalog.json'), 'utf8')
    const rowsBefore = getBooks().length

    const unsubscribe = subscribe((event) => {
      if (event === 'catalogRebuildProgress') librarySync.cancelRefresh()
    })
    const result = await librarySync.rebuildCatalog().finally(unsubscribe)

    expect(result).toEqual({ books: 0, canceled: true, gone: 0, unreadable: 0, filesMissing: 0 })
    expect(getBooks().length).toBe(rowsBefore)
    expect(await fs.readFile(join(root, 'catalog.json'), 'utf8')).toBe(rawBefore)
  })

  it('a cancel with nothing running does not abort the next rebuild', async () => {
    const dir = join(root, 'books', 'ok-1')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(join(dir, 'metadata.json'), JSON.stringify({ id: 'ok-1', title: 'Ok' }))

    // Aimed at nothing (or at a plain refresh, which is a catalog read with
    // nothing to stop). What makes that harmless is `rebuildCatalog` clearing
    // the flag before the walk, not a guard inside `cancelRefresh` — a
    // `rebuilding` guard was tried and the mutation campaign killed it: no test
    // could tell the two apart, so this case pins the reset instead.
    librarySync.cancelRefresh()

    expect(await librarySync.rebuildCatalog()).toEqual({
      books: 1,
      canceled: false,
      gone: 0,
      unreadable: 0,
      filesMissing: 0
    })
    expect(getBook('ok-1')?.title).toBe('Ok')
  })
})

/**
 * The two library actions used to disagree about a row whose folder had gone:
 * Refresh kept it, still claiming its formats and size; Rebuild dropped it and
 * said nothing. They now agree, and they tell a folder that is gone from one
 * that cannot be read (docs/invariants/nas-and-catalog.md).
 */
describe('a folder that is gone, and one that cannot be read', () => {
  async function writeBook(id: string, title: string): Promise<void> {
    await bookFolders(id)
    await fs.writeFile(
      join(root, 'books', id, 'metadata.json'),
      JSON.stringify({ id, title, formats: ['pdf'] }),
      'utf8'
    )
    await fs.writeFile(join(root, 'books', id, `${title}.pdf`), 'pdf bytes', 'utf8')
  }

  it('Refresh drops a catalog entry whose folder is gone, counts it, and takes it out of catalog.json', async () => {
    await writeCatalog(root, [makeBook('here'), makeBook('gone')])
    await bookFolders('here')
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(await librarySync.refreshLibrary()).toEqual({
        books: 1,
        canceled: false,
        gone: 1,
        unreadable: 0,
        filesMissing: 0
      })
      await librarySync.flushForTests()
      expect(getBooks().map((b) => b.id)).toEqual(['here'])
      expect((await readCatalog(root))?.books.map((b) => b.id)).toEqual(['here'])
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('Refresh drops nothing when books/ cannot be listed, and counts every entry unreadable', async () => {
    await writeCatalog(root, [makeBook('a'), makeBook('b')])
    rmSync(join(root, 'books'), { recursive: true, force: true })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      expect(await librarySync.refreshLibrary()).toEqual({
        books: 2,
        canceled: false,
        gone: 0,
        unreadable: 2,
        filesMissing: 0
      })
      await librarySync.flushForTests()
      expect(
        getBooks()
          .map((b) => b.id)
          .sort()
      ).toEqual(['a', 'b'])
      expect((await readCatalog(root))?.books.length).toBe(2)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('Rebuild counts a row this machine held whose folder is gone, and does not write it back', async () => {
    await writeBook('here', 'Here')
    insertBook(makeBook('here', 'Here'))
    insertBook(makeBook('gone', 'Gone'))

    expect(await librarySync.rebuildCatalog()).toEqual({
      books: 1,
      canceled: false,
      gone: 1,
      unreadable: 0,
      filesMissing: 0
    })
    expect(getBooks().map((b) => b.id)).toEqual(['here'])
    expect((await readCatalog(root))?.books.map((b) => b.id)).toEqual(['here'])
  })

  it('Rebuild keeps the row for a folder whose metadata.json cannot be read, exactly as it was', async () => {
    await writeBook('here', 'Here')
    await bookFolders('torn')
    await fs.writeFile(join(root, 'books', 'torn', 'metadata.json'), '{not json', 'utf8')
    const held = {
      ...makeBook('torn', 'Held Title'),
      formats: ['epub' as const],
      fileSizeBytes: 4096
    }
    insertBook(makeBook('here', 'Here'))
    insertBook(held)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      expect(await librarySync.rebuildCatalog()).toEqual({
        books: 2,
        canceled: false,
        gone: 0,
        unreadable: 1,
        filesMissing: 0
      })
    } finally {
      vi.restoreAllMocks()
    }
    const kept = getBook('torn')
    expect(kept?.title).toBe('Held Title')
    expect(kept?.formats).toEqual(['epub'])
    expect(kept?.fileSizeBytes).toBe(4096)
    expect((await readCatalog(root))?.books.map((b) => b.id).sort()).toEqual(['here', 'torn'])
  })

  /**
   * A folder that keeps its `metadata.json` but has lost book files: the record
   * still names the formats, the disk no longer holds them. Rebuild reads the
   * folder anyway (for the size), so it keeps only the formats a file is there
   * for and counts the book — and never rewrites `metadata.json` itself.
   */
  async function writeClaim(id: string, formats: string[]): Promise<string> {
    await bookFolders(id)
    const json = JSON.stringify({ id, title: id, formats })
    await fs.writeFile(join(root, 'books', id, 'metadata.json'), json, 'utf8')
    return json
  }

  it('Rebuild keeps only the formats a file is there for, counts the book, and leaves metadata.json alone', async () => {
    const json = await writeClaim('lost-pdf', ['epub', 'pdf'])
    // Found by extension, whatever its name or case (invariant 2)
    await fs.writeFile(join(root, 'books', 'lost-pdf', 'Renamed Since.EPUB'), 'x'.repeat(10))

    expect(await librarySync.rebuildCatalog()).toEqual({
      books: 1,
      canceled: false,
      gone: 0,
      unreadable: 0,
      filesMissing: 1
    })
    expect(getBook('lost-pdf')?.formats).toEqual(['epub'])
    expect(getBook('lost-pdf')?.fileSizeBytes).toBe(10)
    expect((await readCatalog(root))?.books[0]?.formats).toEqual(['epub'])
    expect(await fs.readFile(join(root, 'books', 'lost-pdf', 'metadata.json'), 'utf8')).toBe(json)
  })

  it('Rebuild keeps a book that has lost every file, with no formats, and counts it', async () => {
    await writeClaim('emptied-files', ['pdf'])

    expect(await librarySync.rebuildCatalog()).toEqual({
      books: 1,
      canceled: false,
      gone: 0,
      unreadable: 0,
      filesMissing: 1
    })
    expect(getBook('emptied-files')?.formats).toEqual([])
    expect(getBook('emptied-files')?.fileSizeBytes).toBeNull()
  })

  it('Rebuild keeps the claimed formats when the folder cannot be listed, and does not count it', async () => {
    await writeClaim('unlisted', ['epub'])
    const dir = join(root, 'books', 'unlisted')
    await fs.writeFile(join(dir, 'Unlisted.epub'), 'x')
    // Search permission without read: metadata.json opens, the listing fails
    await fs.chmod(dir, 0o311)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(await librarySync.rebuildCatalog()).toEqual({
        books: 1,
        canceled: false,
        gone: 0,
        unreadable: 0,
        filesMissing: 0
      })
    } finally {
      vi.restoreAllMocks()
      await fs.chmod(dir, 0o755)
    }
    expect(getBook('unlisted')?.formats).toEqual(['epub'])
  })

  it('Rebuild counts a folder with no metadata.json as gone, not unreadable', async () => {
    await writeBook('here', 'Here')
    await bookFolders('emptied')
    insertBook(makeBook('here', 'Here'))
    insertBook(makeBook('emptied', 'Emptied'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      expect(await librarySync.rebuildCatalog()).toEqual({
        books: 1,
        canceled: false,
        gone: 1,
        unreadable: 0,
        filesMissing: 0
      })
    } finally {
      vi.restoreAllMocks()
    }
    expect(getBook('emptied')).toBeNull()
  })
})

describe('upsertCatalog / removeBookFromCatalog', () => {
  it('are asynchronous no-op-safe helpers that land in the catalog', async () => {
    await writeCatalog(root, [makeBook('a')])
    librarySync.upsertCatalog([makeBook('b')])
    librarySync.removeBookFromCatalog('a')
    await librarySync.flushForTests()
    const cat = await readCatalog(root)
    expect(cat?.books.map((b) => b.id)).toEqual(['b'])
  })
})

describe('updateCatalogFields', () => {
  it('updates only the named fields on an entry another machine edited', async () => {
    await writeCatalog(root, [{ ...makeBook('a', 'Edited Elsewhere'), tags: ['keep'] }])

    const stale = makeBook('a', 'Stale Local')
    stale.readingState = { position: 'cfi-local', percent: 0.5, updatedAt: '2026-08-13T12:00:00Z' }
    librarySync.updateCatalogFields([stale], ['readingState'])
    await librarySync.flushPendingWrites()

    const entry = (await readCatalog(root))?.books.find((b) => b.id === 'a')
    expect(entry?.title).toBe('Edited Elsewhere')
    expect(entry?.tags).toEqual(['keep'])
    expect(entry?.readingState).toEqual(stale.readingState)
  })
})

describe('flushPendingWrites', () => {
  it('resolves once a dispatched write has landed', async () => {
    await writeCatalog(root, [])
    librarySync.upsertCatalog([makeBook('b')])
    await librarySync.flushPendingWrites()
    // No second await: the write must already be on disk
    expect((await readCatalog(root))?.books.map((b) => b.id)).toEqual(['b'])
  })

  it('resolves — and logs — when a catalog write fails, so quit is never blocked', async () => {
    // A directory where writeCatalog wants its scratch file: the write fails
    // (EISDIR) while the root itself stays mounted, so the upsert is actually
    // attempted rather than skipped by the offline guard.
    await fs.mkdir(join(root, 'catalog.json.part'))
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      librarySync.upsertCatalog([makeBook('doomed')])
      await expect(librarySync.flushPendingWrites()).resolves.toBeUndefined()
      expect(errSpy).toHaveBeenCalled()
    } finally {
      errSpy.mockRestore()
    }
  })
})

describe('shelf adoption beside the catalog’s (bookshelves D4)', () => {
  const AT = '2026-09-27T10:00:00.000Z'
  const shelvesFile = (members: string[]): ShelvesFile => ({
    version: 1,
    shelves: [
      {
        id: 's1',
        name: 'To Read',
        kind: 'manual',
        created_at: AT,
        updated_at: AT,
        books: members.map((id) => ({ id, added_at: AT }))
      }
    ]
  })

  it('adopts on connect, keeping a member the catalog lacks out of the cache and in the file (AC11)', async () => {
    await writeCatalog(root, [makeBook('a'), makeBook('b')])
    await writeShelvesFile(root, shelvesFile(['a', 'imported-elsewhere']))
    await librarySync.syncOnConnect()

    expect(shelves.list()).toEqual([{ id: 's1', name: 'To Read', kind: 'manual', count: 1 }])
    const read = await readShelvesFile(root)
    if (read.state !== 'ok') throw new Error(`shelves.json is ${read.state}`)
    expect((read.file.shelves[0] as ManualShelfEntry).books.map((m) => m.id)).toEqual([
      'a',
      'imported-elsewhere'
    ])
  })

  it('re-adopts on Reload after the book swap, so a member whose book has arrived is counted (AC11)', async () => {
    await writeCatalog(root, [makeBook('a')])
    await writeShelvesFile(root, shelvesFile(['a', 'b']))
    await librarySync.syncOnConnect()
    expect(shelves.list()[0]!.count).toBe(1)

    await writeCatalog(root, [makeBook('a'), makeBook('b')])
    await bookFolders('a', 'b')
    await librarySync.refreshLibrary()
    expect(shelves.list()[0]!.count).toBe(2)
  })

  it('empties the shelf cache when the library has no shelves.json', async () => {
    await writeCatalog(root, [makeBook('a')])
    await writeShelvesFile(root, shelvesFile(['a']))
    await librarySync.syncOnConnect()
    expect(shelves.list()).toHaveLength(1)

    await fs.rm(shelvesPath(root))
    await librarySync.refreshLibrary()
    expect(shelves.list()).toEqual([])
  })

  it('keeps the last adopted shelves when shelves.json is unreadable, and never rewrites it', async () => {
    await writeCatalog(root, [makeBook('a')])
    await writeShelvesFile(root, shelvesFile(['a']))
    await librarySync.syncOnConnect()
    await fs.writeFile(shelvesPath(root), 'not json{', 'utf8')
    await bookFolders('a')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await librarySync.refreshLibrary()
    expect(shelves.list()).toEqual([{ id: 's1', name: 'To Read', kind: 'manual', count: 1 }])
    expect(await fs.readFile(shelvesPath(root), 'utf8')).toBe('not json{')
    vi.restoreAllMocks()
  })

  it('tells the renderer the shelves changed', async () => {
    await writeCatalog(root, [makeBook('a')])
    const events: string[] = []
    const unsubscribe = subscribe((event) => {
      events.push(event)
    })
    await librarySync.syncOnConnect()
    unsubscribe()
    expect(events).toContain('shelvesChanged')
  })

  it('applyCatalog adopts shelves.json too, so choosing a different library folder does not keep the old one’s shelves (F1)', async () => {
    await writeCatalog(root, [makeBook('a')])
    await writeShelvesFile(root, shelvesFile(['a']))
    await librarySync.applyCatalog(root)
    expect(shelves.list()).toEqual([{ id: 's1', name: 'To Read', kind: 'manual', count: 1 }])

    const root2 = mkdtempSync(join(tmpdir(), 'musaeum-sync-2-'))
    try {
      await writeCatalog(root2, [makeBook('a')])
      await nas.setLibraryRoot(root2)
      await librarySync.applyCatalog(root2)
      expect(shelves.list()).toEqual([])
    } finally {
      rmSync(root2, { recursive: true, force: true })
    }
  })

  it('leaves shelves.json alone on Rebuild Catalog — it neither reads nor writes it', async () => {
    await fs.mkdir(join(root, 'books'), { recursive: true })
    await writeShelvesFile(root, shelvesFile([]))
    const read = vi.spyOn(fs, 'readFile')
    const write = vi.spyOn(fs, 'writeFile')
    await librarySync.rebuildCatalog()
    const touched = [...read.mock.calls, ...write.mock.calls].filter(([path]) =>
      String(path).includes('shelves.json')
    )
    expect(touched).toEqual([])
    vi.restoreAllMocks()
  })
})

/**
 * The cache is tagged with the root it mirrors (`cache_root`,
 * `docs/invariants/nas-and-catalog.md`). Without it, a switch to a folder with
 * no catalog wrote the previous library's books into that folder's new
 * `catalog.json`, through the bootstrap or any write that falls back to the
 * cache, and the view went on showing them (reproduced 2026-12-09).
 */
describe('a cache that mirrors another library (cache_root)', () => {
  /** Library A, adopted from its catalog; then the app is pointed at an empty folder. */
  async function adoptAThenSwitch(): Promise<string> {
    await writeCatalog(root, [makeBook('a-1'), makeBook('a-2')])
    await librarySync.syncOnConnect()
    const other = mkdtempSync(join(tmpdir(), 'musaeum-other-'))
    await nas.setLibraryRoot(other)
    return other
  }

  it('shows an empty library on a switch to a folder with no catalog, and writes nothing there', async () => {
    const other = await adoptAThenSwitch()
    await librarySync.syncOnConnect()
    await librarySync.flushForTests()
    expect(getBooks()).toEqual([])
    expect(await readCatalog(other)).toBeNull()
  })

  it('stamps a bootstrapped root, so the next switch does not carry its books either', async () => {
    // No catalog at A: the cache bootstraps it, which is the other way a cache becomes A's
    insertBook(makeBook('a-1'))
    await librarySync.syncOnConnect()
    const other = mkdtempSync(join(tmpdir(), 'musaeum-other-'))
    await nas.setLibraryRoot(other)
    await librarySync.syncOnConnect()
    // Taken for another library's folder, so it opens empty
    expect(getBooks()).toEqual([])
  })

  it('takes the same folder spelled with a trailing slash as the same library', async () => {
    insertBook(makeBook('a-1'))
    await librarySync.syncOnConnect() // bootstraps A and stamps it
    await fs.rm(catalog.catalogPath(root))
    librarySync.resetForTests() // a later session
    await nas.setLibraryRoot(`${root}/`)
    await librarySync.syncOnConnect()
    await librarySync.flushForTests()
    expect(getBooks().map((b) => b.id)).toEqual(['a-1'])
    expect((await readCatalog(root))?.books.map((b) => b.id)).toEqual(['a-1'])
  })

  // After "Not Now" on the picker the cache stays A's while the root is the
  // other folder; a per-book write there must not seed its catalog with A
  it.each([
    ['an upsert', (): void => librarySync.upsertCatalog([makeBook('new')]), ['new']],
    [
      'a field update',
      (): void => librarySync.updateCatalogFields([makeBook('new')], ['rating']),
      ['new']
    ],
    ['a removal', (): void => librarySync.removeBookFromCatalog('a-1'), []]
  ])(
    'falls back to nothing, not to the other library, for %s on a root with no catalog',
    async (_name, write, expected) => {
      const other = await adoptAThenSwitch()
      librarySync.skipRoot(other)
      write()
      await librarySync.flushForTests()
      expect((await readCatalog(other))?.books.map((b) => b.id)).toEqual(expected)
    }
  )

  it('shows an empty folder empty again on a second visit in the same session', async () => {
    const other = await adoptAThenSwitch()
    await librarySync.syncOnConnect()
    // Back to A the way the picker goes back to a folder with a catalog
    await nas.setLibraryRoot(root)
    await librarySync.applyCatalog(root)
    expect(
      getBooks()
        .map((b) => b.id)
        .sort()
    ).toEqual(['a-1', 'a-2'])
    // The other folder has been synced once already this session
    await nas.setLibraryRoot(other)
    await librarySync.syncOnConnect()
    expect(getBooks()).toEqual([])
  })

  it('keeps a "Not Now" even when the cache is another library’s', async () => {
    const other = await adoptAThenSwitch()
    await writeCatalog(other, [makeBook('b-1')])
    librarySync.skipRoot(other)
    await librarySync.syncOnConnect()
    expect(
      getBooks()
        .map((b) => b.id)
        .sort()
    ).toEqual(['a-1', 'a-2'])
  })

  it('refuses a bulk full write over a library whose catalog the cache is not', async () => {
    const other = await adoptAThenSwitch()
    librarySync.skipRoot(other)
    await writeCatalog(other, [makeBook('b-1')])
    librarySync.writeFullCatalog()
    await librarySync.flushForTests()
    expect((await readCatalog(other))?.books.map((b) => b.id)).toEqual(['b-1'])
  })

  it('does not count the other library’s books as gone when the folder is rebuilt', async () => {
    const other = await adoptAThenSwitch()
    librarySync.skipRoot(other)
    const dir = join(other, 'books', 'b-1')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(
      join(dir, 'metadata.json'),
      JSON.stringify({ id: 'b-1', title: 'B' }),
      'utf8'
    )
    const outcome = await librarySync.rebuildCatalog()
    expect(outcome).toMatchObject({ books: 1, gone: 0 })
  })
})
