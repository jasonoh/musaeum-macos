import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type {
  Book,
  BookFilters,
  BookFormat,
  BookSort,
  CatalogSyncOutcome,
  CatalogSyncState,
  ImportProgress,
  LibraryFacets,
  ReadStatus
} from '@shared/book.types'
import { isBookSort } from '@shared/book.types'
import type { ShelfKind } from '@shared/shelf.types'
import {
  applyRebuildProgress,
  settleCatalogSync,
  settledLineExpires,
  startCatalogSync
} from '@/lib/catalog-sync'
import { defaultShelfSort, orderBooksBy } from '@/lib/queue-order'
import { resultSetKey } from '@/lib/resultSetIdentity'
import { scopeToDevice } from '@/lib/device-scope'
import { useDeviceStore } from '@/stores/device.store'
import type { BulkHydrateProgress } from '@shared/metadata.types'
import type { BulkEditProgress } from '@shared/bulk-edit.types'

export type FacetKind = 'authors' | 'series' | 'tags' | 'formats' | 'readStatus'

interface LibraryState {
  /** What the views show: `loadedBooks`, narrowed to the open device's books when one is. */
  books: Book[]
  /**
   * The last read, before any device scope. Presence lives in the device store,
   * not SQLite, so a device scope is a renderer-side narrowing of this list and
   * `books` is re-derived from it whenever either side moves.
   */
  loadedBooks: Book[]
  facets: LibraryFacets | null
  loading: boolean
  query: string
  filters: BookFilters
  sort: BookSort
  /**
   * The open shelf, or null for the whole library (bookshelves D7). Sits above
   * the facet filters: **Clear** empties `filters` and leaves this alone.
   *
   * Not persisted, and not restored at launch — the store's existing
   * "never reopen filtered" rule, for the same reason.
   */
  activeShelfId: string | null
  /**
   * The open device, or null (mutually exclusive with `activeShelfId`): the grid
   * and list show the books on that device, so they can be removed from it.
   * Facets stay library-wide. Not persisted, like the shelf.
   */
  activeDeviceId: string | null
  /**
   * The library's *own* sort — the only one that outlives the session (D8).
   * While a shelf is open `sort` is that shelf's sort, and this is what leaving
   * restores; while the library is on screen the two are kept equal.
   */
  librarySort: BookSort
  importJobs: Record<string, ImportProgress>
  /**
   * The refresh-or-rebuild the status bar is showing — live counter, then the
   * settled line. Session-only, and deliberately not the surface that
   * triggered it: the job outlives the Settings dialog.
   */
  catalogSync: CatalogSyncState | null
  /** Live bulk re-hydration progress, or null when no job is running. */
  bulkHydrate: BulkHydrateProgress | null
  setBulkHydrate(p: BulkHydrateProgress | null): void
  /** The running bulk metadata edit, or null. */
  bulkEdit: BulkEditProgress | null
  setBulkEdit(p: BulkEditProgress | null): void

  /**
   * Where a queue drag would land, painted by the open row or card. Session-only
   * view state; nothing reads it but the indicator.
   */
  dropMark: { bookId: string; side: 'before' | 'after' } | null
  setDropMark(mark: { bookId: string; side: 'before' | 'after' } | null): void
  /**
   * Counts the pending-order changes of the open queue. A `load()` remembers the
   * value it started at and drops its answer if it moved, so a read that was in
   * flight across a reorder cannot snap the rows back.
   */
  reorderGen: number
  /**
   * Show `ids` as the order of the open list, ahead of main's answer. Bumps `reorderGen`.
   *
   * **An authoritative `load()` must follow every call.** A read this bump
   * invalidates returns *before* it clears `loading`, so a caller that sets a
   * pending order and walks away strands the list on a spinner. `reorderInQueue`
   * is the only caller, and its `finally` is where that is kept.
   */
  setBookOrder(ids: readonly string[]): void
  /** The pending order is over: reads started from here on are authoritative again. Bumps `reorderGen`. */
  settleReorder(): void

