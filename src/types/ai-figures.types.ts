/** Where a model's context window and prices came from (spec D2, first hit wins). */
export type FiguresSource = 'manual' | 'local' | 'catalog' | 'none'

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
