/**
 * Model figures — the context window and prices the Ask panel gates and prices
 * a book-text send against (`docs/superpowers/specs/2026-12-12-ask-with-book-text-design.md` D2).
 *
 * Pure on purpose: the main process fetches and caches OpenRouter's public
 * catalog, the renderer shows the result, and both call these four functions.
 * No I/O, no vendor branch — the catalog is a data source, and a model that
 * does not match **exactly one** entry falls to manual entry rather than
 * guessing a price.
 */
import type {
  CatalogEntry,
  FiguresSource,
  ModelFigures,
  ModelOverride
} from '@shared/ai-figures.types'

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

/**
 * Dollars-per-token string → dollars per million tokens. OpenRouter uses a
 * negative price ("-1") for variable-priced routers; that is no price, not a
 * refund. `toPrecision` strips the float noise of ×1e6 (1.25, not 1.2500000000000002).
 */
function perMTok(v: unknown): number | null {
  const n = typeof v === 'string' || typeof v === 'number' ? Number(v) : NaN
  if (v === '' || !Number.isFinite(n) || n < 0) return null
  return Number((n * 1e6).toPrecision(12))
}

/** Reads the catalog body; skips malformed rows, never throws. */
export function parseCatalog(body: unknown): CatalogEntry[] {
  if (!isRecord(body) || !Array.isArray(body.data)) return []
  const out: CatalogEntry[] = []
  for (const row of body.data) {
    if (!isRecord(row) || typeof row.id !== 'string' || row.id === '') continue
    const pricing = isRecord(row.pricing) ? row.pricing : {}
    const ctx = row.context_length
    out.push({
      id: row.id,
      contextWindow: typeof ctx === 'number' && Number.isFinite(ctx) && ctx > 0 ? ctx : null,
      inputPerMTok: perMTok(pricing.prompt),
      outputPerMTok: perMTok(pricing.completion),
      cachedInputPerMTok: perMTok(pricing.input_cache_read)
    })
  }
  return out
}

/** Lowercase, strip a leading `vendor/`, `.` → `-`, strip a trailing `-YYYYMMDD` / `-YYYY-MM-DD`. */
export function normalizeModelId(id: string): string {
  return id
    .toLowerCase()
    .replace(/^[^/]*\//, '')
    .replace(/\./g, '-')
    .replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '')
}

/** `===` on normalized ids, never a prefix: `x-4-5` must not claim `x-4-5-haiku`. */
export function matchCatalogModel(
  modelId: string,
  entries: CatalogEntry[],
  endpointIsOpenRouter: boolean
): { entry: CatalogEntry | null; candidates: string[] } {
  if (endpointIsOpenRouter) {
    return { entry: entries.find((e) => e.id === modelId) ?? null, candidates: [] }
  }
  const want = normalizeModelId(modelId)
  const hits = entries.filter((e) => normalizeModelId(e.id) === want)
  if (hits.length === 1) return { entry: hits[0] ?? null, candidates: [] }
  return { entry: null, candidates: hits.map((e) => e.id) }
}

type FigureKey = 'contextWindow' | 'inputPerMTok' | 'outputPerMTok' | 'cachedInputPerMTok'
const KEYS: FigureKey[] = ['contextWindow', 'inputPerMTok', 'outputPerMTok', 'cachedInputPerMTok']

/** Manual entry, then a local endpoint, then the catalog; each override field wins on its own. */
export function resolveFigures(input: {
  modelId: string
  isLocal: boolean
  endpointIsOpenRouter: boolean
  override: ModelOverride | null
  catalog: { entries: CatalogEntry[]; fetchedAt: number } | null
  localHint: number | null
}): ModelFigures {
  const { override, catalog } = input
  let base: Pick<ModelFigures, FigureKey>
  let source: FiguresSource
  let candidates: string[] = []

  if (input.isLocal) {
    // Free, but the window is only ever what the reader typed: a server's own
    // report is its maximum, not the (usually smaller) one it runs with.
    base = { contextWindow: null, inputPerMTok: 0, outputPerMTok: 0, cachedInputPerMTok: 0 }
    source = 'local'
  } else {
    const m = catalog
      ? matchCatalogModel(input.modelId, catalog.entries, input.endpointIsOpenRouter)
      : { entry: null, candidates: [] }
    candidates = m.candidates
    base = m.entry ?? {
      contextWindow: null,
      inputPerMTok: null,
      outputPerMTok: null,
      cachedInputPerMTok: null
    }
    source = m.entry ? 'catalog' : 'none'
  }

  const figures = { ...base }
  let manual = false
  for (const k of KEYS) {
    const v = override?.[k]
    if (v !== undefined && v !== null) {
      figures[k] = v
      manual = true
    }
  }

  return {
    ...figures,
    source: manual ? 'manual' : source,
    catalogFetchedAt: catalog ? catalog.fetchedAt : null,
    candidates,
    localHint: input.localHint
  }
}
