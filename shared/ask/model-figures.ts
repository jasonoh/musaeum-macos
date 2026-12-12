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
  FigureKey,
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
  // `Number('  ')` is 0: a blank price is no price, not a free model.
  if ((typeof v === 'string' && v.trim() === '') || !Number.isFinite(n) || n < 0) return null
  return Number((n * 1e6).toPrecision(12))
}

/** A cached figure: a finite number ≥ 0, else unknown (an older cache shape reads as null, never as free). */
function figureOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null
}

/**
 * One already-converted entry (the cache's shape), kept only when it has an id;
 * a cache written by hand or by an older build must not throw or price a model at $0.
 */
export function normalizeCatalogEntry(raw: unknown): CatalogEntry | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id === '') return null
  const ctx = raw.contextWindow
  return {
    id: raw.id,
    contextWindow: typeof ctx === 'number' && Number.isFinite(ctx) && ctx > 0 ? ctx : null,
    inputPerMTok: figureOrNull(raw.inputPerMTok),
    outputPerMTok: figureOrNull(raw.outputPerMTok),
    cachedInputPerMTok: figureOrNull(raw.cachedInputPerMTok)
  }
}

/** Reads the catalog body; skips malformed rows, never throws. */
export function parseCatalog(body: unknown): CatalogEntry[] {
  if (!isRecord(body) || !Array.isArray(body.data)) return []
  const out: CatalogEntry[] = []
  for (const row of body.data) {
    if (!isRecord(row) || typeof row.id !== 'string' || row.id === '') continue
    const pricing = isRecord(row.pricing) ? row.pricing : {}
    const entry = normalizeCatalogEntry({
      id: row.id,
      contextWindow: row.context_length,
      inputPerMTok: perMTok(pricing.prompt),
      outputPerMTok: perMTok(pricing.completion),
      cachedInputPerMTok: perMTok(pricing.input_cache_read)
    })
    if (entry) out.push(entry)
  }
  return out
}

/** Lowercase, no `vendor/` prefix, `.` → `-`; a trailing date is kept, so `gpt-4o` and `gpt-4o-2024-08-06` stay apart. */
export function baseModelId(id: string): string {
  return id
    .toLowerCase()
    .replace(/^[^/]*\//, '')
    .replace(/\./g, '-')
}

/** `baseModelId`, then strip a trailing `-YYYYMMDD` / `-YYYY-MM-DD`: the date-stripped stage of matching. */
export function normalizeModelId(id: string): string {
  return baseModelId(id).replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '')
}

/** Exact, then date-stripped; one hit per stage. `===` on normalized ids, never a prefix: `x-4-5` must not claim `x-4-5-haiku`. */
export function matchCatalogModel(
  modelId: string,
  entries: CatalogEntry[],
  endpointIsOpenRouter: boolean
): { entry: CatalogEntry | null; candidates: string[] } {
  if (endpointIsOpenRouter) {
    return { entry: entries.find((e) => e.id === modelId) ?? null, candidates: [] }
  }
  // Exact first: plain `gpt-4o` is OpenRouter's undated alias row, not a guess among its dated siblings.
  // The date-stripped stage runs only when the exact one finds nothing, so a tie at the exact stage still refuses.
  for (const key of [baseModelId, normalizeModelId]) {
    const want = key(modelId)
    const hits = entries.filter((e) => key(e.id) === want)
    if (hits.length === 1) return { entry: hits[0] ?? null, candidates: [] }
    if (hits.length > 1) return { entry: null, candidates: hits.map((e) => e.id) }
  }
  return { entry: null, candidates: [] }
}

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
  const overridden: FigureKey[] = []
  for (const k of KEYS) {
    const v = override?.[k]
    if (v !== undefined && v !== null) {
      figures[k] = v
      overridden.push(k)
    }
  }
  // A local endpoint stays `local` with a typed window: the endpoint is what
  // makes it free, and the label must not be read back off zero prices — a free
  // remote model with an override would pass for local that way.
  const manual = overridden.length > 0 && source !== 'local'

  return {
    ...figures,
    source: manual ? 'manual' : source,
    catalogFetchedAt: catalog ? catalog.fetchedAt : null,
    candidates,
    localHint: input.localHint,
    overridden,
    catalogFailed: false
  }
}
