import { useMemo } from 'react'
import { deviceScanned } from '@/lib/device-scope'
import { useDeviceStore } from '@/stores/device.store'
import { useLibraryStore } from '@/stores/library.store'
import { useNASStore } from '@/stores/nas.store'
import { useUIStore } from '@/stores/ui.store'
import { useBookNavigation } from '@/hooks/useBookNavigation'
import { useGridFlip } from '@/hooks/useGridFlip'
import { useRowPitchCheck } from '@/hooks/useRowPitchCheck'
import {
  rowWindow,
  useAnchoredScroll,
  useResetScrollOnResultChange,
  useScrollMetrics
} from '@/hooks/useVirtualRows'
import { resultSetKey } from '@/lib/resultSetIdentity'
import { libraryViewState } from '@/lib/library-emptiness'
import { BookCard, CARD_META_HEIGHT, CARD_META_MARGIN } from './BookCard'
import { EmptyLibrary } from '@/components/shared/EmptyLibrary'

/**
 * Layout constants mirroring the Tailwind classes on the scroll container.
 * The virtualizer derives column count and row height from these rather than
 * measuring cards, so any change here must move with the classes below.
 */
const PAD_X = 24 // px-6
const MIN_CARD_WIDTH = 140
const GAP_X = 20 // gap-x-5
const GAP_Y = 24 // gap-y-6
const PAD_TOP = 20 // py-5 — row 0 starts this far into the scroll content
const OVERSCAN_ROWS = 2

/** Column count `repeat(auto-fill, minmax(MIN_CARD_WIDTH, 1fr))` would pick. */
function columnCount(contentWidth: number): number {
  return Math.max(1, Math.floor((contentWidth + GAP_X) / (MIN_CARD_WIDTH + GAP_X)))
}

export function GridView() {
  const books = useLibraryStore((s) => s.books)
  const query = useLibraryStore((s) => s.query)
  const loading = useLibraryStore((s) => s.loading)
  const filters = useLibraryStore((s) => s.filters)
  // The same fact the write-gating components read: this pane's first-run copy
  // is a promise that a book dropped or picked here will land, and only
  // 'connected' keeps it (see `library-emptiness.ts`)
  const storageConnected = useNASStore((s) => s.status?.state === 'connected')
  const shelfId = useLibraryStore((s) => s.activeShelfId)
  const deviceId = useLibraryStore((s) => s.activeDeviceId)
  const scanned = useDeviceStore((s) => (deviceId ? deviceScanned(deviceId, s.onDevice) : true))
  const view = libraryViewState({
    loading,
    query,
    filters,
    resultCount: books.length,
    storageConnected,
    shelfId,
    device: deviceId ? { scanned } : null
  })
  const resultKey = useLibraryStore((s) =>
    resultSetKey({
      query: s.query,
      filters: s.filters,
      sort: s.sort,
      shelfId: s.activeShelfId,
      deviceId: s.activeDeviceId
    })
  )
  // Both side panels (one book's details, several books' actions) take 360px
  // from this grid, which is what the glide in `useGridFlip` covers for
  const panelOpen = useUIStore((s) => s.selection.ids.size > 0)
  // The book the reader last touched; `useBookNavigation` already renders this view on every move of it
  const cursorId = useUIStore((s) => s.selection.cursor)
  const bookIds = useMemo(() => books.map((b) => b.id), [books])
  const { ref, node, metrics, sync } = useScrollMetrics<HTMLDivElement>()

  const contentWidth = Math.max(0, metrics.width - PAD_X * 2)
  const columns = columnCount(contentWidth)
  const cardWidth = (contentWidth - GAP_X * (columns - 1)) / columns
  // Cover is aspect-[2/3]; the meta block below it is fixed-height by design.
  const rowHeight = cardWidth * 1.5 + CARD_META_MARGIN + CARD_META_HEIGHT + GAP_Y
  const rows = Math.ceil(books.length / columns)
  const { start, end, padTop, padBottom } = rowWindow(rows, rowHeight, metrics, OVERSCAN_ROWS)

  // Registered before the anchor hook so its layout effect restores the anchor
  // first and this ensure-visible pass gets the final say on the selection
  useBookNavigation({
    node,
    columns,
    rowHeight,
    contentTop: PAD_TOP,
    ready: contentWidth > 0 && books.length > 0
  })
  // Must run before useAnchoredScroll below — see useResetScrollOnResultChange's
  // comment — so a result-set change's anchor is recorded against the reset
  // scrollTop, not a stale one.
  useResetScrollOnResultChange(node, resultKey)
  useAnchoredScroll(node, bookIds, columns, rowHeight, PAD_TOP, metrics.scrollTop, cursorId, sync)
  // Dev-only: the rows the browser laid out are `rowHeight` apart, as assumed
  // above. Before the glide below starts this commit's animations
  useRowPitchCheck(node, 'grid', rowHeight, `${start}-${end}-${columns}`, metrics.width)
  // After the anchor hook, which re-positions the scroll the tiles are measured against
  useGridFlip(node, panelOpen, metrics.width, metrics.scrollTop)

  return (
    <div ref={ref} className="no-scroll-anchor h-full overflow-y-auto px-6 py-5">
      {view !== 'books' ? (
        <EmptyLibrary state={view} query={query} />
      ) : (
        // Width is 0 until the container is measured; rendering cards then
        // would flash them at zero width.
        contentWidth > 0 && (
          <>
            <div aria-hidden style={{ height: padTop }} />
            <div
              data-pitch-rows
              className="grid"
              style={{
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                columnGap: GAP_X,
                rowGap: GAP_Y
              }}
            >
              {books.slice(start * columns, end * columns).map((book) => (
                <BookCard key={book.id} book={book} />
              ))}
            </div>
            <div aria-hidden style={{ height: padBottom }} />
          </>
        )
      )}
    </div>
  )
}
