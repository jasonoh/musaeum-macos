import type { Book, ReadStatus } from '@shared/book.types'
import { bulkPatch, type BulkEditOps } from '@shared/bulk-edit.types'

/**
 * The bulk-edit modal's form, and what it turns into (bulk edit D1/D3).
 *
 * Like the single-book editor's "only changed fields" rule, one level up: the
 * form yields **operations for the sections the person touched**, never a form
 * of values, so a section left alone sends nothing. The preview is computed with
 * `bulkPatch` over the books the renderer has loaded — a hint; the write is
 * always computed by the job from each row at the moment it is written.
 */

export type SeriesMode = 'off' | 'set' | 'clear'

export interface BulkEditForm {
  /** Comma-separated, as the single-book editor takes tags. */
  addTags: string
  /** Tags ticked in the union list, as spelled there. */
  removeTags: string[]
  seriesMode: SeriesMode
  seriesName: string
  readStatus: ReadStatus | null
}

export const EMPTY_BULK_FORM: BulkEditForm = {
  addTags: '',
  removeTags: [],
  seriesMode: 'off',
  seriesName: '',
  readStatus: null
}

/** Split a comma-separated entry into trimmed, non-empty tags (the editor's rule). */
export function parseTags(text: string): string[] {
  return text
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
}

/**
 * The operations the form asks for: a section appears only when it was touched
 * and says something. `null` when nothing was — Apply is disabled for it.
 */
export function buildBulkOps(form: BulkEditForm): BulkEditOps | null {
  const ops: BulkEditOps = {}
  const add = parseTags(form.addTags)
  if (add.length > 0) ops.addTags = add
  if (form.removeTags.length > 0) ops.removeTags = [...form.removeTags]
  if (form.seriesMode === 'clear') ops.series = { clear: true }
  else if (form.seriesMode === 'set' && form.seriesName.trim())
    ops.series = { name: form.seriesName.trim() }
  if (form.readStatus) ops.readStatus = form.readStatus
  return Object.keys(ops).length > 0 ? ops : null
}

export interface TagCount {
  tag: string
  /** How many of the books carry it. */
  count: number
}

/**
 * The union of the books' tags with how many carry each, matched
 * case-insensitively like the job; the first spelling met stands. Most-carried
 * first, then alphabetical.
 */
export function tagUnion(books: readonly Pick<Book, 'tags'>[]): TagCount[] {
  const byKey = new Map<string, TagCount>()
  for (const book of books) {
    const seen = new Set<string>()
    for (const raw of book.tags) {
      const key = raw.trim().toLowerCase()
      if (!key || seen.has(key)) continue
      seen.add(key)
      const entry = byKey.get(key)
      if (entry) entry.count += 1
      else byKey.set(key, { tag: raw.trim(), count: 1 })
    }
  }
  return [...byKey.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
}

const books = (n: number): string => `${n} ${n === 1 ? 'book' : 'books'}`

/**
 * One sentence per touched operation: what the write would do to the loaded
 * books. A tag in both lists is removed (the job's rule), so it is only named
 * under removal.
 */
export function previewBulkEdit(selected: readonly Book[], ops: BulkEditOps): string[] {
  const total = selected.length
  const lines: string[] = []
  const removing = new Set((ops.removeTags ?? []).map((t) => t.trim().toLowerCase()))

  for (const tag of ops.addTags ?? []) {
    if (removing.has(tag.trim().toLowerCase())) continue
    const gain = selected.filter((b) => bulkPatch(b, { addTags: [tag] }).tags).length
    const have = total - gain
    lines.push(
      `Adds ${tag} to ${gain} of ${books(total)}${have > 0 ? `; ${have} already ${have === 1 ? 'has' : 'have'} it` : ''}.`
    )
  }

  for (const tag of ops.removeTags ?? []) {
    const lose = selected.filter((b) => bulkPatch(b, { removeTags: [tag] }).tags).length
    lines.push(`Removes ${tag} from ${lose} of ${books(total)}.`)
  }

  if (ops.series) {
    const { series } = ops
    const moved = selected.filter((b) => Object.keys(bulkPatch(b, { series })).length > 0)
    if ('clear' in series) {
      const named = selected.filter((b) => b.seriesName !== null).length
      lines.push(`Clears the series on ${named} of ${books(total)}.`)
    } else {
      const same = total - moved.length
      lines.push(
        `Moves ${moved.length} of ${books(total)} into ${series.name}${same > 0 ? `; ${same} already ${same === 1 ? 'is' : 'are'} in it` : ''}.`
      )
    }
  }

  if (ops.readStatus) {
    const status = ops.readStatus
    const change = selected.filter((b) => bulkPatch(b, { readStatus: status }).readStatus).length
    const same = total - change
    lines.push(
      `Marks ${change} of ${books(total)} as ${status}${same > 0 ? `; ${same} already ${same === 1 ? 'is' : 'are'}` : ''}.`
    )
  }

  return lines
}

/** Whether the ops will move a tag or a series, the two fields a bulk edit claims. */
export function claimsFields(ops: BulkEditOps): boolean {
  return Boolean(ops.addTags || ops.removeTags || ops.series)
}
