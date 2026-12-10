import { resolve } from 'path'
import type { Book, CatalogSyncOutcome } from '@shared/book.types'
import * as catalog from './catalog'
import * as db from './db'
import { broadcast } from './events'
import * as nas from './nas-manager'
import { reconcileOwnedFields, sameOwnedFields } from './owned-fields'
import * as shelves from './shelves'

/**
 * Bridges catalog.json (NAS) and the local SQLite cache. Single-book writes
 * upsert asynchronously off the critical path; launch/connect and the manual
 * refresh/rebuild actions replace the local cache wholesale.
 */

// Roots already applied (or deliberately skipped) this session — reconnects
// must not re-apply and clobber books added since the first sync
const handledRoots = new Set<string>()
// Roots the user answered "Not Now" for this session: never applied
// automatically, even when the cache is another library's and a handled root
// would otherwise be synced again (see `syncOnConnect`)
const skippedRoots = new Set<string>()

/**
 * The `app_config` key naming the root the local cache mirrors
 * (`docs/invariants/nas-and-catalog.md`). Stamped by every adoption and by the
 * bootstrap; read by every write that falls back to the cache. Without it a
 * switch to a folder with no catalog wrote the previous library's books into
 * that folder's new `catalog.json` (the bootstrap, a per-book fallback, or a
 * bulk operation's full write), and the view went on showing them.
 */
export const CACHE_ROOT_KEY = 'cache_root'

/**
 * Whether the local cache describes `root`. Unset is trusted: every cache
 * written before the tag existed is the one library its machine has had, and
 * the first adoption or bootstrap stamps it. Compared through `resolve`, so the
 * same folder spelled with a trailing slash is the same root.
 */
function cacheMirrors(root: string): boolean {
  const tagged = db.getConfig(CACHE_ROOT_KEY)
  return tagged === null || resolve(tagged) === resolve(root)
}

function stampCacheRoot(root: string): void {
  db.setConfig(CACHE_ROOT_KEY, resolve(root))
}

/** The local cache as a source for `root`'s catalog: nothing when it mirrors another root. */
function cacheFor(root: string): Book[] {
  return cacheMirrors(root) ? db.getBooks() : []
}

// Tracks in-flight fire-and-forget writes so shutdown (and tests) can await
// them — see `flushPendingWrites`.
let pending: Promise<unknown> = Promise.resolve()
function track(p: Promise<unknown>): void {
  // The chain must never reject: it is awaited on the quit path, where a
  // failed catalog write is a tolerable loss (the catalog is derived, and
  // metadata.json already has the truth) but a blocked exit is not. Failures
  // are logged rather than discarded — a silently failing catalog write is
  // exactly the kind of thing that only surfaces as "the other machine never
  // saw my position".
  pending = pending.then(() =>
    p.catch((err) => console.error('[catalog] pending write failed:', err))
  )
}

export function upsertCatalog(books: Book[]): void {
  const root = nas.getLibraryRoot()
  if (!root || !nas.isOnline() || books.length === 0) return
  track(
    catalog
      .upsertIntoCatalog(root, books, () => cacheFor(root))
      .catch((err) => console.error('[catalog] upsert failed:', err))
  )
}

/**
 * Update only `fields` on the catalog's existing entry for each book, rather
 * than replacing the record. For background pushes (reading position) where
 * the rest of this machine's snapshot may be stale — see
 * `catalog.mergeBookFields`.
 */
export function updateCatalogFields(books: Book[], fields: readonly (keyof Book)[]): void {
  const root = nas.getLibraryRoot()
  if (!root || !nas.isOnline() || books.length === 0) return
  track(
    catalog
      .updateFieldsInCatalog(root, books, fields, () => cacheFor(root))
      .catch((err) => console.error('[catalog] field update failed:', err))
  )
}

export function removeBookFromCatalog(bookId: string): void {
  const root = nas.getLibraryRoot()
  if (!root || !nas.isOnline()) return
  track(
    catalog
      .removeFromCatalog(root, bookId, () => cacheFor(root))
      .catch((err) => console.error('[catalog] remove failed:', err))
  )
}

