import { mkdtempSync, rmSync } from 'fs'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeBook } from '../../../test/helpers/book'
import { sortableAuthor } from '@shared/book.types'
import {
  CATALOG_VERSION,
  catalogPath,
  mergeBookFields,
  mergeBooks,
  metadataJsonToBook,
  readCatalog,
  readCatalogDetailed,
  rebuildFromBookDirs,
  removeFromCatalog,
  replaceCatalog,
  updateFieldsInCatalog,
  upsertIntoCatalog,
  writeCatalog,
  type MetadataJson
} from './catalog'
import { peekNextScratchId, writeMetadataJson } from './importer'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'musaeum-catalog-'))
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

describe('readCatalog', () => {
  it('returns null when no catalog exists', async () => {
    expect(await readCatalog(root)).toBeNull()
  })

  it('round-trips books through writeCatalog', async () => {
    await writeCatalog(root, [makeBook('a'), makeBook('b')])
    const cat = await readCatalog(root)
    expect(cat?.version).toBe(CATALOG_VERSION)
    expect(cat?.generated_at).toBeTruthy()
    expect(cat?.books.map((b) => b.id)).toEqual(['a', 'b'])
  })

  it('returns null for unparsable JSON', async () => {
    await fs.writeFile(catalogPath(root), 'not json{', 'utf8')
    expect(await readCatalog(root)).toBeNull()
  })

  it('returns null for an unknown version', async () => {
    await fs.writeFile(catalogPath(root), JSON.stringify({ version: 99, books: [] }), 'utf8')
    expect(await readCatalog(root)).toBeNull()
  })

  it('leaves no .part file behind after writing', async () => {
    await writeCatalog(root, [makeBook('a')])
    expect(await fs.readdir(root)).toEqual(['catalog.json'])
  })

  // Within one app the queue serializes catalog writes; another Mac on the
  // same share has its own queue.
  it('keeps the catalog whole when another Mac is halfway through writing its own', async () => {
    const realWrite = fs.writeFile
    const realRename = fs.rename
    let finishTheirs = (): void => undefined
    let theirs: Promise<void> | undefined
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      // Ours is written and about to be renamed. Theirs starts, and stalls
      // with half its bytes on the share
      const halfway = new Promise<void>((reached) => {
        vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (path, data) => {
          const text = String(data)
          await realWrite(path, text.slice(0, text.length / 2))
          reached()
          await new Promise<void>((resolve) => (finishTheirs = resolve))
          await realWrite(path, text)
        })
      })
      theirs = writeCatalog(root, [makeBook('theirs')])
      await halfway
      await realRename(from, to)
    })

    await writeCatalog(root, [makeBook('ours')])
    const between = await readCatalogDetailed(root)
    finishTheirs()
    await theirs

    expect(between).toMatchObject({ state: 'ok', file: { books: [{ id: 'ours' }] } })
    expect((await readCatalog(root))?.books.map((b) => b.id)).toEqual(['theirs'])
    expect(await fs.readdir(root)).toEqual(['catalog.json'])
  })

  it('keeps the old catalog and leaves no scratch file when a write fails partway', async () => {
    await writeCatalog(root, [makeBook('a')])
    const realWrite = fs.writeFile
    vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (path) => {
      await realWrite(path, '{"version":')
      throw new Error('ENOSPC')
    })

    await expect(writeCatalog(root, [makeBook('b')])).rejects.toThrow('ENOSPC')

    expect((await readCatalog(root))?.books.map((b) => b.id)).toEqual(['a'])
    expect(await fs.readdir(root)).toEqual(['catalog.json'])
  })
})

