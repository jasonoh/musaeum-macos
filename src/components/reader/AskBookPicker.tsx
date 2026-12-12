import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import type { FoliateView } from '@vendor/foliate-js/view.js'
import type { ModelFigures, ModelOverride } from '@shared/ai-figures.types'
import type { BookBlock } from '@ask/ask-context'
import { gateBookSend, type BookBudget, type BookGate } from '@ask/book-budget'
import {
  assembleBookText,
  buildBookBlock,
  buildChapterRows,
  defaultSelection
} from '@ask/book-chapters'
import { canPrice, costsNothing, DEFAULT_THRESHOLD_USD, estimateTokens } from '@ask/book-cost'
import { bookCostLine, tokensShort, usd } from '@/lib/ask-book'
import { measureBook, sectionIndexOf } from '@/lib/book-text'
import { isLocalFigures } from '@/lib/figures-text'
import { useDialogFocus } from '@/hooks/useDialogFocus'
import { useReaderStore } from '@/stores/reader.store'
import { ModalBackdrop } from '@/components/shared/Backdrop'
import { WarningIcon } from '@/components/shared/icons'

/**
 * The chapter picker (spec D2, D3, D5) — it opens in the Ask panel's own slot
 * and decides nothing it can hand to a pure function: rows, defaults, the
 * block, the gate and the price wording all live in `shared/ask/` and
 * `src/lib/`. What is here is the walk, the one figures read, and the layout.
 */

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

const BUTTON =
  'rounded-md border border-ink-600 px-2.5 py-1 text-[11px] text-parchment-dim transition-colors hover:border-gold-500/50 hover:text-gold-300 disabled:cursor-not-allowed disabled:opacity-40'

