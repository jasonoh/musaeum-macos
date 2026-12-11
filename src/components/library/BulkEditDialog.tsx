import { useEffect, useMemo, useState } from 'react'
import { useLibraryStore } from '@/stores/library.store'
import { useNASStore } from '@/stores/nas.store'
import { useUIStore } from '@/stores/ui.store'
import { SpinnerIcon } from '@/components/shared/icons'
import { useDialogFocus } from '@/hooks/useDialogFocus'
import {
  EMPTY_BULK_FORM,
  buildBulkOps,
  claimsFields,
  previewBulkEdit,
  tagUnion,
  type BulkEditForm
} from '@/lib/bulk-edit-form'
import type { ReadStatus } from '@shared/book.types'

const STATUSES: { value: ReadStatus; label: string }[] = [
  { value: 'unread', label: 'Unread' },
  { value: 'reading', label: 'Reading' },
  { value: 'read', label: 'Read' }
]

const INPUT =
  'mt-1 w-full rounded-md border border-ink-700 bg-ink-850 px-2.5 py-1.5 text-[13px] text-parchment placeholder:text-parchment-faint/50 focus:border-gold-500/60 focus:outline-hidden focus:ring-1 focus:ring-gold-500/30 disabled:opacity-40'

const SECTION_LABEL = 'text-[11px] font-semibold uppercase tracking-widest text-parchment-faint'

function toggleClass(on: boolean): string {
  return on
    ? 'rounded-md border border-gold-500/60 bg-gold-500/20 px-2.5 py-1 text-[12px] text-gold-300'
    : 'rounded-md border border-ink-600 px-2.5 py-1 text-[12px] text-parchment-dim hover:bg-ink-800 hover:text-parchment'
}

/**
 * The bulk metadata edit (bulk edit D1): four independent sections, each off
 * until touched — add tags, remove tags, set or clear a series, set the read
 * status. Only touched sections become operations, and the job computes each
 * book's patch from its row at write time; the preview here is computed over
 * the loaded books and is a hint, never the write. Apply starts the job and the
 * dialog closes; progress and the report belong to the status bar and the toast.
 */
