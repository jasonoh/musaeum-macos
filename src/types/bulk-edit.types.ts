import type { Book, ReadStatus } from './book.types'

/**
 * The operations a bulk edit applies to every selected book (bulk edit D1/D3).
 * An absent key is an untouched section and writes nothing. The renderer sends
 * these, never computed patches: each book's patch is built from its row at the
 * moment of the write (`bulkPatch`), so a snapshot taken when the modal opened
 * cannot be written back over a fetch that landed since.
 */
export interface BulkEditOps {
  /** Tags to add. A tag the book already has, under any casing, is skipped. */
  addTags?: string[]
  /** Tags to remove, matched case-insensitively. Wins over `addTags` for the same tag. */
  removeTags?: string[]
  /** Set a series name (index and total are cleared when the name changes), or clear the series. */
  series?: { name: string } | { clear: true }
  readStatus?: ReadStatus
}

/**
 * The only book fields a bulk edit may write (D2). Nothing that names or
 * identifies a single book — no title, author, sort key, identifier or cover —
 * may join this list without re-reading the spec's Impact section: invariant 6
 * (a settled title renames its files) is absent from the bulk path precisely
 * because `title` is absent here.
 */
export const BULK_PATCH_KEYS = [
  'tags',
  'seriesName',
  'seriesIndex',
  'seriesTotal',
  'readStatus'
] as const

export type BulkPatchKey = (typeof BULK_PATCH_KEYS)[number]

/** The slice of a book `bulkPatch` reads. */
export type BulkPatchSource = Pick<Book, BulkPatchKey>

/** A patch holding only the keys whose value would differ; `{}` means no change. */
export type BulkPatch = Partial<Pick<Book, BulkPatchKey>>

/** `bulkEdit`'s report, also the progress event's payload (`running: false` ends the job). */
export interface BulkEditProgress {
  completed: number
  total: number
  /** Books whose row and `metadata.json` were written. */
  changed: number
  /** Books whose patch would have changed nothing — untouched, no claim, `last_modified` unmoved. */
  unchanged: number
  /** Books that vanished or have no files on the library. */
  skipped: number
  failed: number
  /** The books that failed, so the renderer can keep them selected as the retry set. */
  failedIds: string[]
  /** Why the loop ended before the last book, when it did. */
  stopped?: 'canceled' | 'offline'
  /** Last failure's message — one line. */
  lastError?: string
  running: boolean
}

const norm = (tag: string): string => tag.trim().toLowerCase()

/** Trim, drop empties, and collapse case-insensitive duplicates (first spelling wins). */
function cleanTags(tags: readonly string[] | undefined): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of tags ?? []) {
    const tag = raw.trim()
    const key = norm(tag)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(tag)
  }
  return out
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i])

/**
 * Build one book's patch from its current row (bulk edit D3). Pure; the main
 * process calls it inside the write loop, the renderer calls it over loaded
 * books for the modal's preview, which is a hint and never the write.
 *
 * Only keys whose value would differ are present, so an empty object means the
 * book is unchanged and the job can leave it — and its claims — alone. That is
 * also what keeps `markFromPatch` honest: it claims a field only on a book
 * whose value moved. The result never contains a key outside `BULK_PATCH_KEYS`.
 */
export function bulkPatch(book: BulkPatchSource, ops: BulkEditOps): BulkPatch {
  const patch: BulkPatch = {}

  if (ops.addTags || ops.removeTags) {
    const adds = cleanTags(ops.addTags)
    const removes = new Set(cleanTags(ops.removeTags).map(norm))
    const next = [...book.tags]
    const have = new Set(next.map(norm))
    for (const tag of adds) {
      if (have.has(norm(tag))) continue
      have.add(norm(tag))
      next.push(tag)
    }
    const kept = next.filter((tag) => !removes.has(norm(tag)))
    if (!sameList(kept, book.tags)) patch.tags = kept
  }

  if (ops.series) {
    const clearing = !('name' in ops.series)
    const name = 'name' in ops.series ? ops.series.name.trim() : null
    if (clearing || (name && name !== book.seriesName)) {
      const next = { seriesName: name || null, seriesIndex: null, seriesTotal: null }
      if (book.seriesName !== next.seriesName) patch.seriesName = next.seriesName
      if (book.seriesIndex !== null) patch.seriesIndex = null
      if (book.seriesTotal !== null) patch.seriesTotal = null
    }
  }

  if (ops.readStatus && ops.readStatus !== book.readStatus) patch.readStatus = ops.readStatus

  return patch
}