describe('readCatalogDetailed', () => {
  it('returns missing when no file exists', async () => {
    expect(await readCatalogDetailed(root)).toEqual({ state: 'missing' })
  })

  it('returns invalid for corrupt JSON', async () => {
    await fs.writeFile(catalogPath(root), 'not json{', 'utf8')
    expect(await readCatalogDetailed(root)).toEqual({ state: 'invalid' })
  })

  it('returns invalid for an unknown version', async () => {
    await fs.writeFile(catalogPath(root), JSON.stringify({ version: 99, books: [] }), 'utf8')
    expect(await readCatalogDetailed(root)).toEqual({ state: 'invalid' })
  })

  it('returns ok with the file after writeCatalog', async () => {
    await writeCatalog(root, [makeBook('a')])
    const result = await readCatalogDetailed(root)
    expect(result.state).toBe('ok')
    if (result.state === 'ok') {
      expect(result.file.books.map((b) => b.id)).toEqual(['a'])
    }
  })

  it('derives sort keys a catalog entry is missing', async () => {
    // A catalog written before sort keys were derived — adopting it as-is
    // would sort the book under "Seth" and undo the cache backfill
    await writeCatalog(root, [
      {
        ...makeBook('a', 'The Traitor Baru Cormorant'),
        author: 'Seth Dickinson',
        sortTitle: null,
        authorSort: null
      }
    ])
    const result = await readCatalogDetailed(root)
    expect(result.state).toBe('ok')
    if (result.state === 'ok') {
      expect(result.file.books[0]!.sortTitle).toBe('Traitor Baru Cormorant, The')
      expect(result.file.books[0]!.authorSort).toBe('Dickinson, Seth')
    }
  })

  it('keeps sort keys the catalog already carries', async () => {
    await writeCatalog(root, [
      {
        ...makeBook('a', 'The Hobbit'),
        author: 'J.R.R. Tolkien',
        sortTitle: 'Hobbit',
        authorSort: 'Tolkien'
      }
    ])
    const result = await readCatalogDetailed(root)
    if (result.state === 'ok') {
      expect(result.file.books[0]!.sortTitle).toBe('Hobbit')
      expect(result.file.books[0]!.authorSort).toBe('Tolkien')
    }
  })

  it('validates reading state from the catalog, not only from metadata.json', async () => {
    // The hot path: catalog.json is read on every launch, and it lives on a
    // share any machine can write. An out-of-range percent or a non-string
    // position is the same bug here as in metadata.json, which the cold path
    // already rejects.
    await fs.writeFile(
      catalogPath(root),
      JSON.stringify({
        version: CATALOG_VERSION,
        generated_at: '2026-08-13T10:00:00Z',
        books: [
          { ...makeBook('rs-cat'), readingState: { position: 12, percent: 5, updatedAt: null } }
        ]
      }),
      'utf8'
    )
    const result = await readCatalogDetailed(root)
    expect(result.state).toBe('ok')
    if (result.state === 'ok') {
      expect(result.file.books[0]!.readingState).toEqual({
        position: null,
        percent: 1,
        updatedAt: ''
      })
    }
  })

  it('passes a well-formed reading state through untouched', async () => {
    const book = makeBook('rs-cat-ok')
    book.readingState = {
      position: 'epubcfi(/6/4)',
      percent: 0.42,
      updatedAt: '2026-08-13T10:00:00Z'
    }
    await writeCatalog(root, [book])
    const result = await readCatalogDetailed(root)
    if (result.state === 'ok') {
      expect(result.file.books[0]!.readingState).toEqual(book.readingState)
    }
  })

  it('throws on a non-ENOENT read error', async () => {
    if (process.getuid?.() === 0) return // root ignores file modes
    await writeCatalog(root, [makeBook('a')])
    await fs.chmod(catalogPath(root), 0o000)
    try {
      await expect(readCatalogDetailed(root)).rejects.toThrow()
    } finally {
      await fs.chmod(catalogPath(root), 0o644)
    }
  })
})

describe('mergeBooks', () => {
  it('replaces entries by id and appends new ones', () => {
    const current = [makeBook('a', 'Old A'), makeBook('b')]
    const merged = mergeBooks(current, [makeBook('a', 'New A'), makeBook('c')])
    expect(merged.map((b) => b.id).sort()).toEqual(['a', 'b', 'c'])
    expect(merged.find((b) => b.id === 'a')?.title).toBe('New A')
  })
})