export function BulkEditDialog() {
  const dialogRef = useDialogFocus()
  const requestBulkEdit = useUIStore((s) => s.requestBulkEdit)
  const selectedIds = useUIStore((s) => s.selection.ids)
  const books = useLibraryStore((s) => s.books)
  const status = useNASStore((s) => s.status)
  // The write gate's own question decides whether Apply works; main decides what
  // the sentence beside it says (a moved folder says where to choose it)
  const online = status?.state === 'connected'
  const blocked = status?.copy.actBlocked ?? null

  const selected = useMemo(() => books.filter((b) => selectedIds.has(b.id)), [books, selectedIds])
  const union = useMemo(() => tagUnion(selected), [selected])
  const [form, setForm] = useState<BulkEditForm>(EMPTY_BULK_FORM)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const ops = useMemo(() => buildBulkOps(form), [form])
  const preview = useMemo(() => (ops ? previewBulkEdit(selected, ops) : []), [selected, ops])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) requestBulkEdit(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [requestBulkEdit, busy])

  const patch = (next: Partial<BulkEditForm>) => setForm((f) => ({ ...f, ...next }))

  const apply = async () => {
    if (!ops) return
    setBusy(true)
    setError(null)
    try {
      await window.Musaeum.library.bulkEdit(
        selected.map((b) => b.id),
        ops
      )
      // The selection stays: the job's report decides which books remain selected
      requestBulkEdit(false)
    } catch (err) {
      // A refusal (offline, a refresh or another edit running) is shown, not swallowed
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex animate-fade-in items-center justify-center bg-scrim/80 p-8 backdrop-blur-xs"
      onClick={() => !busy && requestBulkEdit(false)}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`Edit ${selected.length} books`}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-full w-full max-w-lg flex-col rounded-xl border border-ink-700 bg-ink-900 shadow-cover-lift"
      >
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
          <h2 className="font-display text-lg leading-snug text-parchment">
            Edit {selected.length} books
          </h2>

          <label className="block">
            <span className={SECTION_LABEL}>Add tags</span>
            <input
              value={form.addTags}
              onChange={(e) => patch({ addTags: e.target.value })}
              placeholder="Comma-separated"
              className={INPUT}
            />
          </label>

          <div>
            <span className={SECTION_LABEL}>Remove tags</span>
            {union.length === 0 ? (
              <p className="mt-1 text-[12px] text-parchment-faint">
                The selected books have no tags.
              </p>
            ) : (
              <div className="mt-1.5 flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
                {union.map(({ tag, count }) => {
                  const on = form.removeTags.includes(tag)
                  return (
                    <button
                      key={tag}
                      type="button"
                      aria-pressed={on}
                      onClick={() =>
                        patch({
                          removeTags: on
                            ? form.removeTags.filter((t) => t !== tag)
                            : [...form.removeTags, tag]
                        })
                      }
                      className={toggleClass(on)}
                    >
                      {tag}
                      <span className="ml-1.5 tabular-nums opacity-60">{count}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          <div>
            <span className={SECTION_LABEL}>Series</span>
            <div className="flex items-center gap-2">
              <input
                aria-label="Series name"
                value={form.seriesName}
                disabled={form.seriesMode === 'clear'}
                onChange={(e) =>
                  patch({ seriesName: e.target.value, seriesMode: e.target.value ? 'set' : 'off' })
                }
                placeholder="Set a series name"
                className={INPUT}
              />
              <button
                type="button"
                aria-pressed={form.seriesMode === 'clear'}
                onClick={() =>
                  patch(
                    form.seriesMode === 'clear'
                      ? { seriesMode: form.seriesName ? 'set' : 'off' }
                      : { seriesMode: 'clear' }
                  )
                }
                className={`mt-1 shrink-0 ${toggleClass(form.seriesMode === 'clear')}`}
              >
                Clear series
              </button>
            </div>
          </div>

          <div>
            <span className={SECTION_LABEL}>Read status</span>
            <div className="mt-1.5 flex gap-1.5">
              {STATUSES.map(({ value, label }) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={form.readStatus === value}
                  onClick={() => patch({ readStatus: form.readStatus === value ? null : value })}
                  className={toggleClass(form.readStatus === value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {preview.length > 0 && (
            <ul className="space-y-1 rounded-md border border-ink-700 bg-ink-850 p-3">
              {preview.map((line) => (
                <li key={line} className="text-[12px] text-parchment-dim">
                  {line}
                </li>
              ))}
            </ul>
          )}

          {ops && claimsFields(ops) && (
            <p className="text-[12px] leading-relaxed text-parchment-faint">
              Tags and series you set on a book stop being replaced by fetched metadata; release the
              lock in the book&rsquo;s editor.
            </p>
          )}

          {!online && blocked && <p className="text-[12px] text-danger-400">{blocked}</p>}
          {error && <p className="text-[12px] text-danger-400">{error}</p>}
        </div>

        <div className="flex shrink-0 justify-end gap-2 border-t border-ink-800 px-5 py-3">
          <button
            disabled={busy}
            onClick={() => requestBulkEdit(false)}
            className="rounded-md border border-ink-600 px-3 py-1.5 text-[13px] text-parchment-dim hover:bg-ink-800 hover:text-parchment disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            disabled={busy || !online || !ops || selected.length === 0}
            onClick={() => void apply()}
            className="flex items-center gap-2 rounded-md bg-gold-500 px-3 py-1.5 text-[13px] font-semibold text-ink-950 hover:bg-gold-400 disabled:opacity-40"
          >
            {busy && <SpinnerIcon className="h-4 w-4" />}
            Apply to {selected.length} books
          </button>
        </div>
      </div>
    </div>
  )
}
