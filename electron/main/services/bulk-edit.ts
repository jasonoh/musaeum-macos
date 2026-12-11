import { join } from 'path'
import type { Book } from '@shared/book.types'
import type { BulkEditOps, BulkEditProgress, BulkPatch } from '@shared/bulk-edit.types'
import { bulkPatch } from '@shared/bulk-edit.types'
import { assertBulkJobIdle, clearBulkJob, markBulkJob } from './bulk-job-gate'
import * as db from './db'
import { broadcast } from './events'
import * as fieldOverrides from './field-overrides'
import * as importer from './importer'
import * as librarySync from './library-sync'
import * as nas from './nas-manager'
import * as readingState from './reading-state'

/**
 * Edit tags, series and read status across many books as one job
 * (`docs/superpowers/specs/2026-12-10-bulk-and-multi-author-edit-design.md`).
 *
 * Not a loop of `libraryEdit.updateBook`: that is a `metadata.json` write, a
 * directory listing, a catalog upsert and a whole-library reload *per book*. This
 * job keeps the single-book write order (`updateBook` → `noteStatusChange` →
 * `markFromPatch` → `writeMetadataJson`) and drops the rest: no rename (a bulk
 * patch never holds a title — `BULK_PATCH_KEYS`), no per-book broadcast, and
 * the catalog takes books in chunks through `upsertCatalog` — never
 * `writeFullCatalog`, which would replace the other Mac's newer entries for
 * books this job never touched.
 */

/**
 * Books written to `metadata.json` per catalog upsert. It bounds what a crash
 * can leave as `metadata.json`-ahead-of-catalog (the catalog is derived and
 * adoption reconciles it), against one whole-catalog rewrite per chunk. AC19,
 * measured 2026-12-10 in-process on local disk over a 7000-book catalog: each
 * upsert costs ~11 ms, and 5,900 books took 3.7 s at 50, 2.9 s at 100 and
 * 2.6 s at 250. 100 keeps most of that gain while a crash leaves at most 100
 * books ahead of the catalog. Not measured on an SMB share.
 */
export const CHUNK = 100

let running = false
let canceled = false
let current: Promise<void> = Promise.resolve()

export function isBulkEditRunning(): boolean {
  return running
}

/** Stops the loop; the book in flight finishes and is counted. */
export function cancelBulkEdit(): void {
  if (running) canceled = true
}

/**
 * Validates synchronously and then runs in the background — the caller is an
 * IPC handler, and a job that takes minutes must not hold an `invoke` open.
 * Progress and completion arrive as `bulkEditProgress` events.
 */
export function startBulkEdit(ids: string[], ops: BulkEditOps): void {
  assertBulkJobIdle('edit')
  nas.assertOnline()
  running = true
  canceled = false
  markBulkJob('edit')
  current = run(ids, ops)
}

/**
 * Put a book back as it was before a patch (D6). A book is wholly written or
 * unchanged: when `metadata.json` rejects, the row must not stay ahead of its
 * file, or the next adoption reverts a visible edit. `setOwnedFields` goes last
 * and takes `before.lastModified`, so the row's clock is restored too.
 */
function restore(before: Book, patch: BulkPatch): void {
  const original: Record<string, unknown> = {}
  for (const key of Object.keys(patch) as (keyof Book)[]) original[key] = before[key]
  db.updateBook(before.id, original as Partial<Book>)
  db.touchReadStatusAt(before.id, before.readStatusAt)
  db.setOwnedFields(before.id, before.ownedFields, before.lastModified ?? undefined)
}

async function run(ids: string[], ops: BulkEditOps): Promise<void> {
  const progress: BulkEditProgress = {
    completed: 0,
    total: ids.length,
    changed: 0,
    unchanged: 0,
    skipped: 0,
    failed: 0,
    failedIds: [],
    running: true
  }
  broadcast('bulkEditProgress', { ...progress, failedIds: [...progress.failedIds] })
  let pending: Book[] = []
  const flush = (): void => {
    if (pending.length === 0) return
    librarySync.upsertCatalog(pending)
    pending = []
  }

  try {
    for (const id of ids) {
      if (canceled) {
        progress.stopped = 'canceled'
        break
      }
      // Every remaining write would fail the same way; one sentence beats N failures
      if (!nas.isOnline()) {
        progress.stopped = 'offline'
        break
      }

      let before: Book | null = null
      let patch: BulkPatch = {}
      let applied = false
      try {
        // Read inside the loop: the patch is built from the row as it is now,
        // never from a snapshot the modal took
        before = db.getBook(id)
        if (!before?.nasPath) {
          progress.skipped++
        } else {
          patch = bulkPatch(before, ops)
          if (Object.keys(patch).length === 0) {
            progress.unchanged++
          } else {
            applied = true
            db.updateBook(id, patch)
            readingState.noteStatusChange(id, patch, before)
            fieldOverrides.markFromPatch(id, patch, before)
            const book = db.getBook(id)!
            await importer.writeMetadataJson(join(nas.getLibraryRoot()!, before.nasPath), book)
            // Only a book whose file write resolved may reach the catalog
            pending.push(book)
            progress.changed++
            if (pending.length >= CHUNK) flush()
          }
        }
      } catch (err) {
        console.error(`[bulk-edit] ${id} failed:`, err)
        if (applied && before) {
          try {
            restore(before, patch)
          } catch (restoreErr) {
            console.error(`[bulk-edit] ${id} could not be restored:`, restoreErr)
          }
        }
        progress.failed++
        progress.failedIds.push(id)
        progress.lastError = err instanceof Error ? err.message : String(err)
      }
      progress.completed++
      broadcast('bulkEditProgress', { ...progress, failedIds: [...progress.failedIds] })
    }
  } finally {
    running = false
    canceled = false
    clearBulkJob('edit')
    progress.running = false
    flush()
    if (progress.changed > 0) broadcast('libraryChanged')
    broadcast('bulkEditProgress', { ...progress, failedIds: [...progress.failedIds] })
  }
}

/** Test-only helpers. */
export function flushForTests(): Promise<void> {
  return current
}
export function resetForTests(): void {
  running = false
  canceled = false
  current = Promise.resolve()
  clearBulkJob('edit')
}