describe('mergeBookFields', () => {
  it('updates only the named fields, keeping the rest of the existing entry', () => {
    const inCatalog = { ...makeBook('a', 'Edited On Another Machine'), tags: ['from-b'], rating: 5 }
    const staleLocal = {
      ...makeBook('a', 'Stale Local Title'),
      tags: [],
      rating: null,
      readStatus: 'reading' as const,
      readingState: { position: 'p1', percent: 0.5, updatedAt: '2026-08-13T10:00:00Z' }
    }

    const merged = mergeBookFields([inCatalog], [staleLocal], ['readingState', 'readStatus'])

    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({
      title: 'Edited On Another Machine',
      tags: ['from-b'],
      rating: 5,
      readStatus: 'reading'
    })
    expect(merged[0]!.readingState).toEqual(staleLocal.readingState)
  })

  it('inserts a book the catalog does not hold at all', () => {
    const merged = mergeBookFields([makeBook('a')], [makeBook('b', 'Brand New')], ['readingState'])
    expect(merged.map((b) => b.id).sort()).toEqual(['a', 'b'])
    expect(merged.find((b) => b.id === 'b')?.title).toBe('Brand New')
  })

  it('does not mutate the entry it merges onto', () => {
    const existing = makeBook('a', 'Catalog Title')
    const merged = mergeBookFields(
      [existing],
      [{ ...makeBook('a', 'Stale'), readStatus: 'read' as const }],
      ['readStatus']
    )
    expect(existing.readStatus).toBe('unread')
    expect(merged[0]!.readStatus).toBe('read')
  })
})

describe('updateFieldsInCatalog', () => {
  it('preserves the catalog record and writes only the named fields', async () => {
    await writeCatalog(root, [
      { ...makeBook('a', 'Edited On Another Machine'), tags: ['keep'], rating: 4 }
    ])

    await updateFieldsInCatalog(
      root,
      [
        {
          ...makeBook('a', 'Stale Local Title'),
          tags: [],
          rating: null,
          readStatus: 'reading' as const,
          readingState: { position: 'p1', percent: 0.5, updatedAt: '2026-08-13T10:00:00Z' }
        }
      ],
      ['readingState', 'readStatus'],
      () => []
    )

    const cat = await readCatalog(root)
    expect(cat?.books[0]).toMatchObject({
      title: 'Edited On Another Machine',
      tags: ['keep'],
      rating: 4,
      readStatus: 'reading'
    })
    expect(cat?.books[0]!.readingState?.position).toBe('p1')
  })

  it('inserts the whole record when the catalog has no entry for the book', async () => {
    await writeCatalog(root, [])
    await updateFieldsInCatalog(
      root,
      [makeBook('new', 'Never Cataloged')],
      ['readingState'],
      () => []
    )
    const cat = await readCatalog(root)
    expect(cat?.books.map((b) => b.id)).toEqual(['new'])
    expect(cat?.books[0]!.title).toBe('Never Cataloged')
  })
})

describe('upsertIntoCatalog', () => {
  it('creates the catalog from fallback when missing', async () => {
    await upsertIntoCatalog(root, [makeBook('new')], () => [makeBook('local')])
    const cat = await readCatalog(root)
    expect(cat?.books.map((b) => b.id).sort()).toEqual(['local', 'new'])
  })

  it('merges into the existing catalog and ignores fallback', async () => {
    await writeCatalog(root, [makeBook('a')])
    await upsertIntoCatalog(root, [makeBook('b')], () => [makeBook('should-not-appear')])
    const cat = await readCatalog(root)
    expect(cat?.books.map((b) => b.id).sort()).toEqual(['a', 'b'])
  })

  it('serializes concurrent upserts (none lost)', async () => {
    await writeCatalog(root, [])
    const ids = Array.from({ length: 10 }, (_, i) => `bk-${i}`)
    await Promise.all(ids.map((id) => upsertIntoCatalog(root, [makeBook(id)], () => [])))
    const cat = await readCatalog(root)
    expect(cat?.books.map((b) => b.id).sort()).toEqual([...ids].sort())
  })
})

