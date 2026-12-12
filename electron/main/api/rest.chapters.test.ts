import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeBook } from '../../../test/helpers/book'
import * as aiCatalog from '../services/ai-catalog'
import { resetBookSectionsCacheForTests } from '../services/book-sections'
import * as db from '../services/db'
import * as nas from '../services/nas-manager'
import * as reflow from '../services/reflow'
import * as sidecar from '../services/sidecar'
import { createRestApiServer } from './rest'

/**
 * `GET /api/books/{id}/ask/chapters` over the REAL `book-sections` and `ai`
 * services, with only the sidecar mocked (phone book rung, slice 3a). The
 * route's own rules — GET only, offline before any read, never a reflow, never
 * the catalog — are what a unit test of the payload cannot see.
 */
vi.mock('../services/sidecar', () => ({
  assertAvailable: vi.fn(),
  call: vi.fn(),
  onNotification: vi.fn(() => () => {})
}))

vi.mock('../services/nas-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/nas-manager')>()
  return { ...actual, isOnline: vi.fn(() => true) }
})

const TOKEN = 'a1b2c3d4'.repeat(8)

const SECTIONS = {
  sections: [
    { href: 'OEBPS/c1.xhtml', text: 'Call me Ishmael. Some years ago.' },
    { href: 'OEBPS/c2.xhtml', text: 'The carpet-bag.' }
  ],
  toc: [
    { label: 'Loomings', href: 'OEBPS/c1.xhtml', depth: 0 },
    { label: 'The Carpet-Bag', href: 'OEBPS/c2.xhtml#top', depth: 0 }
  ]
}

describe('GET /api/books/{id}/ask/chapters', () => {
  let server: Server
  let base: string
  let root: string

  beforeEach(async () => {
    resetBookSectionsCacheForTests()
    vi.mocked(sidecar.call)
      .mockReset()
      .mockResolvedValue(SECTIONS as never)
    root = mkdtempSync(join(tmpdir(), 'musaeum-rest-chapters-'))
    await nas.setLibraryRoot(root)
    vi.mocked(nas.isOnline).mockReturnValue(true)
    db.setConfig('ai_model', 'gpt-x')
    mkdirSync(join(root, 'books', 'b1'), { recursive: true })
    writeFileSync(join(root, 'books', 'b1', 'Book.epub'), 'epub bytes')
    db.insertBook({ ...makeBook('b1'), nasPath: 'books/b1', formats: ['epub'] })

    server = createRestApiServer({ enabled: true, port: 0, bind: '127.0.0.1', token: TOKEN })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    db.deleteConfig('ai_model')
    for (const id of ['b1', 'p1']) db.deleteBook(id)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  })

  const request = (path: string, method = 'GET') =>
    fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}` } })

  it('answers 200 with the payload for an EPUB book', async () => {
    const res = await request('/api/books/b1/ask/chapters')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      chapters: { key: string; label: string; href: string; tokens: number }[]
      model: string
    }
    expect(body.model).toBe('gpt-x')
    expect(body.chapters.map((c) => [c.key, c.label, c.href])).toEqual([
      ['s0', 'Loomings', 'OEBPS/c1.xhtml'],
      ['s1', 'The Carpet-Bag', 'OEBPS/c2.xhtml']
    ])
    expect(body.chapters.every((c) => c.tokens > 0)).toBe(true)
    expect(Object.keys(body).sort()).toEqual([
      'chapters',
      'figures',
      'isLocal',
      'model',
      'priceSource',
      'thresholdUsd'
    ])
  })

  it('answers 404 not found to HEAD and to POST', async () => {
    for (const method of ['HEAD', 'POST']) {
      const res = await request('/api/books/b1/ask/chapters', method)
      expect(res.status).toBe(404)
      if (method === 'POST') expect(await res.json()).toEqual({ error: 'not found' })
    }
    expect(sidecar.call).not.toHaveBeenCalled()
  })

  it('answers 503 library offline with Retry-After, and never asks the sidecar', async () => {
    vi.mocked(nas.isOnline).mockReturnValue(false)
    const res = await request('/api/books/b1/ask/chapters')
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('5')
    expect(await res.json()).toEqual({ error: 'library offline' })
    expect(sidecar.call).not.toHaveBeenCalled()
  })

  it('answers 404 not found for an unknown book', async () => {
    const res = await request('/api/books/nope/ask/chapters')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not found' })
  })

  it('answers 404 no text for a PDF-only book with no reflow, never starting one', async () => {
    mkdirSync(join(root, 'books', 'p1'), { recursive: true })
    writeFileSync(join(root, 'books', 'p1', 'Book.pdf'), '%PDF-1.4\n')
    db.insertBook({ ...makeBook('p1'), nasPath: 'books/p1', formats: ['pdf'] })
    const ensure = vi.spyOn(reflow, 'ensure')

    const res = await request('/api/books/p1/ask/chapters')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'no text' })
    expect(ensure).not.toHaveBeenCalled()
    expect(sidecar.call).not.toHaveBeenCalled()
    expect(existsSync(join(root, 'books', 'p1', 'derived'))).toBe(false)
  })

  it('answers 404 no text when the sidecar refuses the file', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(sidecar.call).mockResolvedValue({ error: 'this book is DRM-protected' } as never)
    const res = await request('/api/books/b1/ask/chapters')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'no text' })
  })

  it('answers 500 internal when the sidecar rejects', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(sidecar.call).mockRejectedValue(new Error('sidecar down'))
    const res = await request('/api/books/b1/ask/chapters')
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'internal' })
  })

  it('never fetches the catalog', async () => {
    const outcome = vi.spyOn(aiCatalog, 'ensureCatalogOutcome')
    const fetchSpy = vi.fn(() => Promise.reject(new Error('network is off limits')))
    const real = globalThis.fetch
    // The test's own client needs the real fetch; only a call to a foreign host fails
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith(base) ? real(input, init) : fetchSpy()
    )
    const res = await request('/api/books/b1/ask/chapters')
    expect(res.status).toBe(200)
    expect(outcome).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('answers 200 with null model, figures and priceSource when no model is set', async () => {
    db.deleteConfig('ai_model')
    const saved = process.env.MUSAEUM_AI_MODEL
    delete process.env.MUSAEUM_AI_MODEL
    try {
      const res = await request('/api/books/b1/ask/chapters')
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.model).toBeNull()
      expect(body.figures).toBeNull()
      expect(body.priceSource).toBeNull()
    } finally {
      if (saved !== undefined) process.env.MUSAEUM_AI_MODEL = saved
    }
  })
})
