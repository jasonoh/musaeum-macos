import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CatalogEntry } from '@shared/ai-figures.types'
import { canPrice } from '@ask/book-cost'
import { resolveFigures } from '@ask/model-figures'
import { ensureCatalog, ensureCatalogOutcome, readCachedCatalog } from './ai-catalog'

const HOUR = 3_600_000
const NOW = 1_800_000_000_000
const file = (): string => join(app.getPath('userData'), 'ai-model-catalog.json')

const OLD: CatalogEntry[] = [
  {
    id: 'a/old',
    contextWindow: 1000,
    inputPerMTok: 1,
    outputPerMTok: 2,
    cachedInputPerMTok: null
  }
]

function writeCache(fetchedAt: number): void {
  mkdirSync(app.getPath('userData'), { recursive: true })
  writeFileSync(file(), JSON.stringify({ fetchedAt, entries: OLD }))
}

function okFetch(): typeof fetch {
  return vi.fn(async () =>
    Response.json({
      data: [
        {
          id: 'b/new',
          context_length: 2000,
          pricing: { prompt: '0.000001', completion: '0.000002' }
        }
      ]
    })
  ) as unknown as typeof fetch
}

beforeEach(() => rmSync(file(), { recursive: true, force: true }))
afterEach(() => rmSync(file(), { recursive: true, force: true }))

describe('ensureCatalog', () => {
  it('serves a cache younger than a day without fetching', async () => {
    writeCache(NOW - HOUR)
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const got = await ensureCatalog({ now: NOW, fetchImpl })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(got?.entries).toEqual(OLD)
  })

  it('refetches a cache older than a day and rewrites it', async () => {
    writeCache(NOW - 25 * HOUR)
    const fetchImpl = okFetch()
    const got = await ensureCatalog({ now: NOW, fetchImpl })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(got?.entries[0]?.id).toBe('b/new')
    expect(JSON.parse(readFileSync(file(), 'utf8')).fetchedAt).toBe(NOW)
  })

  it('keeps the stale cache when the fetch fails', async () => {
    writeCache(NOW - 25 * HOUR)
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch
    const got = await ensureCatalog({ now: NOW, fetchImpl })
    expect(got?.entries).toEqual(OLD)
    expect(got?.fetchedAt).toBe(NOW - 25 * HOUR)
  })

  it('keeps the stale cache when the body holds no models', async () => {
    writeCache(NOW - 25 * HOUR)
    const fetchImpl = vi.fn(async () => Response.json({ data: [] })) as unknown as typeof fetch
    const got = await ensureCatalog({ now: NOW, fetchImpl })
    expect(got?.entries).toEqual(OLD)
  })

  it('answers null with no cache and a failed fetch', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch
    expect(await ensureCatalog({ now: NOW, fetchImpl })).toBeNull()
  })

  it('validates cached entries instead of trusting their shape', async () => {
    mkdirSync(app.getPath('userData'), { recursive: true })
    writeFileSync(
      file(),
      JSON.stringify({
        fetchedAt: NOW,
        entries: [null, { id: 'a/b' }, { id: 'c/d', inputPerMTok: 'x' }]
      })
    )
    const read = readCachedCatalog()
    expect(read?.entries.map((e) => e.id)).toEqual(['a/b', 'c/d'])
    expect(read?.entries[1]).toMatchObject({ inputPerMTok: null, contextWindow: null })
    const figures = resolveFigures({
      modelId: 'a/b',
      isLocal: false,
      endpointIsOpenRouter: false,
      override: null,
      catalog: read,
      localHint: null
    })
    expect(figures.source).toBe('catalog')
    expect(canPrice(figures)).toBe(false)
  })

  it('returns the fresh entries even when the cache cannot be written', async () => {
    writeCache(NOW - 25 * HOUR)
    // A directory where the cache file belongs: the rename onto it fails.
    rmSync(file(), { recursive: true, force: true })
    mkdirSync(file())
    const got = await ensureCatalog({ now: NOW, fetchImpl: okFetch() })
    expect(got?.entries[0]?.id).toBe('b/new')
    expect(got?.fetchedAt).toBe(NOW)
    rmSync(file(), { recursive: true, force: true })
  })

  it('shares one fetch between concurrent callers', async () => {
    writeCache(NOW - 25 * HOUR)
    const fetchImpl = okFetch()
    const [a, b] = await Promise.all([
      ensureCatalog({ now: NOW, fetchImpl }),
      ensureCatalog({ now: NOW, fetchImpl })
    ])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(a?.entries[0]?.id).toBe('b/new')
    expect(b?.entries[0]?.id).toBe('b/new')
  })

  it('says whether the fetch failed', async () => {
    writeCache(NOW - 25 * HOUR)
    const bad = vi.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch
    expect(await ensureCatalogOutcome({ now: NOW, fetchImpl: bad })).toMatchObject({
      failed: true,
      catalog: { entries: OLD }
    })
    expect((await ensureCatalogOutcome({ now: NOW, fetchImpl: okFetch() })).failed).toBe(false)
    writeCache(NOW - HOUR)
    expect((await ensureCatalogOutcome({ now: NOW })).failed).toBe(false)
  })

  it('treats a corrupt cache file as no cache', async () => {
    mkdirSync(app.getPath('userData'), { recursive: true })
    writeFileSync(file(), 'not json')
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch
    expect(readCachedCatalog()).toBeNull()
    expect(await ensureCatalog({ now: NOW, fetchImpl })).toBeNull()
  })
})
