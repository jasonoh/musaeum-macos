import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import type { CatalogEntry } from '@shared/ai-figures.types'
import { normalizeCatalogEntry, parseCatalog } from '@ask/model-figures'

/**
 * OpenRouter's public model list, cached in `userData` — the data source behind
 * the Ask panel's context window and prices
 * (`docs/superpowers/specs/2026-12-12-ask-with-book-text-design.md` D2).
 *
 * Rules this file keeps:
 *
 * 1. **It is the only network call for figures, and the caller decides when.**
 *    `ensureCatalog` fetches at most once per `CATALOG_MAX_AGE_MS`; nothing here
 *    runs at launch, and `ai.ts` never calls it for a loopback endpoint.
 * 2. **It never throws and never makes things worse.** A failed or empty fetch
 *    keeps the stale cache rather than overwriting it with nothing; a corrupt
 *    cache file reads as no cache.
 * 3. **The cache is machine-local** (`userData`, never the library), written
 *    temp-then-rename so a crash cannot leave half a file.
 *
 * `MUSAEUM_AI_CATALOG_URL` replaces `CATALOG_URL` for tests and live checks
 * against a stub server; it is read at call time and is not a user setting.
 */

export const CATALOG_URL = 'https://openrouter.ai/api/v1/models'
export const CATALOG_MAX_AGE_MS = 86_400_000
const FETCH_TIMEOUT_MS = 15_000

export interface CachedCatalog {
  entries: CatalogEntry[]
  fetchedAt: number
}

const cachePath = (): string => join(app.getPath('userData'), 'ai-model-catalog.json')

export function readCachedCatalog(): CachedCatalog | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(cachePath(), 'utf8'))
    if (typeof raw !== 'object' || raw === null) return null
    const { fetchedAt, entries } = raw as { fetchedAt?: unknown; entries?: unknown }
    if (typeof fetchedAt !== 'number' || !Array.isArray(entries)) return null
    // Validated, not cast: an older build's shape or a hand edit must not throw
    // in `normalizeModelId` or read a missing price as free.
    return {
      fetchedAt,
      entries: entries.flatMap((e) => {
        const entry = normalizeCatalogEntry(e)
        return entry ? [entry] : []
      })
    }
  } catch {
    return null
  }
}

let tmpCounter = 0

function writeCache(cache: CachedCatalog): void {
  const path = cachePath()
  mkdirSync(app.getPath('userData'), { recursive: true })
  // Unique per write, so two writers can never rename each other's half file.
  const tmp = `${path}.${process.pid}.${++tmpCounter}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(cache))
    renameSync(tmp, path)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}

export interface CatalogOutcome {
  catalog: CachedCatalog | null
  /** True when a fetch was needed and failed — the catalog is then the stale cache, or null. */
  failed: boolean
}

let inflight: Promise<CatalogOutcome> | null = null

/** Same as `ensureCatalog`, plus whether the fetch failed; concurrent callers share one fetch. */
export function ensureCatalogOutcome(
  opts: { now?: number; fetchImpl?: typeof fetch } = {}
): Promise<CatalogOutcome> {
  const cached = readCachedCatalog()
  const now = opts.now ?? Date.now()
  if (cached && now - cached.fetchedAt < CATALOG_MAX_AGE_MS) {
    return Promise.resolve({ catalog: cached, failed: false })
  }
  inflight ??= fetchCatalog(now, cached, opts.fetchImpl).finally(() => {
    inflight = null
  })
  return inflight
}

export async function ensureCatalog(
  opts: { now?: number; fetchImpl?: typeof fetch } = {}
): Promise<CachedCatalog | null> {
  return (await ensureCatalogOutcome(opts)).catalog
}

async function fetchCatalog(
  now: number,
  cached: CachedCatalog | null,
  fetchImpl: typeof fetch = fetch
): Promise<CatalogOutcome> {
  let fresh: CachedCatalog
  try {
    const url = process.env.MUSAEUM_AI_CATALOG_URL || CATALOG_URL
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const entries = parseCatalog(await res.json())
    if (entries.length === 0) throw new Error('no models in the response')
    fresh = { entries, fetchedAt: now }
  } catch (err) {
    console.warn(`[ai] catalog fetch failed: ${err instanceof Error ? err.message : String(err)}`)
    return { catalog: cached, failed: true }
  }
  // The data is good even when the disk is not: a failed write must not throw it away.
  try {
    writeCache(fresh)
  } catch (err) {
    console.warn(
      `[ai] catalog cache write failed: ${err instanceof Error ? err.message : String(err)}`
    )
  }
  return { catalog: fresh, failed: false }
}
