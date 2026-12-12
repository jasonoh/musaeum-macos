import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { parseCatalog } from '@ask/model-figures'
import type { CatalogEntry } from '@shared/ai-figures.types'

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
    return { fetchedAt, entries: entries as CatalogEntry[] }
  } catch {
    return null
  }
}

function writeCache(cache: CachedCatalog): void {
  const path = cachePath()
  mkdirSync(app.getPath('userData'), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(cache))
  renameSync(tmp, path)
}

export async function ensureCatalog(
  opts: { now?: number; fetchImpl?: typeof fetch } = {}
): Promise<CachedCatalog | null> {
  const now = opts.now ?? Date.now()
  const cached = readCachedCatalog()
  if (cached && now - cached.fetchedAt < CATALOG_MAX_AGE_MS) return cached
  try {
    const url = process.env.MUSAEUM_AI_CATALOG_URL || CATALOG_URL
    const res = await (opts.fetchImpl ?? fetch)(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const entries = parseCatalog(await res.json())
    if (entries.length === 0) throw new Error('no models in the response')
    const fresh = { entries, fetchedAt: now }
    writeCache(fresh)
    return fresh
  } catch (err) {
    console.warn(`[ai] catalog fetch failed: ${err instanceof Error ? err.message : String(err)}`)
    return cached
  }
}
