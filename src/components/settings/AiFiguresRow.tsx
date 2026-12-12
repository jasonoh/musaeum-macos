import { useEffect, useState } from 'react'
import type { FigureKey, ModelFigures, ModelOverride } from '@shared/ai-figures.types'
import { costsNothing } from '@ask/book-cost'
import { describeFigureSource, isLocalFigures } from '@/lib/figures-text'
import { SpinnerIcon } from '@/components/shared/icons'

/**
 * Settings → Ask's figures row (spec D10): the saved model's context window and
 * prices, where they came from, and the override that wins over the catalog.
 *
 * It **never fetches on its own**. Opening Settings reads the cached catalog
 * (`getFigures`); only a press of **Fetch prices** runs the once-a-day fetch —
 * the press is the reader causing the request (AC9). The override is written
 * on its own button rather than the dialog's Save because it is keyed by the
 * *saved* model, which the main process resolves the figures for.
 */

function money(perM: number): string {
  return `$${perM.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`
}

/** `Context 1,000,000 tokens · $3.00 in / $15.00 out / $0.30 cached per M — OpenRouter, fetched today`. */
export function describeFigures(f: ModelFigures, now: number): string {
  const source = describeFigureSource(f, now, { short: true })
  if (f.source === 'none') return source
  const context =
    f.contextWindow != null
      ? `Context ${f.contextWindow.toLocaleString('en-US')} tokens`
      : 'Context not set'
  // A local model's zero prices say nothing the source does not ("free (local)")
  if (isLocalFigures(f) && costsNothing(f)) {
    return `${context} — ${source}`
  }
  const prices = [
    f.inputPerMTok != null ? `${money(f.inputPerMTok)} in` : 'no input price',
    f.outputPerMTok != null ? `${money(f.outputPerMTok)} out` : null,
    f.cachedInputPerMTok != null ? `${money(f.cachedInputPerMTok)} cached` : null
  ].filter((p): p is string => p !== null)
  return `${context} · ${prices.join(' / ')} per M — ${source}`
}

/** The stored overrides object; an unreadable value is "none", as the main process reads it. */
function parseOverrides(raw: string | null): Record<string, ModelOverride> {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, ModelOverride>
    }
  } catch {
    // replaced on the next write
  }
  return {}
}

const FIELDS: { key: FigureKey; label: string }[] = [
  { key: 'contextWindow', label: 'Context window, tokens' },
  { key: 'inputPerMTok', label: 'Input, $ per M' },
  { key: 'outputPerMTok', label: 'Output, $ per M' },
  { key: 'cachedInputPerMTok', label: 'Cached, $ per M' }
]

const BUTTON =
  'flex shrink-0 items-center gap-1.5 rounded-md border border-ink-600 px-2.5 py-1 text-[12px] text-parchment-dim hover:bg-ink-800 hover:text-parchment disabled:opacity-40'