/**
 * One batched write from the local cache — call at the end of bulk operations.
 * Refused when the cache mirrors another root (after a "Not Now" on a library
 * that has a catalog, the cache is still the previous library's), because the
 * write would replace this root's catalog with that library's books.
 */
export function writeFullCatalog(root: string | null = nas.getLibraryRoot()): void {
  if (!root) return
  if (!cacheMirrors(root)) {
    console.warn(
      `[catalog] full write skipped: the local cache mirrors another library, not ${root}`
    )
    return
  }
  track(
    catalog
      .replaceCatalog(root, db.getBooks())
      .catch((err) => console.error('[catalog] full write failed:', err))
  )
}

/**
 * Replace `root`'s catalog with `books` rather than with the cache. For a write
 * whose books are known and the cache is not the source: the migration's
 * target, which is not the current root while it runs.
 */
export function writeCatalogOf(root: string, books: Book[]): void {
  track(
    catalog
      .replaceCatalog(root, books)
      .catch((err) => console.error('[catalog] full write failed:', err))
  )
}

/** Hold off the automatic on-connect apply for this root (user chose "Not Now"). */
export function skipRoot(root: string): void {
  handledRoots.add(root)
  skippedRoots.add(root)
}

/**
 * Parse `updatedAt` for the reconcile comparison below. Numeric, not
 * lexical: metadata.json is a documented external contract (hand-editable,
 * read by the iOS companion), so a trimmed-milliseconds or explicit-offset
 * timestamp must still compare correctly against Musaeum's own
 * `new Date().toISOString()` writes. A plain string compare gets that
 * backwards — `'…T10:00:00Z' > '…T10:00:00.500Z'` lexically (`'Z'` sorts
 * after `'.'`) even though the millisecond value is later in time. Missing,
 * empty, or unparseable all return `null` so every call site treats "no
 * valid time" as one case rather than risking a `NaN` comparison, which is
 * always `false` and would make an invalid value silently lose in both
 * comparison directions — never a safe default to rely on implicitly.
 */
function parseUpdatedAt(updatedAt: string | undefined): number | null {
  if (!updatedAt) return null
  const parsed = Date.parse(updatedAt)
  return Number.isNaN(parsed) ? null : parsed
}

/**
 * Reconcile incoming books' reading state against the local cache before a
 * wholesale `db.replaceAllBooks` — call immediately before every one of
 * them. Reading position is written to SQLite on every page turn but reaches
 * the NAS (metadata.json, catalog.json) on a trailing clock: a 30s throttle
 * for the former, session boundaries for the latter, and neither at all
 * while offline (`reading-state.ts` parks the report in memory instead, so
 * quitting offline loses it if nothing here restores it). A wholesale
 * replace with the incoming (stale) catalog view would silently erase the
 * newer local state.
 *
 * **The two halves are judged on clocks of their own** (portable-decisions
 * D5): the position by `readingState.updatedAt`, the status by `readStatusAt`.
 * They were one record on one clock, so a status decision made here kept an
 * *older* local position against the catalog's newer one — the residual
 * `docs/invariants/reader.md` recorded, and the thing this splits. Each field
 * keeps the local value only when the local clock is *strictly* newer and
 * parses; equal or unparseable-local keeps the incoming record, since adoption
 * is otherwise authoritative. Books whose local value won are pushed back to
 * catalog.json in one batched field-merge so the NAS catches up rather than
 * staying stale.
 *
 * Reads the local cache once — this runs on every connect/refresh over the
 * whole library (~6,900 books), not per book.
 */
