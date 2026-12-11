import { useEffect, useRef, useState, type ReactNode } from 'react'
import { isOneAuthorName, joinAuthors, splitAuthors } from '@shared/book.types'
import { CloseIcon, PlusIcon, SortArrowIcon } from '@/components/shared/icons'

/**
 * The Author field as a list of names, one input each. `value` is read once, on
 * mount: the list is this component's own state from then on, and every *user*
 * change reports `joinAuthors(list)` through `onChange`. It never reports on
 * mount — a stored "Smith and Wesson" would re-join to "Smith & Wesson" and
 * read as a phantom edit, and AC22 is that opening and saving sends nothing.
 *
 * A name that `splitAuthors` would read back as several ("Barnes & Noble") is
 * refused with a sentence, and `onValidityChange` tells the editor to hold Save.
 */

interface Row {
  id: number
  text: string
}

/** Row keys only need to be unique and stable; a module counter is enough. */
let nextRowId = 0
const makeRow = (text: string): Row => ({ id: nextRowId++, text })

export function AuthorsField({
  value,
  onChange,
  onValidityChange,
  chip
}: {
  /** Read once, on mount. */
  value: string
  onChange(value: string): void
  onValidityChange?(valid: boolean): void
  /** The "Overridden" marker beside the label, when the user holds the field. */
  chip?: ReactNode
}) {
  const [rows, setRows] = useState<Row[]>(() => {
    const names = splitAuthors(value)
    return (names.length ? names : ['']).map(makeRow)
  })
  const inputs = useRef(new Map<number, HTMLInputElement>())
  const focusId = useRef<number | null>(null)

  const invalid = (r: Row) => r.text.trim() !== '' && !isOneAuthorName(r.text)
  const valid = !rows.some(invalid)

  useEffect(() => {
    onValidityChange?.(valid)
  }, [valid, onValidityChange])

  useEffect(() => {
    if (focusId.current === null) return
    inputs.current.get(focusId.current)?.focus()
    focusId.current = null
  })

  const commit = (next: Row[]) => {
    setRows(next)
    onChange(joinAuthors(next.map((r) => r.text)))
  }

  const move = (i: number, by: -1 | 1) => {
    const next = [...rows]
    const [row] = next.splice(i, 1)
    next.splice(i + by, 0, row!)
    commit(next)
  }

  const addAfter = (i: number) => {
    const row = makeRow('')
    focusId.current = row.id
    commit([...rows.slice(0, i + 1), row, ...rows.slice(i + 1)])
  }

  const btn =
    'rounded p-1 text-parchment-faint hover:bg-ink-800 hover:text-parchment disabled:pointer-events-none disabled:opacity-30'

  return (
    <div role="group" aria-label="Author" className="min-w-0">
      <span className="text-[11px] font-semibold uppercase tracking-widest text-parchment-faint">
        Author
        {chip}
      </span>
      <ul className="mt-1 space-y-1.5">
        {rows.map((row, i) => (
          <li key={row.id}>
            <div className="flex items-center gap-0.5">
              <input
                ref={(el) => {
                  if (el) inputs.current.set(row.id, el)
                  else inputs.current.delete(row.id)
                }}
                value={row.text}
                aria-label={`Author ${i + 1}`}
                aria-invalid={invalid(row) ? true : undefined}
                onChange={(e) =>
                  commit(rows.map((r) => (r.id === row.id ? { ...r, text: e.target.value } : r)))
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
                    e.preventDefault()
                    addAfter(i)
                  }
                }}
                onPaste={(e) => {
                  const names = splitAuthors(e.clipboardData.getData('text'))
                  if (names.length < 2) return
                  e.preventDefault()
                  const added = names.map(makeRow)
                  focusId.current = added[added.length - 1]!.id
                  commit([...rows.slice(0, i), ...added, ...rows.slice(i + 1)])
                }}
                className={`min-w-0 flex-1 rounded-md border bg-ink-850 px-2.5 py-1.5 text-[13px] text-parchment placeholder:text-parchment-faint/50 focus:outline-hidden focus:ring-1 focus:ring-gold-500/30 ${
                  invalid(row)
                    ? 'border-danger-500/60 focus:border-danger-500'
                    : 'border-ink-700 focus:border-gold-500/60'
                }`}
              />
              <button
                type="button"
                aria-label={`Move author ${i + 1} up`}
                disabled={i === 0}
                onClick={() => move(i, -1)}
                className={btn}
              >
                <SortArrowIcon up className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label={`Move author ${i + 1} down`}
                disabled={i === rows.length - 1}
                onClick={() => move(i, 1)}
                className={btn}
              >
                <SortArrowIcon className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label={`Remove author ${i + 1}`}
                onClick={() => {
                  const next = rows.filter((r) => r.id !== row.id)
                  commit(next.length ? next : [makeRow('')])
                }}
                className={btn}
              >
                <CloseIcon className="h-3.5 w-3.5" />
              </button>
            </div>
            {invalid(row) && (
              <p className="mt-1 text-[11px] text-danger-400">
                “{row.text.trim()}” would be read as several names — “&amp;”, “;” and “and” separate
                authors.
              </p>
            )}
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={() => addAfter(rows.length - 1)}
        className="mt-1.5 inline-flex items-center gap-1 text-[12px] text-parchment-dim hover:text-gold-300"
      >
        <PlusIcon className="h-3 w-3" />
        Add author
      </button>
    </div>
  )
}