  load(): Promise<void>
  setQuery(query: string): void
  toggleFilter(kind: FacetKind, value: string): void
  clearFilters(): void
  /**
   * Show every book one person wrote or co-wrote: the whole library, no query,
   * no other facet, in the library's own sort. Leaves an open shelf for that.
   */
  filterByAuthor(name: string): void
  setSort(sort: BookSort): void
  /**
   * Open a shelf, or leave it with null. Remembers and restores the library sort.
   * `kind` picks the shelf's default order (a queue opens on Queue Order) and is
   * passed by the caller: this store cannot import the shelves store (a cycle).
   */
  setActiveShelf(shelfId: string | null, kind?: ShelfKind): void
  /** Drop a scope the shelf list no longer holds. See the docblock. */
  reconcileScope(existingShelfIds: string[]): void
  /** Open a device's books, or leave with null. Leaves any shelf; the library sort carries through. */
  setActiveDevice(deviceId: string | null): void
  /** Leave the device scope when its device is no longer connected. */
  reconcileDeviceScope(connectedDeviceIds: string[]): void
  /** Re-derive `books` from `loadedBooks` — presence moved, or the scope did. */
  syncDeviceScope(): void
  upsertImportJob(progress: ImportProgress): void
  removeImportJob(jobId: string): void
  refreshLibrary(): Promise<void>
  rebuildCatalog(): Promise<void>
  /** Stop a running rebuild. A no-op when nothing is running. */
  cancelRefresh(): Promise<void>
  /** A folder tick from the walk, arriving as the `catalogRebuildProgress` event. */
  setCatalogRebuildProgress(p: { completed: number; total: number } | null): void
  dismissCatalogSync(): void
}

const EMPTY_FILTERS: BookFilters = {}

/**
 * How long a *successful* sync keeps its settled line. A canceled or failed
 * one has no deadline: those are the states a user has to act on, and the
 * whole point of the line is that a job which stops reporting at the moment it
 * matters is indistinguishable from one that finished (`refresh-feedback.md`).
 */
const SETTLED_DONE_MS = 8_000

let settledTimer: ReturnType<typeof setTimeout> | null = null

/**
 * The identity of a read, in `resultSetKey`'s own terms.
 *
 * `load()` uses this to answer "is the thing I was asked for still the thing the
 * store wants?" — so "what a read reads" has one definition rather than two, and
 * it is the same one the views use to decide whether their result set changed.
 */
function readIdentity(
  s: Pick<LibraryState, 'query' | 'filters' | 'sort' | 'activeShelfId'>
): string {
  return resultSetKey({
    query: s.query,
    filters: s.filters,
    sort: s.sort,
    shelfId: s.activeShelfId
  })
}

/**
 * What outlives the session: the library's own sort, and nothing else.
 *
 * Exported rather than left inline so the rule has a decider, the `persistedUIState`
 * pattern. D8's sentence is exact — the library sort "remains the only persisted
 * sort" — so while a shelf is open this deliberately persists `librarySort`, not
 * the effective `sort`, which is then *Date Added to Shelf*.
 */
export const persistedLibraryState = (s: LibraryState): Pick<LibraryState, 'sort'> => ({
  // D8: the library sort is the only persisted sort. While a shelf is open the
  // state's `sort` is *Date Added to Shelf*, which means nothing without a shelf
  // and would come back as the library's own order on the next launch
  sort: s.librarySort
})

/**
 * A restored sort, or null when storage holds nothing this build may use.
 *
 * `isBookSort` alone is no longer enough — it accepts `shelf_added` since slice
 * 1 and `shelf_position` since the reading queue, so a build that persisted
 * either would restore a library sorted by a shelf's membership, which it has
 * none of. Exported for the same reason `persistedUIState` is: the rule gets
 * a decider instead of a case that reaches into the storage backend.
 */
export function restoredSort(value: unknown): BookSort | null {
  return isBookSort(value) && value.field !== 'shelf_added' && value.field !== 'shelf_position'
    ? value
    : null
}