function preserveLocalReadingState(incoming: Book[]): Book[] {
  const localById = new Map(db.getBooks().map((b) => [b.id, b]))
  const changed: Book[] = []
  const merged = incoming.map((book) => {
    const local = localById.get(book.id)
    if (!local) return book
    let out = book

    const localPosition = parseUpdatedAt(local.readingState?.updatedAt)
    if (local.readingState && localPosition !== null) {
      const incomingPosition = parseUpdatedAt(book.readingState?.updatedAt)
      if (incomingPosition === null || incomingPosition < localPosition) {
        out = { ...out, readingState: local.readingState }
      }
    }

    const localStatus = parseUpdatedAt(local.readStatusAt ?? undefined)
    if (localStatus !== null) {
      const incomingStatus = parseUpdatedAt(book.readStatusAt ?? undefined)
      if (incomingStatus === null || incomingStatus < localStatus) {
        out = { ...out, readStatus: local.readStatus, readStatusAt: local.readStatusAt }
      }
    }

    if (out !== book) changed.push(out)
    return out
  })
  // Field-merge, not upsert: the rest of each record is the catalog's own
  // (just-read) copy, and the enqueued write re-reads — so replacing the
  // whole entry could undo an edit that landed in between.
  if (changed.length > 0) {
    updateCatalogFields(changed, ['readingState', 'readStatus', 'readStatusAt'])
  }
  return merged
}

/**
 * Reconcile each incoming book's claim map against this machine's before a
 * wholesale replace — the second reconcile `adopt` runs, for the same reason as
 * the first: the replace would otherwise let whichever machine wrote last
 * silently delete the other's decisions. Ordered field by field
 * (`owned-fields.reconcileOwnedFields`). A book whose result differs from the
 * catalog's own entry is pushed back in one batched field-merge, like the
 * reading-state wins are. (`metadata.json` catches up on that book's next write —
 * recorded as a known residual in the portable-decisions plan.)
 *
 * A book this machine holds no claim on takes the incoming map as it is — that
 * is how the other machine's claim becomes a held field here — and a book the
 * catalog no longer has is not in `incoming` at all, so nothing is pushed for it.
 */
function preserveLocalOwnedFields(incoming: Book[]): Book[] {
  const localById = new Map(db.getBooks().map((b) => [b.id, b]))
  const changed: Book[] = []
  const merged = incoming.map((book) => {
    const local = localById.get(book.id)
    if (!local || !Object.keys(local.ownedFields).length) return book
    const ownedFields = reconcileOwnedFields(local.ownedFields, book.ownedFields, book.lastModified)
    if (sameOwnedFields(ownedFields, book.ownedFields)) return book
    const withClaims: Book = { ...book, ownedFields }
    changed.push(withClaims)
    return withClaims
  })
  if (changed.length > 0) updateCatalogFields(changed, ['ownedFields'])
  return merged
}

/**
 * Adopt the catalog at root as the local cache. Returns the book count.
 *
 * Also adopts `shelves.json` (bookshelves D4): this is the picker's "Use This
 * Library" path, and it adds `root` to `handledRoots` before returning, so
 * `syncOnConnect` treats this root as already handled and never runs again
 * this session — without adopting shelves here, choosing a library with no
 * shelves.json (or a different one) would leave the previous library's
 * shelves in the cache until a Reload or a relaunch.
 */
export async function applyCatalog(root: string): Promise<number> {
  const cat = await catalog.readCatalog(root)
  if (!cat) throw new Error('No readable catalog.json at the library root')
  adopt(cat.books, root)
  handledRoots.add(root)
  await shelves.adopt(root)
  return cat.books.length
}

/**
 * Land a catalog view as the local cache, and tell the renderer the two things
 * that changed.
 *
 * One function because there are four ways in — the on-connect sync, the manual
 * Reload, the rebuild walk and a direct `applyCatalog` — and the second event is
 * the one that gets forgotten. `replaceAllBooks` prunes the conflicts of any
 * book the incoming catalog no longer has (it runs with the foreign keys off and
 * deletes them in the same transaction), so an adoption can shrink the review
 * queue with nobody resolving anything; the badge in the sidebar is a number the
 * renderer was *told* rather than something it reads (`src/hooks/useLibrary.ts`),
 * so a prune that says nothing leaves it counting a book that is gone. Same
 * symptom as deleting one, through the other door — reported 2026-09-20 for the
 * delete path, and this is its sibling.
 */