export function AskBookPicker({
  viewRef,
  model,
  texts,
  onTexts,
  figures,
  onFigures,
  onThreshold,
  threshold,
  budget,
  reserved,
  promptFor,
  onCommit,
  onCancel
}: {
  viewRef: MutableRefObject<FoliateView | null>
  /** The configured model id: the overrides' key, and the name the refusals use. */
  model: string
  /** Every section's text, held by the panel for its lifetime (D3); null until measured. */
  texts: string[] | null
  onTexts: (texts: string[]) => void
  figures: ModelFigures | null
  onFigures: (figures: ModelFigures) => void
  onThreshold: (usd: number) => void
  threshold: number
  budget: BookBudget
  /** What the book requests still in flight are committed to (D7). */
  reserved: number
  /** A first send's prompt tokens for this block, as the panel would assemble it. */
  promptFor: (block: BookBlock) => number
  onCommit: (keys: string[]) => void
  onCancel: () => void
}) {
  const toc = useReaderStore((s) => s.toc)
  const percent = useReaderStore((s) => s.percent)
  const currentSection = useReaderStore((s) => s.section?.index ?? null)
  const rows = useReaderStore((s) => s.askBook?.rows ?? null)
  const committed = useReaderStore((s) => s.askBook?.selected ?? null)
  const setBookRows = useReaderStore((s) => s.setBookRows)

  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [walkError, setWalkError] = useState<string | null>(null)
  const [figuresError, setFiguresError] = useState<string | null>(null)
  /** The reader's edits; null until they touch a row, so the default can arrive with the rows. */
  const [draft, setDraft] = useState<string[] | null>(null)
  /** "Fetched today" is read against the moment the picker opened. */
  const [openedAt] = useState(() => Date.now())

  // Once per picker open (StrictMode runs effects twice; a ref survives that,
  // so the catalog request — which has no failure backoff — goes once).
  const figuresAsked = useRef(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    if (!figuresAsked.current) {
      figuresAsked.current = true
      // The main process skips the network for a loopback endpoint, so one call serves both kinds.
      // Settled apart: a failed threshold read is not a model with no prices, so it falls back
      // to the default (main's own, from the same module) and leaves the figures alone.
      void Promise.allSettled([
        window.Musaeum.ai.fetchFigures(),
        window.Musaeum.ai.getBookThreshold()
      ]).then(([f, t]) => {
        if (!mounted.current) return
        if (f.status === 'fulfilled') onFigures(f.value)
        else setFiguresError(errorText(f.reason))
        onThreshold(t.status === 'fulfilled' ? t.value : DEFAULT_THRESHOLD_USD)
      })
    }
    return () => {
      mounted.current = false
    }
  }, [onFigures, onThreshold])

  // The walk, once per panel: the texts outlive the picker and are reused for every request.
  useEffect(() => {
    if (texts) return
    const view = viewRef.current
    if (!view) {
      setWalkError('The book is not open yet.')
      return
    }
    let stale = false
    const isStale = () => stale || viewRef.current !== view
    void measureBook(view, { isStale, onProgress: (done, total) => setProgress({ done, total }) })
      .then((result) => {
        // The walk checks between sections only; the book can close after the last one.
        if ('stale' in result || isStale()) return
        setBookRows(
          buildChapterRows(toc, result.texts.length, (href) => sectionIndexOf(view, href))
        )
        onTexts(result.texts)
      })
      .catch((err: unknown) => !isStale() && setWalkError(errorText(err)))
    return () => {
      stale = true
    }
  }, [texts, viewRef, toc, setBookRows, onTexts])

  const shownRows = useMemo(() => (texts && rows ? rows : []), [texts, rows])
  const selected = useMemo(() => {
    if (draft) return draft
    if (committed?.length) return committed
    return [...defaultSelection(shownRows, currentSection)]
  }, [draft, committed, shownRows, currentSection])

  const rowTokens = useMemo(() => {
    const out = new Map<string, number>()
    if (!texts) return out
    for (const row of shownRows) {
      out.set(
        row.key,
        estimateTokens(assembleBookText([row], new Set([row.key]), (i) => texts[i] ?? ''))
      )
    }
    return out
  }, [shownRows, texts])

  const block = useMemo(
    () =>
      texts && selected.length
        ? buildBookBlock({ rows: shownRows, selected, texts, currentSection, fraction: percent })
        : null,
    [texts, shownRows, selected, currentSection, percent]
  )

  const promptTokens = useMemo(() => (block ? promptFor(block) : 0), [block, promptFor])
  const gate: BookGate | null =
    block && figures
      ? gateBookSend({
          figures,
          budget,
          reservedUsd: reserved,
          promptTokens,
          selectionTokens: block.tokens,
          isFirstOfStretch: true,
          thresholdUsd: threshold
        })
      : null

  const toggle = (key: string) => {
    const set = new Set(selected)
    if (set.has(key)) set.delete(key)
    else set.add(key)
    setDraft(shownRows.filter((r) => set.has(r.key)).map((r) => r.key))
  }

  const measuring = !texts && !walkError
  const canCommit =
    !!block && gate !== null && gate.kind !== 'too-large' && gate.kind !== 'no-figures'

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between px-4 pb-2">
        <span className="text-[12px] text-parchment-dim">Send chapters</span>
        <div className="flex gap-1">
          <button
            className={BUTTON}
            disabled={!shownRows.length}
            onClick={() => setDraft(shownRows.map((r) => r.key))}
          >
            Whole book
          </button>
          <button className={BUTTON} disabled={!shownRows.length} onClick={() => setDraft([])}>
            None
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-2">
        {walkError ? (
          <p className="text-[11px] leading-snug text-parchment-dim">{walkError}</p>
        ) : measuring ? (
          <p className="text-[11px] italic text-parchment-faint">
            {progress
              ? `Measuring ${progress.done} of ${progress.total} chapters…`
              : 'Measuring the book…'}
          </p>
        ) : (
          <ul className="space-y-0.5">
            {shownRows.map((row) => (
              <li key={row.key}>
                <label className="flex items-baseline gap-2 rounded-sm px-1 py-0.5 text-[12px] leading-snug text-parchment-dim hover:bg-ink-900">
                  <input
                    type="checkbox"
                    checked={selected.includes(row.key)}
                    onChange={() => toggle(row.key)}
                    className="translate-y-px accent-gold-500"
                  />
                  <span className="min-w-0 flex-1 truncate">{row.label}</span>
                  <span className="shrink-0 text-[10px] tabular-nums text-parchment-faint">
                    ~{tokensShort(rowTokens.get(row.key) ?? 0)}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="shrink-0 space-y-2 border-t border-ink-800 p-3">
        <PickerFooter
          model={model}
          figures={figures}
          figuresError={figuresError}
          block={block}
          promptTokens={promptTokens}
          gate={gate}
          now={openedAt}
          onFigures={onFigures}
        />
        <div className="flex justify-end gap-2">
          <button className={BUTTON} onClick={onCancel}>
            Cancel
          </button>
          <button
            disabled={!canCommit}
            onClick={() => onCommit(selected)}
            className="rounded-md border border-gold-500/40 bg-gold-500/10 px-2.5 py-1 text-[11px] text-gold-300 transition-colors hover:bg-gold-500/20 disabled:cursor-not-allowed disabled:border-ink-700 disabled:bg-transparent disabled:text-parchment-faint"
          >
            Use these chapters
          </button>
        </div>
      </div>
    </div>
  )
}

/** What the selection costs and where the price came from — or the fields to supply one. */
function PickerFooter({
  model,
  figures,
  figuresError,
  block,
  promptTokens,
  gate,
  now,
  onFigures
}: {
  model: string
  figures: ModelFigures | null
  figuresError: string | null
  block: BookBlock | null
  promptTokens: number
  gate: BookGate | null
  now: number
  onFigures: (figures: ModelFigures) => void
}) {
  if (!figures && !figuresError) {
    return <p className="text-[10px] italic text-parchment-faint">Reading prices…</p>
  }
  if (!figures || !canPrice(figures)) {
    return <ManualFigures model={model} figures={figures} onFigures={onFigures} />
  }
  if (!block) {
    return <p className="text-[10px] text-parchment-faint">Choose at least one chapter.</p>
  }
  if (gate?.kind === 'too-large') {
    return (
      <p className="flex items-start gap-1.5 text-[11px] leading-snug text-parchment-dim">
        <WarningIcon className="mt-px h-3.5 w-3.5 shrink-0 text-gold-400" />
        <span>
          This selection is {gate.overBy.toLocaleString()} tokens over what {model} can hold.
        </span>
      </p>
    )
  }
  return (
    <p className="text-[10px] leading-tight text-parchment-faint">
      {bookCostLine(figures, block.tokens, promptTokens, now)}
    </p>
  )
}

/**
 * The fields D2 falls back to: the window and the input price are what the gate
 * and the estimate cannot do without; a model that costs nothing needs only the
 * window, and a local one must have it typed — the server's own report is its
 * maximum, not what it runs.
 */
function ManualFigures({
  model,
  figures,
  onFigures
}: {
  model: string
  figures: ModelFigures | null
  onFigures: (figures: ModelFigures) => void
}) {
  // Free by the gate's own rule: a local endpoint with a typed price is priced, and shows its price fields
  const free = !!figures && costsNothing(figures)
  const [fields, setFields] = useState({ contextWindow: '', input: '', output: '', cached: '' })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const num = (v: string) => (v.trim() === '' ? undefined : Number(v))
  const typed: Record<keyof ModelOverride, number | undefined> = {
    contextWindow: num(fields.contextWindow),
    inputPerMTok: free ? undefined : num(fields.input),
    outputPerMTok: free ? undefined : num(fields.output),
    cachedInputPerMTok: free ? undefined : num(fields.cached)
  }
  const valid = Object.values(typed).every((v) => v === undefined || (Number.isFinite(v) && v >= 0))
  const complete =
    typed.contextWindow !== undefined &&
    typed.contextWindow > 0 &&
    (free || typed.inputPerMTok !== undefined)

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const view = await window.Musaeum.settings.get()
      let all: Record<string, ModelOverride> = {}
      try {
        const parsed: unknown = JSON.parse(view.values.aiModelOverrides ?? '{}')
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          all = parsed as Record<string, ModelOverride>
        }
      } catch {
        // An unreadable stored value is replaced, the way the main process ignores it
      }
      const set = Object.fromEntries(Object.entries(typed).filter(([, v]) => v !== undefined))
      all[model] = { ...all[model], ...set }
      await window.Musaeum.settings.save({ aiModelOverrides: JSON.stringify(all) })
      // A re-read, not a re-fetch: the catalog was already asked once this open.
      onFigures(await window.Musaeum.ai.getFigures())
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  const field = (key: keyof typeof fields, label: string, placeholder: string) => (
    <label className="flex items-center justify-between gap-2 text-[11px] text-parchment-dim">
      <span>{label}</span>
      <input
        inputMode="decimal"
        value={fields[key]}
        placeholder={placeholder}
        onChange={(e) => setFields((f) => ({ ...f, [key]: e.target.value }))}
        className="w-24 rounded-sm border border-ink-700 bg-ink-900 px-1.5 py-0.5 text-right text-[11px] text-parchment placeholder:text-parchment-faint focus:border-gold-500/50 focus:outline-hidden"
      />
    </label>
  )

  return (
    <div className="space-y-1.5">
      <p className="text-[11px] leading-snug text-parchment-dim">
        {free
          ? `Enter how many tokens ${model} is set to hold.`
          : `No prices for ${model} yet — enter them to send chapters.`}
      </p>
      {figures && figures.candidates.length > 1 && (
        <p className="text-[10px] leading-tight text-parchment-faint">
          Several of OpenRouter’s models could be this one ({figures.candidates.join(', ')}), so
          none is assumed.
        </p>
      )}
      {figures && isLocalFigures(figures) && figures.localHint != null && (
        <p className="text-[10px] leading-tight text-parchment-faint">
          Ollama reports a maximum of {figures.localHint.toLocaleString()} tokens; raise
          Ollama&apos;s own context setting to match, then enter it here.
        </p>
      )}
      {field('contextWindow', 'Context window', 'tokens')}
      {!free && (
        <>
          {field('input', 'Input, $ per M', 'required')}
          {field('output', 'Output, $ per M', 'optional')}
          {field('cached', 'Cached, $ per M', 'optional')}
        </>
      )}
      {error && <p className="text-[10px] leading-tight text-danger-400">{error}</p>}
      <div className="flex justify-end">
        <button
          className={BUTTON}
          disabled={saving || !valid || !complete}
          onClick={() => void save()}
        >
          Save figures
        </button>
      </div>
    </div>
  )
}

/**
 * The approval (D7): the first send's cost, the follow-up's, and a budget the
 * reader can change before allowing it. Cancel sends nothing.
 */
export function AskBookApproval({
  gate,
  chapterCount,
  onAllow,
  onCancel
}: {
  gate: Extract<BookGate, { kind: 'approve' }>
  chapterCount: number
  onAllow: (budget: number) => void
  onCancel: () => void
}) {
  const dialogRef = useDialogFocus()
  const [value, setValue] = useState(gate.suggestedBudget.toFixed(2))
  const amount = Number(value)
  // Spent, what is in flight and this send: a budget below it would ask again for the same send
  const minimum = gate.minimumBudget
  const ok = value.trim() !== '' && Number.isFinite(amount) && amount >= minimum
  const chapters = chapterCount === 1 ? 'this chapter' : `these ${chapterCount} chapters`

  return (
    <ModalBackdrop label="Cancel sending the chapters" onDismiss={onCancel}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Allow a budget for this conversation"
        className="w-full max-w-sm rounded-xl border border-ink-700 bg-ink-900 p-5 shadow-cover-lift"
      >
        <p className="text-[13px] leading-relaxed text-parchment">
          About {usd(gate.firstUsd)} to send {chapters}, then about {usd(gate.perFollowUpUsd)} per
          follow-up. Allow up to $
          <input
            aria-label="Budget in dollars"
            inputMode="decimal"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && ok) onAllow(amount)
            }}
            className="mx-0.5 w-16 rounded-sm border border-ink-600 bg-ink-950 px-1 py-0 text-right text-[13px] text-parchment focus:border-gold-500/50 focus:outline-hidden"
          />{' '}
          for this conversation?
        </p>
        {!ok && (
          <p className="mt-2 text-[11px] text-parchment-faint">
            The budget has to cover this send: at least {usd(minimum)}.
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button
            onClick={onCancel}
            className="rounded-md border border-ink-600 px-3 py-1.5 text-[13px] text-parchment-dim hover:text-parchment"
          >
            Cancel
          </button>
          <button
            data-autofocus
            disabled={!ok}
            onClick={() => onAllow(amount)}
            className="rounded-md bg-gold-500 px-3 py-1.5 text-[13px] font-semibold text-ink-950 hover:bg-gold-400 disabled:opacity-40"
          >
            Allow and send
          </button>
        </div>
      </div>
    </ModalBackdrop>
  )
}