export const useLibraryStore = create<LibraryState>()(
  persist(
    (set, get) => {
      /**
       * One refresh-or-rebuild, start to settle. Both entry points funnel
       * through here so neither trigger (Settings) can leave the status bar's
       * line running, and so the two cannot drift in what they report.
       *
       * The settle reads `kind` back out of the current state rather than
       * using the argument: a Refresh whose catalog is unreadable *becomes* a
       * rebuild mid-flight (`library-sync.refreshLibrary`), and
       * `setCatalogRebuildProgress` is what notices. Overwriting with the
       * argument at the end would relabel the very run the user watched.
       */
      const runCatalogSync = async (
        kind: 'refresh' | 'rebuild',
        run: () => Promise<CatalogSyncOutcome>
      ): Promise<void> => {
        if (settledTimer) clearTimeout(settledTimer)
        settledTimer = null
        set({ catalogSync: startCatalogSync(kind) })

        let outcome: 'done' | 'canceled' | 'failed'
        let books: number | null = null
        let report = { gone: 0, unreadable: 0, filesMissing: 0 }
        try {
          const result = await run()
          books = result.books
          report = {
            gone: result.gone,
            unreadable: result.unreadable,
            filesMissing: result.filesMissing
          }
          outcome = result.canceled ? 'canceled' : 'done'
        } catch (err) {
          console.error(`catalog ${kind} failed:`, err)
          outcome = 'failed'
        }

        const settled = settleCatalogSync(get().catalogSync, kind, outcome, books, report)
        set({ catalogSync: settled })
        if (settledLineExpires(settled)) {
          settledTimer = setTimeout(
            () => set((s) => (s.catalogSync?.outcome === 'done' ? { catalogSync: null } : {})),
            SETTLED_DONE_MS
          )
        }
      }

      return {
        books: [],
        loadedBooks: [],
        facets: null,
        loading: false,
        query: '',
        filters: EMPTY_FILTERS,
        sort: { field: 'title', direction: 'asc' },
        librarySort: { field: 'title', direction: 'asc' },
        activeShelfId: null,
        activeDeviceId: null,
        importJobs: {},
        catalogSync: null,
        bulkHydrate: null,
        bulkEdit: null,
        dropMark: null,
        reorderGen: 0,

        async load() {
          const { query, filters, sort, activeShelfId, reorderGen } = get()
          // The identity of *this* read, so a slower earlier one cannot land on
          // top of a later one. Two shelf switches in quick succession issue two
          // scoped reads and the SQL they run is not the same cost, so the older
          // answer can arrive last — which would leave the view showing one
          // shelf's rows while `activeShelfId` names another.
          const at = readIdentity({ query, filters, sort, activeShelfId })
          set({ loading: true })
          try {
            // The scope travels on the read, not in `filters` (R4): it is not
            // one of the filter sidebar's facets, so *Clear* cannot reach it and
            // `hasActive` cannot claim it — the spec's "Clear keeps the shelf",
            // true by construction
            const scope = activeShelfId ? { shelfId: activeShelfId } : undefined
            const books = query.trim()
              ? await window.Musaeum.library.searchBooks(query, sort, scope)
              : await window.Musaeum.library.getBooks({
                  ...filters,
                  sort,
                  ...(activeShelfId ? { shelfId: activeShelfId } : {})
                })
            const facets = await window.Musaeum.library.getFacets(scope)
            // A scope, sort, query or filter that moved while this read was in
            // flight has issued a read of its own; that one owns the result set
            // and the loading flag, and this answer is stale
            if (readIdentity(get()) !== at) return
            // A reorder that began (or settled) while this read was in flight owns
            // the rows: this answer predates it, and applying it would snap the
            // pending order back. The authoritative read that follows resets `loading`
            if (get().reorderGen !== reorderGen) return
            // The device scope is read now, not at the start: moving between the
            // library and a device changes no read, only what is shown of it
            set({
              loadedBooks: books,
              books: scopeToDevice(books, get().activeDeviceId, useDeviceStore.getState().onDevice),
              facets,
              loading: false
            })
          } catch (err) {
            console.error('library load failed:', err)
            if (readIdentity(get()) === at && get().reorderGen === reorderGen) {
              set({ loading: false })
            }
          }
        },

        setQuery(query) {
          set({ query })
          void get().load()
        },

        toggleFilter(kind, value) {
          const filters = { ...get().filters }
          const current = new Set<string>((filters[kind] as string[] | undefined) ?? [])
          if (current.has(value)) current.delete(value)
          else current.add(value)
          if (current.size === 0) delete filters[kind]
          else if (kind === 'formats') filters.formats = [...current] as BookFormat[]
          else if (kind === 'readStatus') filters.readStatus = [...current] as ReadStatus[]
          else filters[kind] = [...current]
          set({ filters })
          void get().load()
        },

        clearFilters() {
          set({ filters: EMPTY_FILTERS })
          void get().load()
        },

        filterByAuthor(name) {
          const { activeShelfId, librarySort } = get()
          set({
            query: '',
            filters: { coAuthor: name },
            activeDeviceId: null,
            ...(activeShelfId ? { activeShelfId: null, sort: librarySort } : {})
          })
          void get().load()
        },

        /**
         * Entering a shelf sets its default order and remembers the library's;
         * leaving restores it. The memory is written only from *outside* a
         * shelf: switching straight from one shelf to another must not
         * overwrite it with a shelf sort, and a sort chosen inside a shelf is
         * that visit's own (R1).
         */
        setActiveShelf(shelfId, kind = 'manual') {
          const { activeShelfId, activeDeviceId, sort, librarySort } = get()
          // "Library" leaves a device as well as a shelf
          if (shelfId === null && activeDeviceId) {
            get().setActiveDevice(null)
            return
          }
          if (shelfId === activeShelfId) return
          if (shelfId === null) {
            set({ activeShelfId: null, sort: librarySort })
          } else {
            set({
              activeShelfId: shelfId,
              activeDeviceId: null,
              librarySort: activeShelfId ? librarySort : sort,
              sort: defaultShelfSort(kind)
            })
          }
          void get().load()
        },

        /**
         * A scope whose shelf has gone: deleted here, deleted on another Mac, or
         * a library root switched to one that never had it. Main broadcasts on
         * every adoption as well as every write, so this runs whenever the list
         * is refreshed — and without it the app would sit on a scope no list
         * holds, where every read answers nothing and every write refuses
         * ("That shelf no longer exists"). Leaving the scope keeps the query and
         * the filters: they are the user's, and they were not what vanished.
         */
        reconcileScope(existingShelfIds) {
          const { activeShelfId } = get()
          if (!activeShelfId || existingShelfIds.includes(activeShelfId)) return
          get().setActiveShelf(null)
        },

        /**
         * Entering a device keeps the user's library sort — there is no device
         * default — so `sort` and `librarySort` stay equal and `setSort` writes
         * both. Coming from a shelf is the one case that needs a read: that
         * shelf's sort and rows are what is loaded.
         */
        setActiveDevice(deviceId) {
          const { activeDeviceId, activeShelfId, librarySort } = get()
          if (deviceId === activeDeviceId) return
          const fromShelf = deviceId !== null && activeShelfId !== null
          set({
            activeDeviceId: deviceId,
            ...(fromShelf ? { activeShelfId: null, sort: librarySort } : {})
          })
          if (fromShelf) void get().load()
          else get().syncDeviceScope()
        },

        reconcileDeviceScope(connectedDeviceIds) {
          const { activeDeviceId } = get()
          if (!activeDeviceId || connectedDeviceIds.includes(activeDeviceId)) return
          get().setActiveDevice(null)
        },

        syncDeviceScope() {
          const { loadedBooks, activeDeviceId } = get()
          set({
            books: scopeToDevice(loadedBooks, activeDeviceId, useDeviceStore.getState().onDevice)
          })
        },

        setSort(sort) {
          set(get().activeShelfId ? { sort } : { sort, librarySort: sort })
          void get().load()
        },

        upsertImportJob(progress) {
          set((s) => ({ importJobs: { ...s.importJobs, [progress.jobId]: progress } }))
        },

        removeImportJob(jobId) {
          set((s) => {
            const jobs = { ...s.importJobs }
            delete jobs[jobId]
            return { importJobs: jobs }
          })
        },

        async refreshLibrary() {
          await runCatalogSync('refresh', () => window.Musaeum.library.refreshLibrary())
        },

        async rebuildCatalog() {
          await runCatalogSync('rebuild', () => window.Musaeum.library.rebuildCatalog())
        },

        async cancelRefresh() {
          try {
            await window.Musaeum.library.cancelRefresh()
          } catch (err) {
            console.error('catalog refresh cancel failed:', err)
          }
        },

        setCatalogRebuildProgress(p) {
          // Also the signal that a Reload became a rebuild: the walk is the only
          // thing that reports folder counts (`library-sync.refreshLibrary`
          // delegates when the catalog can't be read), so this is where a user
          // who expected a second gets told they are in for minutes.
          if (p === null) return
          set((s) => ({ catalogSync: applyRebuildProgress(s.catalogSync, p) }))
        },

        dismissCatalogSync() {
          if (settledTimer) clearTimeout(settledTimer)
          settledTimer = null
          set({ catalogSync: null })
        },

        setBulkHydrate(p) {
          set({ bulkHydrate: p })
        },

        setBulkEdit(p) {
          set({ bulkEdit: p })
        },

        setDropMark(mark) {
          set({ dropMark: mark })
        },

        setBookOrder(ids) {
          set((s) => ({
            loadedBooks: orderBooksBy(s.loadedBooks, ids),
            books: orderBooksBy(s.books, ids),
            reorderGen: s.reorderGen + 1
          }))
        },

        settleReorder() {
          set((s) => ({ reorderGen: s.reorderGen + 1 }))
        }
      }
    },
    {
      // Sort is the only durable preference here. Query and filters are not
      // restored on purpose: reopening to a filtered library that looks like
      // a much smaller one is the kind of state a user can't see the cause of.
      // The *open shelf* is not restored either, for the same reason.
      name: 'musaeum.library',
      partialize: persistedLibraryState,
      merge: (persisted, current) => {
        const { sort } = (persisted ?? {}) as { sort?: unknown }
        const restored = restoredSort(sort)
        return restored ? { ...current, sort: restored, librarySort: restored } : current
      }
    }
  )
)
