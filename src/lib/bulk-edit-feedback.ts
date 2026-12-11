import type { BulkEditProgress } from '@shared/bulk-edit.types'
import { truncate, type ToastContent } from '@/lib/metadata-feedback'

const books = (n: number): string => `${n} ${n === 1 ? 'book' : 'books'}`

/**
 * What to say when a bulk edit ends. The counts are in the toast because a
 * filtered view may drop the edited books from the screen the moment the
 * library reloads, so the list can no longer show what happened.
 */
export function describeBulkEdit(p: BulkEditProgress): ToastContent | null {
  if (p.total === 0) return null

  const rest: string[] = []
  if (p.unchanged > 0) rest.push(`${p.unchanged} already matched`)
  if (p.skipped > 0) rest.push(`${p.skipped} skipped`)
  const tail = rest.join(' · ')
  if (p.failed > 0) rest.push(`${p.failed} failed`)
  const edited = `Edited ${books(p.changed)}`
  const notReached = p.total - p.completed
  const counts = [`${p.changed} edited`, `${notReached} not reached`, ...rest].join(' · ')

  if (p.stopped === 'offline') {
    return {
      kind: 'error',
      message: 'Edit stopped — the library went offline',
      detail: counts
    }
  }
  if (p.stopped === 'canceled') {
    return { kind: 'info', message: 'Edit canceled', detail: counts }
  }
  if (p.failed > 0) {
    return {
      kind: 'error',
      message: `Edit failed for ${p.failed} of ${books(p.total)}`,
      detail: [edited, tail || null, p.lastError ? truncate(p.lastError) : null]
        .filter(Boolean)
        .join(' · ')
    }
  }
  if (p.changed === 0) {
    return {
      kind: 'info',
      message: 'Nothing to change',
      detail: p.unchanged === p.total ? `All ${books(p.total)} already matched` : tail || undefined
    }
  }
  return {
    kind: 'success',
    message: edited,
    detail: tail || undefined
  }
}
