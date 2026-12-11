import { promises as fs } from 'fs'
import { extname, join } from 'path'
import type { BulkHydrateProgress } from '@shared/metadata.types'
import { READABLE_FORMATS } from '@shared/book.types'
import { assertBulkJobIdle, clearBulkJob, markBulkJob } from './bulk-job-gate'
import * as db from './db'
import { broadcast } from './events'
import * as importer from './importer'
import * as librarySync from './library-sync'
import * as nas from './nas-manager'
import * as sidecar from './sidecar'

/**
 * Re-hydrate many books as one job.
 *
 * Not a loop in the renderer: `importer.hydrate` upserts the catalog and
 * broadcasts `libraryChanged` per book, so fifty books would mean fifty
 * whole-file catalog rewrites over SMB and fifty full library reloads. Worse,
 * the sidecar dispatches on a thread pool, so a renderer loop would fan out
 * fifty *concurrent* hydrations at rate-limited metadata APIs.
 *
 * So: sequential, batched (the catalog is written once at the end), and
 * cancellable, because a few hundred books is minutes of work.
 */

const HYDRATABLE = READABLE_FORMATS.map((f) => `.${f}`)

/**
 * The one place that decides what a book can be hydrated from — shared with
 * the single-book `metadata:rehydrateBook` handler so the two cannot drift.
 * PDF-only books have nothing here, and are skipped rather than failed.
 *
 * Read in preference order, not `readdir` order. `readdir` is not sorted (it
 * is directory order), and the sidecar extracts embedded metadata from an
 * EPUB or a PDF and nothing else — so a `.find()` over the listing hands it
 * whichever file the filesystem happens to return first, and on a book that
 * holds both an `.azw3` and an `.epub` that silently drops the embedded
 * stage: its identifiers, its cover fallback, and a description the
 * `longest wins` rule would have preferred over a fetched one. Measured on
 * 200 real book folders, 14 handed over the azw3 with an epub beside it.
 */
export async function findHydratableFile(bookDir: string): Promise<string | null> {
  const files = await fs.readdir(bookDir)
  for (const ext of HYDRATABLE) {
    const match = files.find((f) => extname(f).toLowerCase() === ext)
    if (match) return join(bookDir, match)
  }
  return null
}

let running = false
let canceled = false
let current: Promise<void> = Promise.resolve()

/**
 * Refresh one book on request — `metadata:rehydrateBook`'s body. The one
 * awaited hydration: this call is a user action, not a background chore, so the
 * caller is told what happened rather than being left to watch the card. Import
 * and the bulk job keep the non-blocking contract — there is nothing to report
 * to, and fifty books must not hold one invoke open for minutes.
 */
export async function rehydrateBook(bookId: string): ReturnType<typeof importer.hydrate> {
  nas.assertOnline()
  // Before the fetch below, because a failure after it has no channel home
  sidecar.assertAvailable()
  const book = db.getBook(bookId)
  if (!book?.nasPath) throw new Error('Book not found')
  const bookDir = join(nas.getLibraryRoot()!, book.nasPath)
  const file = await findHydratableFile(bookDir)
  if (!file) throw new Error('No EPUB, MOBI or AZW3 file to refresh from')
  return importer.hydrate(bookId, file, bookDir)
}

export function isBulkHydrateRunning(): boolean {
  return running
}

/** Stops the loop; the book in flight still finishes and is counted. */
export function cancelBulkHydrate(): void {
  if (running) canceled = true
}

/**
 * Validates synchronously and then runs in the background — the caller is an
 * IPC handler, and a job that takes minutes must not hold an `invoke` open.
 * Progress and completion arrive as `bulkHydrateProgress` events.
 */
export function startBulkHydrate(ids: string[]): void {
  // One bulk writer at a time, in either direction: a fetch begun before an
  // edit's claim existed would overwrite it (see `bulk-job-gate.ts`)
  assertBulkJobIdle('hydrate')
  nas.assertOnline()
  // Same reason as the single-book path: once the job is running its only
  // channel is progress events, and every book would report as a bare failure
  sidecar.assertAvailable()
  running = true
  canceled = false
  markBulkJob('hydrate')
  current = run(ids)
}

async function run(ids: string[]): Promise<void> {
  const progress: BulkHydrateProgress = {
    completed: 0,
    total: ids.length,
    failed: 0,
    skipped: 0,
    updated: 0,
    duplicates: 0,
    running: true
  }
  broadcast('bulkHydrateProgress', { ...progress })
  let hydrated = 0

  try {
    for (const id of ids) {
      if (canceled) {
        progress.stopped = 'canceled'
        break
      }
      // Every remaining write would fail anyway; stopping and saying so beats
      // reporting fifty separate failures
      if (!nas.isOnline()) {
        progress.stopped = 'offline'
        break
      }

      const book = db.getBook(id)
      if (!book?.nasPath) {
        progress.skipped++
      } else {
        const bookDir = join(nas.getLibraryRoot()!, book.nasPath)
        try {
          const file = await findHydratableFile(bookDir)
          if (!file) {
            progress.skipped++
          } else {
            const outcome = await importer.hydrate(id, file, bookDir, undefined, { batched: true })
            // `hydrate` returns its failure rather than throwing, so this is
            // the only place the job can learn a book didn't make it — counting
            // it as done is what made `failed` a number that never moved.
            if (outcome.ok) {
              hydrated++
              if (outcome.changed.length > 0) progress.updated++
              // Reported, never acted on — and counted here because this job's
              // only report is a count of everything else it saw
              if (outcome.duplicate) progress.duplicates++
            } else {
              progress.failed++
              progress.lastError = outcome.error
            }
          }
        } catch (err) {
          // `hydrate` swallows its own pipeline failures (a book keeps its
          // embedded metadata), so this catches the surrounding I/O only
          console.error(`[bulk-hydrate] ${id} failed:`, err)
          progress.failed++
          progress.lastError = err instanceof Error ? err.message : String(err)
        }
      }
      progress.completed++
      broadcast('bulkHydrateProgress', { ...progress })
    }
  } finally {
    running = false
    canceled = false
    clearBulkJob('hydrate')
    progress.running = false
    if (hydrated > 0) {
      librarySync.writeFullCatalog()
      broadcast('libraryChanged')
    }
    broadcast('bulkHydrateProgress', { ...progress })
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
  clearBulkJob('hydrate')
}