function adopt(books: Book[], root: string): void {
  db.replaceAllBooks(preserveLocalOwnedFields(preserveLocalReadingState(books)))
  stampCacheRoot(root)
  broadcast('libraryChanged')
  broadcast('conflictQueueUpdated', db.getUnresolvedConflictCount())
}

/**
 * Once per session per root, when the library connects: adopt the catalog if
 * one exists; otherwise bootstrap it from a non-empty local cache (first
 * launch of a pre-catalog library) when that cache mirrors this root, and
 * adopt an empty library when it mirrors another.
 */
export async function syncOnConnect(): Promise<void> {
  const root = nas.getLibraryRoot()
  if (!root || !nas.isOnline() || skippedRoots.has(root)) return
  // Handled means "already synced this session, so a reconnect must not
  // re-apply over books added since". That only holds while the cache is this
  // library's: back on a folder after visiting another, the cache is the other
  // one's, and syncing again is what the switch needs
  if (handledRoots.has(root) && cacheMirrors(root)) return
  handledRoots.add(root)
  try {
    const result = await catalog.readCatalogDetailed(root)
    if (result.state === 'ok') {
      adopt(result.file.books, root)
    } else if (result.state === 'missing' && !cacheMirrors(root)) {
      // A folder with no catalog, and a cache that is another library's: this
      // library is empty. Adopted as empty, the same swap a library with a
      // catalog gets, so the view stops showing the other library's books and
      // nothing of them is written here
      adopt([], root)
    } else if (result.state === 'missing') {
      // Pre-catalog library on this machine: bootstrap the catalog from cache
      if (db.getBooks().length > 0) await catalog.replaceCatalog(root, db.getBooks())
      stampCacheRoot(root)
    } else if (result.state === 'invalid') {
      // Never bootstrap over a catalog that exists but can't be read — this
      // machine's cache may be stale; recovery is the manual rebuild action
      console.error(
        '[catalog] catalog.json exists but is unreadable — skipping sync; use Rebuild Catalog'
      )
    }
  } catch (err) {
    // Transient read failure: log and delete from handledRoots so a later
    // reconnect retries the sync instead of being permanently skipped
    console.error('[catalog] on-connect sync failed:', err)
    handledRoots.delete(root)
  }
  // Shelves are their own canonical file (bookshelves D1, D4), adopted after the
  // book swap so a member whose book just arrived is counted. Outside the
  // catalog's try: a missing or unreadable catalog says nothing about
  // shelves.json, and `adopt` never rejects.
  await shelves.adopt(root)
}

/**
 * Manual refresh: re-read the catalog; walk-and-rebuild when it is missing.
 *
 * The two outcomes are the same shape because this *becomes* the rebuild when
 * the catalog can't be read — which is what the Settings copy has to disclose,
 * since the only difference a user sees otherwise is a job that ought to take a
 * second taking minutes.
 *
 * **It agrees with the rebuild about a folder that is gone** (`docs/invariants/
 * nas-and-catalog.md`): one listing of `books/` — not a read per book, which
 * would make this the walk — finds the catalog entries whose folder is not
 * there. They are dropped from the cache and from `catalog.json`, exactly as a
 * rebuild would write it, and counted. A listing that fails (or a missing
 * `books/`) drops nothing: every entry is kept as it was and counted as
 * unreadable, because "cannot tell" is not "empty".
 */