/**
 * Coalescing (triage item 38): an upsert joins the newest queued mutation when
 * that is an upsert for the same root that has not started. Each case holds the
 * queue with a write in front, so the upserts behind it are queued together, as
 * they are during a multi-file drop over SMB.
 */
describe('upsertIntoCatalog coalescing', () => {
  const ids = async (where = root): Promise<string[]> =>
    ((await readCatalog(where))?.books ?? []).map((b) => b.id).sort()

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('writes the upserts queued behind a write in one write', async () => {
    await writeCatalog(root, [])
    const rename = vi.spyOn(fs, 'rename')
    const front = replaceCatalog(root, [makeBook('x')])
    const behind = ['a', 'b', 'c'].map((id) => upsertIntoCatalog(root, [makeBook(id)], () => []))
    await Promise.all([front, ...behind])
    expect(rename.mock.calls.filter(([, to]) => to === catalogPath(root))).toHaveLength(2)
    expect(await ids()).toEqual(['a', 'b', 'c', 'x'])
  })

  it('closes a batch when another mutation is queued behind it', async () => {
    await writeCatalog(root, [])
    const front = replaceCatalog(root, [])
    const first = upsertIntoCatalog(root, [{ ...makeBook('a'), rating: 1 }], () => [])
    const fields = updateFieldsInCatalog(
      root,
      [{ ...makeBook('a'), rating: 5 }],
      ['rating'],
      () => []
    )
    const last = upsertIntoCatalog(root, [{ ...makeBook('a'), rating: 2 }], () => [])
    await Promise.all([front, first, fields, last])
    // What the three would have written one after another
    expect((await readCatalog(root))?.books[0]?.rating).toBe(2)
  })

  it('keeps the last record for a book within a batch', async () => {
    await writeCatalog(root, [])
    const front = replaceCatalog(root, [])
    const first = upsertIntoCatalog(root, [{ ...makeBook('a'), rating: 1 }], () => [])
    const second = upsertIntoCatalog(root, [{ ...makeBook('a'), rating: 2 }], () => [])
    await Promise.all([front, first, second])
    expect((await readCatalog(root))?.books.map((b) => b.rating)).toEqual([2])
  })

  it('takes only its own library’s books into a batch', async () => {
    const other = mkdtempSync(join(tmpdir(), 'musaeum-catalog-other-'))
    try {
      await writeCatalog(root, [])
      await writeCatalog(other, [])
      const front = replaceCatalog(root, [])
      const mine = upsertIntoCatalog(root, [makeBook('a')], () => [])
      const theirs = upsertIntoCatalog(other, [makeBook('b')], () => [])
      await Promise.all([front, mine, theirs])
      expect(await ids()).toEqual(['a'])
      expect(await ids(other)).toEqual(['b'])
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('gives an upsert that arrives after a batch has started a write of its own', async () => {
    // The fallback runs inside the started write (no catalog yet), so an upsert
    // made from it is one that arrives mid-write
    let late: Promise<void> | undefined
    const first = upsertIntoCatalog(root, [makeBook('a')], () => {
      late = upsertIntoCatalog(root, [makeBook('late')], () => [])
      return []
    })
    await first
    await late
    expect(await ids()).toEqual(['a', 'late'])
  })

  it('settles each caller’s promise with the write that carries its books', async () => {
    await writeCatalog(root, [])
    void replaceCatalog(root, [])
    void upsertIntoCatalog(root, [makeBook('a')], () => [])
    await upsertIntoCatalog(root, [makeBook('b')], () => [])
    expect(await ids()).toEqual(['a', 'b'])
  })
})

describe('removeFromCatalog', () => {
  it('removes the entry by id', async () => {
    await writeCatalog(root, [makeBook('a'), makeBook('b')])
    await removeFromCatalog(root, 'a', () => [])
    const cat = await readCatalog(root)
    expect(cat?.books.map((b) => b.id)).toEqual(['b'])
  })
})

describe('replaceCatalog', () => {
  it('overwrites the whole catalog', async () => {
    await writeCatalog(root, [makeBook('a')])
    await replaceCatalog(root, [makeBook('x'), makeBook('y')])
    const cat = await readCatalog(root)
    expect(cat?.books.map((b) => b.id)).toEqual(['x', 'y'])
  })
})

function makeMetadataJson(id: string, title = `Book ${id}`): MetadataJson {
  return {
    id,
    title,
    sort_title: title,
    authors: [{ name: 'Jane Author', sort: 'Author, Jane' }],
    publisher: 'Orbit',
    published_date: '2011-06-02',
    language: 'en',
    description: 'desc',
    identifiers: { isbn_13: '9780316129084' },
    series: { name: 'The Expanse', index: 1, total: 9 },
    tags: ['sf'],
    cover: { full: 'cover_full.jpg', thumb: 'cover_thumb.jpg' },
    formats: ['epub', 'pdf'],
    rating: null,
    read_status: 'unread',
    date_added: '2025-01-15T10:30:00Z',
    last_modified: '2025-01-15T10:31:00Z'
  }
}

async function writeBookDir(id: string, json: MetadataJson | string): Promise<string> {
  const dir = join(root, 'books', id)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    join(dir, 'metadata.json'),
    typeof json === 'string' ? json : JSON.stringify(json),
    'utf8'
  )
  return dir
}

describe('metadataJsonToBook', () => {
  it('maps the canonical metadata.json shape onto Book', async () => {
    const dir = await writeBookDir('uuid-1', makeMetadataJson('uuid-1', 'Leviathan Wakes'))
    await fs.writeFile(join(dir, 'Leviathan Wakes.epub'), 'x'.repeat(100))
    await fs.writeFile(join(dir, 'Leviathan Wakes.pdf'), 'y'.repeat(50))
    const book = await metadataJsonToBook(
      makeMetadataJson('uuid-1', 'Leviathan Wakes'),
      'uuid-1',
      dir
    )
    expect(book).toMatchObject({
      id: 'uuid-1',
      title: 'Leviathan Wakes',
      author: 'Jane Author',
      authorSort: 'Author, Jane',
      isbn13: '9780316129084',
      seriesName: 'The Expanse',
      seriesIndex: 1,
      seriesTotal: 9,
      coverFullPath: 'cover_full.jpg',
      coverThumbPath: 'cover_thumb.jpg',
      formats: ['epub', 'pdf'],
      tags: ['sf'],
      readStatus: 'unread',
      nasPath: join('books', 'uuid-1'),
      fileSizeBytes: 150
    })
  })

  it('tolerates minimal metadata and unknown formats', async () => {
    const dir = await writeBookDir('uuid-2', { id: 'uuid-2', title: 'Bare' })
    await fs.writeFile(join(dir, 'Bare.epub'), 'x'.repeat(7))
    const book = await metadataJsonToBook(
      { id: 'uuid-2', title: 'Bare', formats: ['epub', 'cbz'] },
      'uuid-2',
      dir
    )
    expect(book.author).toBeNull()
    expect(book.formats).toEqual(['epub'])
    expect(book.readStatus).toBe('unread')
    expect(book.fileSizeBytes).toBe(7)
  })
})

describe('a co-authored book (AC25)', () => {
  it('is written as one authors element and read back to the same author string', async () => {
    const author = 'Neil Gaiman & Terry Pratchett'
    const dir = await writeBookDir('co-1', '{}')
    await writeMetadataJson(dir, {
      ...makeBook('co-1', 'Good Omens'),
      author,
      authorSort: sortableAuthor(author)
    })
    const json = JSON.parse(await fs.readFile(join(dir, 'metadata.json'), 'utf8')) as MetadataJson
    expect(json.authors).toEqual([{ name: author, sort: 'Gaiman, Neil & Pratchett, Terry' }])

    const book = await metadataJsonToBook(json, 'co-1', dir)
    expect(book.author).toBe(author)
    expect(book.authorSort).toBe('Gaiman, Neil & Pratchett, Terry')
  })
})

describe('rebuildFromBookDirs', () => {
  it('walks book dirs, writes the catalog, reports progress, skips broken folders', async () => {
    await writeBookDir('uuid-1', makeMetadataJson('uuid-1'))
    await writeBookDir('uuid-2', makeMetadataJson('uuid-2'))
    await writeBookDir('uuid-broken', '{not json')
    const seen: number[] = []
    const { books } = await rebuildFromBookDirs(root, (p) => seen.push(p.completed))
    expect(books.map((b) => b.id).sort()).toEqual(['uuid-1', 'uuid-2'])
    expect(seen).toEqual([1, 2, 3])
    const cat = await readCatalog(root)
    expect(cat?.books.map((b) => b.id).sort()).toEqual(['uuid-1', 'uuid-2'])
  })

  it('returns an empty catalog for a root with no books dir', async () => {
    const { books } = await rebuildFromBookDirs(root)
    expect(books).toEqual([])
    expect((await readCatalog(root))?.books).toEqual([])
  })

  it('rejects when books/ exists but is a file (ENOTDIR, not ENOENT)', async () => {
    await fs.writeFile(join(root, 'books'), 'not a directory', 'utf8')
    await expect(rebuildFromBookDirs(root)).rejects.toThrow()
  })

  it('dedupes two folders whose metadata.json share one id, keeping the later folder', async () => {
    await writeBookDir('uuid-aaa', makeMetadataJson('shared-id', 'First'))
    await writeBookDir('uuid-bbb', { ...makeMetadataJson('shared-id', 'Second') })
    const { books } = await rebuildFromBookDirs(root)
    expect(books.map((b) => b.id)).toEqual(['shared-id'])
    expect(books[0]!.title).toBe('Second')
    const cat = await readCatalog(root)
    expect(cat?.books.length).toBe(1)
  })

  // The cancel contract, in two halves: the loop's own check, and the one after
  // it that catches a cancel arriving while the final folder is being read. The
  // guarantee both rest on is that `replaceCatalog` is the walk's *only* write —
  // which is why a full library can be abandoned after 20 minutes at no cost
  // (measured: 1,281 s for 7,101 folders over SMB).
  it('returns nothing and writes nothing when canceled mid-walk', async () => {
    await writeBookDir('uuid-1', makeMetadataJson('uuid-1'))
    await writeBookDir('uuid-2', makeMetadataJson('uuid-2'))
    await writeBookDir('uuid-3', makeMetadataJson('uuid-3'))

    let ticks = 0
    const { books } = await rebuildFromBookDirs(
      root,
      () => ticks++,
      () => ticks >= 1
    )

    expect(books).toEqual([])
    expect(ticks).toBe(1)
    // Nothing written: no catalog at all, since this root never had one
    expect(await readCatalog(root)).toBeNull()
  })

  it('returns nothing when the cancel lands after the last folder', async () => {
    await writeBookDir('uuid-1', makeMetadataJson('uuid-1'))
    await writeBookDir('uuid-2', makeMetadataJson('uuid-2'))

    let ticks = 0
    const { books } = await rebuildFromBookDirs(
      root,
      () => ticks++,
      () => ticks >= 2
    )

    expect(books).toEqual([])
    expect(ticks).toBe(2)
    expect(await readCatalog(root)).toBeNull()
  })

  it('leaves an existing catalog byte-identical when canceled', async () => {
    await writeBookDir('uuid-1', makeMetadataJson('uuid-1'))
    const { books: first } = await rebuildFromBookDirs(root)
    expect(first.map((b) => b.id)).toEqual(['uuid-1'])
    const raw = await fs.readFile(join(root, 'catalog.json'), 'utf8')

    // A second folder the canceled walk was about to adopt: the catalog must
    // still not mention it afterwards
    await writeBookDir('uuid-2', makeMetadataJson('uuid-2'))
    let ticks = 0
    await rebuildFromBookDirs(
      root,
      () => ticks++,
      () => ticks >= 1
    )

    expect(await fs.readFile(join(root, 'catalog.json'), 'utf8')).toBe(raw)
    expect((await readCatalog(root))?.books.map((b) => b.id)).toEqual(['uuid-1'])
  })
})

describe('writeMetadataJson atomicity', () => {
  async function bookDir(id: string): Promise<string> {
    const dir = join(root, 'books', id)
    await fs.mkdir(dir, { recursive: true })
    return dir
  }

  // The scratch name is unique per call (pid + a per-process counter, not a
  // fixed `.part` suffix — see the comment at its use site in importer.ts),
  // so simulating an interrupted write means pre-occupying the exact path the
  // *next* call will pick, which `peekNextScratchId` predicts without
  // consuming it.
  function nextScratchPath(dir: string): string {
    return join(dir, `metadata.json.${process.pid}.${peekNextScratchId()}.part`)
  }

  it('leaves no scratch file behind after a successful write', async () => {
    const dir = await bookDir('atomic-1')
    await writeMetadataJson(dir, makeBook('atomic-1'))

    const leftovers = (await fs.readdir(dir)).filter((f) => f.includes('.part'))
    expect(leftovers).toEqual([])
    expect(JSON.parse(await fs.readFile(join(dir, 'metadata.json'), 'utf8')).id).toBe('atomic-1')
  })

  it('leaves the previous metadata.json intact when the write is interrupted', async () => {
    const dir = await bookDir('atomic-2')
    await writeMetadataJson(dir, makeBook('atomic-2', 'First Title'))
    const before = await fs.readFile(join(dir, 'metadata.json'), 'utf8')

    // Interrupt the write where the .part scheme means it can only be
    // interrupted: the scratch file, before the rename. A directory in its
    // place fails the write (EISDIR) at exactly that point, which is what a
    // crash or a killed process mid-write looks like to the next reader.
    await fs.mkdir(nextScratchPath(dir))
    await expect(writeMetadataJson(dir, makeBook('atomic-2', 'Second Title'))).rejects.toThrow()

    // The canonical record still parses and still holds the old content — a
    // plain fs.writeFile would have truncated it into an unparsable stub, and
    // rebuildFromBookDirs would then drop the book from the catalog entirely.
    const after = await fs.readFile(join(dir, 'metadata.json'), 'utf8')
    expect(after).toBe(before)
    expect(JSON.parse(after).title).toBe('First Title')
  })

  it('keeps a rebuild walk seeing the previous book after an interrupted write', async () => {
    const dir = await bookDir('atomic-3')
    await writeMetadataJson(dir, makeBook('atomic-3', 'Survivor'))
    await fs.mkdir(nextScratchPath(dir))
    await expect(writeMetadataJson(dir, makeBook('atomic-3', 'Interrupted'))).rejects.toThrow()

    const { books } = await rebuildFromBookDirs(root)
    expect(books.map((b) => b.id)).toEqual(['atomic-3'])
    expect(books[0]!.title).toBe('Survivor')
  })
})

describe('reading state propagation', () => {
  it('survives a metadata.json round-trip', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'musaeum-rs-'))
    const book = makeBook('rs-1')
    book.readingState = {
      position: 'epubcfi(/6/4!/2/10)',
      percent: 0.42,
      updatedAt: '2026-08-13T10:00:00Z'
    }

    await writeMetadataJson(dir, book)
    const json = JSON.parse(await fs.readFile(join(dir, 'metadata.json'), 'utf8')) as MetadataJson
    const restored = await metadataJsonToBook(json, 'rs-1', dir)

    expect(restored.readingState).toEqual(book.readingState)
  })

  it('reads as null when metadata.json predates reading state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'musaeum-rs-'))
    const restored = await metadataJsonToBook({ id: 'rs-2', title: 'Old Book' }, 'rs-2', dir)
    expect(restored.readingState).toBeNull()
  })

  it('rejects a malformed reading_state rather than trusting it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'musaeum-rs-'))
    const restored = await metadataJsonToBook(
      {
        id: 'rs-3',
        title: 'Broken',
        reading_state: { percent: 5, position: 12 }
      } as unknown as MetadataJson,
      'rs-3',
      dir
    )
    // percent clamps into range; a non-string position is discarded
    expect(restored.readingState).toEqual({ position: null, percent: 1, updatedAt: '' })
  })
})

