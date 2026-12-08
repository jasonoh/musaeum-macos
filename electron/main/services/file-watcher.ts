import { watch, FSWatcher } from 'chokidar'
import { promises as fs } from 'fs'
import { extname, join } from 'path'
import * as importer from './importer'
import * as nas from './nas-manager'

const WATCHED_EXTENSIONS = new Set(['.epub', '.mobi', '.azw3', '.pdf'])

let watcher: FSWatcher | null = null

/**
 * Files this session refused as duplicates, by path, with the size and mtime
 * they were refused at.
 *
 * A refused file stays in `imports/` on purpose, and every re-arm of the watcher
 * (a NAS reconnect, a library folder that went missing and came back) replays
 * `add` for everything there (`ignoreInitial: false`), so without this the same
 * refusal was extracted and reported again at each one (measured 2026-12-08: a
 * second "Already in the library" after the folder moved away and back).
 *
 * In memory, deliberately: a launch reports a refused file once, as a reminder
 * that something is waiting in the inbox; only the re-arms inside a session are
 * quiet. Only a duplicate is remembered: any other failure is retried at the
 * next re-arm, which is when a failure caused by the library going away
 * should be retried. A file that changes (a different size or mtime) or leaves
 * the folder is forgotten, so dropping it again reports it again.
 */
const refused = new Map<string, string>()

/** Size and mtime, or null when the file cannot be read. */
async function fingerprint(path: string): Promise<string | null> {
  try {
    const { size, mtimeMs } = await fs.stat(path)
    return `${size}:${mtimeMs}`
  } catch {
    return null
  }
}

/** The file left `imports/`: a later drop at the same path is a new file. */
export function forgetRefused(path: string): void {
  refused.delete(path)
}

/**
 * Watch {library_root}/imports/ — files dropped there (e.g. via Finder or
 * another machine on the network) are imported and then removed.
 */
export function startWatcher(): void {
  stopWatcher()
  const root = nas.getLibraryRoot()
  if (!root || !nas.isOnline()) return

  const importsDir = join(root, 'imports')
  watcher = watch(importsDir, {
    ignoreInitial: false,
    depth: 0,
    // Wait for files to finish copying before importing
    awaitWriteFinish: { stabilityThreshold: 2_000, pollInterval: 500 }
  })

  watcher.on('add', (path) => {
    if (!WATCHED_EXTENSIONS.has(extname(path).toLowerCase())) return
    void importAndRemove(path)
  })
  watcher.on('unlink', forgetRefused)
}

/**
 * Import a dropped file and, only if the book is now in the library, remove it.
 * A duplicate is refused rather than asked about — the watcher runs whether or
 * not a window is open to answer — and a refused file stays in `imports/` for
 * the person to look at. Nothing but a settled import may delete a source.
 * A file this session already refused, unchanged, is not imported again (see
 * `refused`).
 */
export async function importAndRemove(path: string): Promise<void> {
  const seen = await fingerprint(path)
  if (seen !== null && refused.get(path) === seen) return
  try {
    const [result] = await importer.addFiles([path], { duplicate: 'reject' })
    if (result?.success) {
      await fs.rm(path, { force: true })
    } else if (result?.duplicate && seen !== null) {
      refused.set(path, seen)
    }
  } catch (err) {
    console.error('[watcher] import failed:', err)
  }
}

export function stopWatcher(): void {
  void watcher?.close()
  watcher = null
}

/** Re-arm the watcher whenever NAS connectivity changes. */
export function bindToNAS(): void {
  nas.onStatusChange((status) => {
    if (status.state === 'connected') startWatcher()
    else stopWatcher()
  })
}
