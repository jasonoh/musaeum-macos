/**
 * One sentence for where a model's figures came from — the picker's footer and
 * Settings' figures row both compose it, so one fact is said one way (spec D2:
 * "OpenRouter's listed price", never a claim to know the vendor's own).
 */
import type { FigureKey, ModelFigures } from '@shared/ai-figures.types'

const FIELD_NAMES: Record<FigureKey, string> = {
  contextWindow: 'context window',
  inputPerMTok: 'input price',
  outputPerMTok: 'output price',
  cachedInputPerMTok: 'cached price'
}

const KEYS: FigureKey[] = ['contextWindow', 'inputPerMTok', 'outputPerMTok', 'cachedInputPerMTok']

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

export function describeFigureSource(f: ModelFigures, now: number): string {
  const failed = f.catalogFailed ? " (couldn't refresh)" : ''
  if (f.source === 'none') return `No prices yet${failed}`
  if (f.source === 'local') return 'free (local)'

  const listed = (at: number) => `OpenRouter's listed price, ${fetchedPhrase(at, now)}`
  if (f.source === 'catalog') return listed(f.catalogFetchedAt ?? now) + failed

  // `manual`: any override makes the whole source manual, so what the rest came
  // from has to be read off the values the override left alone.
  const yours = listOf(f.overridden.map((k) => FIELD_NAMES[k]))
  const leftAlone = KEYS.filter((k) => !f.overridden.includes(k))
  const prices = leftAlone.filter((k) => k !== 'contextWindow' && f[k] != null)
  // A local server's zero prices survive a typed window; only a local model is free that way.
  if (prices.length > 0 && prices.every((k) => f[k] === 0)) return `free (local); ${yours} yours`
  const fromCatalog = leftAlone.some((k) => f[k] != null)
  if (fromCatalog && f.catalogFetchedAt != null)
    return `${listed(f.catalogFetchedAt)}; ${yours} yours${failed}`
  return `your figures${failed}`
}