describe('owned_fields on the record', () => {
  it('reads owned_fields from metadata.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'musaeum-of-'))
    const book = await metadataJsonToBook(
      { id: 'a', title: 'T', owned_fields: { author: '2026-10-11T10:00:00.000Z' } },
      'a',
      dir
    )
    expect(book.ownedFields).toEqual({ author: '2026-10-11T10:00:00.000Z' })
  })

  it('reads as no locks when metadata.json predates owned_fields', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'musaeum-of-'))
    const book = await metadataJsonToBook({ id: 'a', title: 'T' }, 'a', dir)
    expect(book.ownedFields).toEqual({})
  })

  it.each([
    ['a string', 'x'],
    ['an array', ['author']],
    ['null', null],
    ['a bad member', { author: 5, nope: 'x' }]
  ])('degrades a corrupt owned_fields (%s) to no locks (Review Focus 1)', async (_name, bad) => {
    const dir = mkdtempSync(join(tmpdir(), 'musaeum-of-'))
    const book = await metadataJsonToBook({ id: 'a', title: 'T', owned_fields: bad }, 'a', dir)
    expect(book.ownedFields).toEqual({})
  })

  it('validates owned_fields on a catalog entry too', async () => {
    await writeCatalog(root, [{ ...makeBook('a'), ownedFields: 'garbage' as never }])
    expect((await readCatalog(root))!.books[0]!.ownedFields).toEqual({})
  })

  it('keeps a well-formed owned_fields on a catalog entry', async () => {
    const ownedFields = { author: '2026-10-11T10:00:00.000Z' }
    await writeCatalog(root, [{ ...makeBook('a'), ownedFields }])
    expect((await readCatalog(root))!.books[0]!.ownedFields).toEqual(ownedFields)
  })

  it('survives a metadata.json round-trip', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'musaeum-of-'))
    const book = { ...makeBook('a'), ownedFields: { author: '2026-10-11T10:00:00.000Z' } }
    await writeMetadataJson(dir, book)
    const json = JSON.parse(await fs.readFile(join(dir, 'metadata.json'), 'utf8')) as MetadataJson
    expect((await metadataJsonToBook(json, 'a', dir)).ownedFields).toEqual(book.ownedFields)
  })
})