export function AiFiguresRow({ model }: { model: string | null }) {
  const [figures, setFigures] = useState<ModelFigures | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [fetching, setFetching] = useState(false)
  const [editing, setEditing] = useState<Record<FigureKey, string> | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!model) return
    void window.Musaeum.ai
      .getFigures()
      .then(setFigures)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
  }, [model])

  const fetchPrices = async () => {
    setFetching(true)
    setError(null)
    try {
      setFigures(await window.Musaeum.ai.fetchFigures())
      setNow(Date.now())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setFetching(false)
    }
  }

  /** Writes this model's override (null drops it), then re-reads — a re-read, never a fetch. */
  const writeOverride = async (next: ModelOverride | null) => {
    if (!model) return
    setSaving(true)
    setError(null)
    try {
      const all = parseOverrides((await window.Musaeum.settings.get()).values.aiModelOverrides)
      if (next && Object.keys(next).length) all[model] = next
      else delete all[model]
      await window.Musaeum.settings.save({
        aiModelOverrides: Object.keys(all).length ? JSON.stringify(all) : null
      })
      setFigures(await window.Musaeum.ai.getFigures())
      setEditing(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const startEdit = async () => {
    if (!model) return
    const current =
      parseOverrides((await window.Musaeum.settings.get()).values.aiModelOverrides)[model] ?? {}
    setEditing({
      contextWindow: current.contextWindow?.toString() ?? '',
      inputPerMTok: current.inputPerMTok?.toString() ?? '',
      outputPerMTok: current.outputPerMTok?.toString() ?? '',
      cachedInputPerMTok: current.cachedInputPerMTok?.toString() ?? ''
    })
  }

  if (!model) {
    return (
      <p className="text-[11px] leading-relaxed text-parchment-faint">
        Prices and the context window appear here once a model is saved.
      </p>
    )
  }

  const local = !!figures && isLocalFigures(figures)
  // A free local model has only its window to type; one with a typed price keeps its price fields
  const free = local && costsNothing(figures)
  const shown = free ? FIELDS.slice(0, 1) : FIELDS
  const typed = editing
    ? Object.fromEntries(
        shown
          .filter(({ key }) => editing[key].trim() !== '')
          .map(({ key }) => [key, Number(editing[key])])
      )
    : {}
  const valid = Object.values(typed).every((v) => Number.isFinite(v) && v >= 0)

  return (
    <div className="space-y-2">
      <div>
        <span className="text-[11px] font-semibold uppercase tracking-widest text-parchment-faint">
          Figures for {model}
        </span>
        <p className="mt-1 text-[12px] leading-relaxed text-parchment-dim">
          {figures ? describeFigures(figures, now) : 'Reading…'}
        </p>
      </div>
      <div className="flex items-center gap-2">
        {!local && (
          <button onClick={() => void fetchPrices()} disabled={fetching} className={BUTTON}>
            {fetching && <SpinnerIcon className="h-3.5 w-3.5" />}
            Fetch prices
          </button>
        )}
        <button
          onClick={() => void startEdit()}
          disabled={saving || !figures || !!editing}
          className={BUTTON}
        >
          Edit
        </button>
        {!!figures?.overridden.length && (
          <button onClick={() => void writeOverride(null)} disabled={saving} className={BUTTON}>
            Reset
          </button>
        )}
        <span className="text-[11px] leading-relaxed text-parchment-faint">
          {free
            ? 'A local model is free; type the context window it is set to hold.'
            : local
              ? 'The prices typed for this model apply on this endpoint too.'
              : 'Fetch prices asks OpenRouter’s public list, at most once a day.'}
        </span>
      </div>
      {editing && (
        <div className="space-y-1.5 rounded-md border border-ink-700 bg-ink-850 px-3 py-2.5">
          {shown.map(({ key, label }) => (
            <label
              key={key}
              className="flex items-center justify-between gap-2 text-[12px] text-parchment-dim"
            >
              <span>{label}</span>
              <input
                inputMode="decimal"
                value={editing[key]}
                placeholder={figures?.[key] != null ? String(figures[key]) : 'blank = not set'}
                onChange={(e) => setEditing({ ...editing, [key]: e.target.value })}
                className="w-32 rounded-md border border-ink-700 bg-ink-900 px-2 py-1 text-right font-mono text-[12px] text-parchment placeholder:text-parchment-faint/50 focus:border-gold-500/60 focus:outline-hidden"
              />
            </label>
          ))}
          <p className="text-[11px] leading-relaxed text-parchment-faint">
            A blank field keeps the catalog’s figure; a typed one wins over it.
          </p>
          <div className="flex justify-end gap-2">
            <button onClick={() => setEditing(null)} disabled={saving} className={BUTTON}>
              Cancel
            </button>
            <button
              onClick={() => void writeOverride(typed)}
              disabled={saving || !valid}
              className="shrink-0 rounded-md bg-gold-500 px-2.5 py-1 text-[12px] font-semibold text-ink-950 hover:bg-gold-400 disabled:opacity-40"
            >
              Save figures
            </button>
          </div>
        </div>
      )}
      {error && <p className="text-[12px] text-danger-400">{error}</p>}
    </div>
  )
}
