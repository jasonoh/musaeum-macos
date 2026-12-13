import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeBook } from '../../../test/helpers/book'
import {
  BOOK_SECTIONS_CACHE_SIZE,
  BOOK_SECTIONS_TIMEOUT_MS,
  readBookSections,
  resetBookSectionsCacheForTests
} from './book-sections'
import * as db from './db'
import * as nas from './nas-manager'
import * as sidecar from './sidecar'

vi.mock('./sidecar', () => ({
  assertAvailable: vi.fn(),
  call: vi.fn(),
  onNotification: vi.fn(() => () => {})
}))

vi.mock('./nas-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./nas-manager')>()
  return { ...actual, isOnline: vi.fn(() => true) }
})

const OK = {
  sections: [{ href: 'c1.xhtml', text: 'Call me Ishmael.' }],
  toc: [{ label: 'One', href: 'c1.xhtml', depth: 0 }]
}

describe('readBookSections', () => {
  let root: string

  beforeEach(async () => {
    resetBookSectionsCacheForTests()
    vi.mocked(sidecar.call)
      .mockReset()
      .mockResolvedValue(OK as never)
    root = mkdtempSync(join(tmpdir(), 'musaeum-book-sections-'))
    await nas.setLibraryRoot(root)
    vi.mocked(nas.isOnline).mockReturnValue(true)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    for (const id of ['b1', 'b2', 'b3', 'b4', 'b5', 'b1\nforged']) db.deleteBook(id)
    rmSync(root, { recursive: true, force: true })
  })

  // `resolveBookFile` answers the path it was built from (it realpaths only to
  // check containment), so the expected path is the plain join, not a realpath.
  /** A book on disk, one file per name given, and its row. */
  function addBook(id: string, files: string[], formats: ('epub' | 'pdf' | 'mobi')[]): string {
    const dir = join(root, 'books', id)
    mkdirSync(dir, { recursive: true })
    for (const f of files) {
      mkdirSync(join(dir, f, '..'), { recursive: true })
      writeFileSync(join(dir, f), `bytes of ${f}`)
    }
    db.insertBook({ ...makeBook(id), nasPath: `books/${id}`, formats })
    return dir
  }

  it('an unknown book is unknown-book, and the sidecar is never asked', async () => {
    expect(await readBookSections('nope')).toEqual({ ok: false, reason: 'unknown-book' })
    expect(sidecar.call).not.toHaveBeenCalled()
  })

  it('a book with an EPUB is read from the EPUB', async () => {
    const dir = addBook('b1', ['Book.epub'], ['epub'])
    expect(await readBookSections('b1')).toEqual({ ok: true, value: OK })
    expect(sidecar.call).toHaveBeenCalledWith(
      'book_sections',
      { path: join(dir, 'Book.epub') },
      BOOK_SECTIONS_TIMEOUT_MS
    )
  })

  it('a book with both a PDF and an EPUB is read from the EPUB', async () => {
    const dir = addBook('b1', ['Book.pdf', 'Book.epub', 'derived/reflow.epub'], ['pdf', 'epub'])
    await readBookSections('b1')
    expect(sidecar.call).toHaveBeenCalledWith(
      'book_sections',
      { path: join(dir, 'Book.epub') },
      BOOK_SECTIONS_TIMEOUT_MS
    )
  })

  it('a PDF-only book with a produced reflow is read from derived/reflow.epub', async () => {
    const dir = addBook('b1', ['Book.pdf', 'derived/reflow.epub'], ['pdf'])
    expect(await readBookSections('b1')).toEqual({ ok: true, value: OK })
    expect(sidecar.call).toHaveBeenCalledWith(
      'book_sections',
      { path: join(dir, 'derived', 'reflow.epub') },
      BOOK_SECTIONS_TIMEOUT_MS
    )
  })

  it('a PDF-only book with no produced reflow is no-text, and the sidecar is never asked', async () => {
    addBook('b1', ['Book.pdf'], ['pdf'])
    expect(await readBookSections('b1')).toEqual({ ok: false, reason: 'no-text' })
    expect(sidecar.call).not.toHaveBeenCalled()
  })

  it('a book with neither an EPUB nor a PDF is no-text, even beside a stray reflow file', async () => {
    addBook('b1', ['Book.mobi', 'derived/reflow.epub'], ['mobi'])
    expect(await readBookSections('b1')).toEqual({ ok: false, reason: 'no-text' })
    expect(sidecar.call).not.toHaveBeenCalled()
  })

  it('a sidecar refusal ({ error }) is no-text, and the sentence is logged', async () => {
    addBook('b1', ['Book.epub'], ['epub'])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(sidecar.call).mockResolvedValue({ error: 'this book is DRM-protected' } as never)
    expect(await readBookSections('b1')).toEqual({ ok: false, reason: 'no-text' })
    expect(warn).toHaveBeenCalledWith('[book-sections] b1: this book is DRM-protected')
  })

  it('a book id with a newline is logged escaped, on one line', async () => {
    addBook('b1\nforged', ['Book.epub'], ['epub'])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(sidecar.call).mockResolvedValue({ error: 'this book is DRM-protected' } as never)
    expect(await readBookSections('b1\nforged')).toEqual({ ok: false, reason: 'no-text' })
    const line = String(warn.mock.calls[0]?.[0])
    expect(line).toContain('b1\\nforged')
    expect(line).not.toContain('\n')
  })

  it('a sidecar rejection rejects', async () => {
    addBook('b1', ['Book.epub'], ['epub'])
    vi.mocked(sidecar.call).mockRejectedValue(new Error('sidecar down'))
    await expect(readBookSections('b1')).rejects.toThrow('sidecar down')
  })

  it('a second read of an unchanged file is served from the cache', async () => {
    addBook('b1', ['Book.epub'], ['epub'])
    await readBookSections('b1')
    expect(await readBookSections('b1')).toEqual({ ok: true, value: OK })
    expect(sidecar.call).toHaveBeenCalledTimes(1)
  })

  it('a file whose mtime or size changed is read again', async () => {
    const dir = addBook('b1', ['Book.epub'], ['epub'])
    await readBookSections('b1')
    const file = join(dir, 'Book.epub')
    writeFileSync(file, 'different, and longer, bytes')
    const later = new Date(Date.now() + 60_000)
    utimesSync(file, later, later)
    await readBookSections('b1')
    expect(sidecar.call).toHaveBeenCalledTimes(2)
  })

  it('a file whose size alone changed is read again', async () => {
    const dir = addBook('b1', ['Book.epub'], ['epub'])
    const file = join(dir, 'Book.epub')
    const when = new Date(Date.now() - 60_000)
    utimesSync(file, when, when)
    await readBookSections('b1')
    writeFileSync(file, 'different, and longer, bytes')
    utimesSync(file, when, when)
    await readBookSections('b1')
    expect(sidecar.call).toHaveBeenCalledTimes(2)
  })

  it('a file whose mtime alone changed is read again', async () => {
    const dir = addBook('b1', ['Book.epub'], ['epub'])
    const file = join(dir, 'Book.epub')
    await readBookSections('b1')
    const later = new Date(Date.now() + 60_000)
    utimesSync(file, later, later)
    await readBookSections('b1')
    expect(sidecar.call).toHaveBeenCalledTimes(2)
  })

  it('the cache holds four books and evicts the oldest', async () => {
    expect(BOOK_SECTIONS_CACHE_SIZE).toBe(4)
    const ids = ['b1', 'b2', 'b3', 'b4', 'b5']
    for (const id of ids) addBook(id, ['Book.epub'], ['epub'])
    for (const id of ids) await readBookSections(id)
    expect(sidecar.call).toHaveBeenCalledTimes(5)
    await readBookSections('b1')
    expect(sidecar.call).toHaveBeenCalledTimes(6)
  })

  it('two concurrent reads of an uncached book ask the sidecar once', async () => {
    addBook('b1', ['Book.epub'], ['epub'])
    let release!: (v: never) => void
    vi.mocked(sidecar.call).mockReturnValue(new Promise((r) => (release = r as never)))
    const a = readBookSections('b1')
    const b = readBookSections('b1')
    await vi.waitFor(() => expect(sidecar.call).toHaveBeenCalled())
    release(OK as never)
    expect(await a).toEqual({ ok: true, value: OK })
    expect(await b).toEqual({ ok: true, value: OK })
    expect(sidecar.call).toHaveBeenCalledTimes(1)
  })

  it('a rejected read reaches both waiters and is not remembered', async () => {
    addBook('b1', ['Book.epub'], ['epub'])
    let fail!: (e: Error) => void
    const pending = new Promise<never>((_, rej) => (fail = rej))
    vi.mocked(sidecar.call).mockReturnValueOnce(pending).mockReturnValueOnce(pending)
    const a = readBookSections('b1')
    const b = readBookSections('b1')
    const settled = Promise.allSettled([a, b])
    await vi.waitFor(() => expect(sidecar.call).toHaveBeenCalled())
    fail(new Error('sidecar down'))
    const [ra, rb] = await settled
    expect(ra.status).toBe('rejected')
    expect(rb.status).toBe('rejected')
    const before = vi.mocked(sidecar.call).mock.calls.length
    vi.mocked(sidecar.call)
      .mockReset()
      .mockResolvedValue(OK as never)
    expect(await readBookSections('b1')).toEqual({ ok: true, value: OK })
    expect(sidecar.call).toHaveBeenCalledTimes(1)
    expect(before).toBeGreaterThan(0)
  })

  it('a read after the file changed does not join the earlier read', async () => {
    const dir = addBook('b1', ['Book.epub'], ['epub'])
    let release!: (v: never) => void
    vi.mocked(sidecar.call).mockReturnValueOnce(new Promise((r) => (release = r as never)))
    const a = readBookSections('b1')
    await vi.waitFor(() => expect(sidecar.call).toHaveBeenCalledTimes(1))
    const file = join(dir, 'Book.epub')
    writeFileSync(file, 'different, and longer, bytes')
    const later = new Date(Date.now() + 60_000)
    utimesSync(file, later, later)
    const b = readBookSections('b1')
    await vi.waitFor(() => expect(sidecar.call).toHaveBeenCalledTimes(2))
    release(OK as never)
    await a
    await b
  })
})
