/** Where a model's context window and prices came from (spec D2, first hit wins). A local endpoint stays `local` with a typed window; `overridden` says what was typed. */
export type FiguresSource = 'manual' | 'local' | 'catalog' | 'none'

/** The four numbers a model's figures carry, in the order a manual override reports them. */
export type FigureKey = 'contextWindow' | 'inputPerMTok' | 'outputPerMTok' | 'cachedInputPerMTok'

/** The figures the Ask panel prices and gates a book-text send against. Prices are dollars per million tokens. */
export interface ModelFigures {
  contextWindow: number | null
  inputPerMTok: number | null
  outputPerMTok: number | null
  cachedInputPerMTok: number | null
  source: FiguresSource
  /** The catalog's fetch time (ms) when one was consulted, even if nothing matched; else null. */
  catalogFetchedAt: number | null
  /** The catalog ids a non-unique match found, so the picker can list them; empty otherwise. */
  candidates: string[]
  /** A local server's reported maximum window — shown as a hint, never used as the window. */
  localHint: number | null
  /** The figures a manual override actually set, in `FigureKey` order; empty when none. */
  overridden: FigureKey[]
  /** True when the caller asked to fetch the catalog and the fetch failed — whether or not a stale cache was used instead. */
  catalogFailed: boolean
}

/** One row of OpenRouter's public model list, already in dollars per million tokens. */
export interface CatalogEntry {
  id: string
  contextWindow: number | null
  inputPerMTok: number | null
  outputPerMTok: number | null
  cachedInputPerMTok: number | null
}

/** Figures the reader typed; each set field wins over the catalog individually. */
export type ModelOverride = Partial<
  Pick<ModelFigures, 'contextWindow' | 'inputPerMTok' | 'outputPerMTok' | 'cachedInputPerMTok'>
>
