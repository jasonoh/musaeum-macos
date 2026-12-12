/**
 * One sentence for where a model's figures came from — the picker's footer and
 * Settings' figures row both compose it, so one fact is said one way (spec D2:
 * "OpenRouter's listed price", never a claim to know the vendor's own).
 */
import type { FigureKey, ModelFigures } from '@shared/ai-figures.types'
import { costsNothing } from '@ask/book-cost'

const FIELD_NAMES: Record<FigureKey, string> = {
  contextWindow: 'context window',
  inputPerMTok: 'input price',
  outputPerMTok: 'output price',
  cachedInputPerMTok: 'cached price'
}

/** `a`, `a and b`, `a, b and c`. */
function listOf(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

/** Calendar days in local time: a fetch at 23:30 is "yesterday" at 00:10, though only minutes old. */
function fetchedPhrase(at: number, now: number): string {
  const day = (t: number) => {
    const d = new Date(t)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  }
  const days = Math.round((day(now) - day(at)) / 86_400_000)
  if (days <= 0) return 'fetched today'
  if (days === 1) return 'fetched yesterday'
  return `fetched ${days} days ago`
}

/**
 * Local is the endpoint, never the price: a free remote model has zero prices
 * too, and it still runs on someone else's machine with its catalog's window.
 */
export function isLocalFigures(f: ModelFigures): boolean {
  return f.source === 'local'
}

const PRICE_KEYS: FigureKey[] = ['inputPerMTok', 'outputPerMTok', 'cachedInputPerMTok']

/**
 * `short` is Settings' row, which shows the numbers beside it and needs only
 * the name ("OpenRouter, fetched today"); the picker's footer shows a cost, so
 * it says whose price that cost is from.
 */
export function describeFigureSource(
  f: ModelFigures,
  now: number,
  opts: { short?: boolean } = {}
): string {
  const failed = f.catalogFailed ? " (couldn't refresh)" : ''
  if (f.source === 'none') return `No prices yet${failed}`

  const yours = listOf(f.overridden.map((k) => FIELD_NAMES[k]))
  if (isLocalFigures(f)) {
    // A typed price on a local endpoint is the reader's, and no longer "free" — by the gate's rule, not the source's
    if (!costsNothing(f)) return 'your figures'
    return f.overridden.length ? `free (local); ${yours} yours` : 'free (local)'
  }

  const name = opts.short ? 'OpenRouter' : "OpenRouter's listed price"
  const listed = (at: number) => `${name}, ${fetchedPhrase(at, now)}`
  if (f.source === 'catalog') return listed(f.catalogFetchedAt ?? now) + failed

  // `manual`: any override makes the whole source manual, so where the rest
  // came from is read off the values the override left alone — the prices
  // only: a window from the catalog does not make typed prices its listing.
  const pricesFromCatalog = PRICE_KEYS.some((k) => !f.overridden.includes(k) && f[k] != null)
  if (pricesFromCatalog && f.catalogFetchedAt != null)
    return `${listed(f.catalogFetchedAt)}; ${yours} yours${failed}`
  return `your figures${failed}`
}