export async function refreshLibrary(): Promise<CatalogSyncOutcome> {
  nas.assertOnline()
  const root = nas.getLibraryRoot()!
  const result = await catalog.readCatalogDetailed(root)
  let outcome: CatalogSyncOutcome
  if (result.state !== 'ok') {
    outcome = await rebuildCatalog()
  } else {
    const present = await catalog.listBookDirs(root)
    const books = result.file.books
    const kept = present ? books.filter((b) => present.has(catalog.bookDirName(b))) : books
    const gone = books.filter((b) => !kept.includes(b))
    adopt(kept, root)
    handledRoots.add(root)
    if (gone.length > 0) {
      console.warn(`[catalog] refresh: ${gone.length} book folder(s) are gone — dropped`)
      track(
        catalog
          .removeManyFromCatalog(
            root,
            gone.map((b) => b.id),
            () => cacheFor(root)
          )
          .catch((err) => console.error('[catalog] removing gone books failed:', err))
      )
    }
    outcome = {
      books: kept.length,
      canceled: false,
      gone: gone.length,
      unreadable: present ? 0 : books.length,
      // This path lists books/ and never a book's own folder, so it cannot tell
      // (the fallback above, a walk, does)
      filesMissing: 0
    }
  }
  // Reload re-reads shelves.json too (bookshelves D4) — here, after the swap,
  // and not in `rebuildCatalog`, which the spec keeps away from shelves. A
  // canceled walk changed no books, so the shelves have nothing to catch up on.
  if (!outcome.canceled) await shelves.adopt(root)
  return outcome
}

// Read by the walk's per-folder predicate, set by `cancelRefresh`.
//
// No "is anything running?" guard: `rebuildCatalog` resets this before every
// walk, so a cancel that arrives while nothing is running — or while a plain
// refresh (a catalog read with nothing to stop) is — is wiped by the next run
// rather than aborting it. That reset is the mechanism, and it is pinned by
// `stops the walk on cancel and writes nothing`'s sibling in
// `library-sync.test.ts`. A `rebuilding` flag was tried here first and removed:
// it claimed to protect that case and the mutation campaign showed it could be
// deleted without any test noticing.
let rebuildCanceled = false

/** Stop a running rebuild. A no-op when nothing is running. */
export function cancelRefresh(): void {
  rebuildCanceled = true
}

/** Recovery: walk books/<uuid>/metadata.json, rewrite the catalog, reload the cache. */
export async function rebuildCatalog(): Promise<CatalogSyncOutcome> {
  nas.assertOnline()
  const root = nas.getLibraryRoot()!
  rebuildCanceled = false
  // This machine's rows are what the walk measures `gone` against, and what it
  // carries forward for a folder it could not read (catalog.ts)
  const walked = await catalog.rebuildFromBookDirs(
    root,
    (p) => broadcast('catalogRebuildProgress', p),
    () => rebuildCanceled,
    cacheFor(root)
  )
  // `walked.books` is [] both when the user stopped the walk and when the library
  // has no books — the flag is the only thing that tells them apart, and the walk
  // wrote nothing in the canceled case (catalog.ts)
  if (rebuildCanceled) return { books: 0, canceled: true, gone: 0, unreadable: 0, filesMissing: 0 }
  adopt(walked.books, root)
  handledRoots.add(root)
  // Bare `false`: the early return above holds whenever the flag is set, so
  // reading it here would be the same value by a longer route
  return {
    books: walked.books.length,
    canceled: false,
    gone: walked.gone,
    unreadable: walked.unreadable,
    filesMissing: walked.filesMissing
  }
}

/**
 * Await every catalog write dispatched so far. The upsert helpers above are
 * deliberately fire-and-forget — they sit on the critical path of an import
 * or a page turn — but quit has to wait for them or `teardown` closes the
 * database and exits with catalog.json's read-modify-write still in flight,
 * leaving the derived cache one session behind on every machine. Never
 * rejects (see `track`); callers bound it with their own timeout rather than
 * this module arming a second one.
 */
export function flushPendingWrites(): Promise<void> {
  return pending.then(() => undefined)
}

/** Test-only helpers. */
export function resetForTests(): void {
  handledRoots.clear()
  skippedRoots.clear()
  // A write a previous case left in flight must not be waited on, or raced, by the next
  pending = Promise.resolve()
}
/** Alias of `flushPendingWrites`, kept for the tests that predate it. */
export function flushForTests(): Promise<unknown> {
  return flushPendingWrites()
}