describe('read_status_at (portable decisions D5)', () => {
  it('reads the record member, and reads an absent one as no clock', async () => {
    const withClock = await metadataJsonToBook(
      { id: 'a', title: 'A', read_status: 'read', read_status_at: '2026-10-13T09:00:00.000Z' },
      'a',
      root
    )
    expect(withClock.readStatusAt).toBe('2026-10-13T09:00:00.000Z')

    const without = await metadataJsonToBook(
      { id: 'b', title: 'B', read_status: 'read' },
      'b',
      root
    )
    expect(without.readStatusAt).toBeNull()
  })

  it('reads a hand-edited non-string as no clock, never a throw', async () => {
    const bad = { id: 'c', title: 'C', read_status_at: 42 } as unknown as MetadataJson
    await expect(metadataJsonToBook(bad, 'c', root)).resolves.toMatchObject({ readStatusAt: null })
  })

  it('writes the clock the book carries, and round-trips it back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'musaeum-rsa-'))
    await writeMetadataJson(dir, {
      ...makeBook('rt'),
      readStatus: 'reading',
      readStatusAt: '2026-10-13T09:00:00.000Z'
    })

    const written = JSON.parse(
      await fs.readFile(join(dir, 'metadata.json'), 'utf8')
    ) as MetadataJson
    expect(written.read_status_at).toBe('2026-10-13T09:00:00.000Z')

    const back = await metadataJsonToBook(written, 'rt', dir)
    expect(back.readStatusAt).toBe('2026-10-13T09:00:00.000Z')
    rmSync(dir, { recursive: true, force: true })
  })
})
