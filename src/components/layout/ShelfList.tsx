import { useCallback, useEffect, useRef, useState } from 'react'
import type { ShelfKind, ShelfSummary } from '@shared/shelf.types'
import { useLibraryStore } from '@/stores/library.store'
import { useNASStore } from '@/stores/nas.store'
import { useShelvesStore } from '@/stores/shelves.store'
import { useDeviceStore } from '@/stores/device.store'
import { PencilIcon, PlusIcon, QueueIcon, SendIcon, TrashIcon } from '@/components/shared/icons'
import { BOOK_DRAG_MIME, dragPayload } from '@/lib/book-drag'
import { reportShelfFailure } from '@/lib/shelf-feedback'
import { addToShelf } from '@/lib/shelf-membership'
import { groupShelves } from '@/lib/queue-order'
import {
  confirmQuestion,
  loadShelfSend,
  needsConfirm,
  startShelfSend,
  type ShelfSendPlan
} from '@/lib/shelf-send'
import { useDialogFocus } from '@/hooks/useDialogFocus'
import { DismissLayer, ModalBackdrop } from '@/components/shared/Backdrop'

/**
 * Which row's name is being typed. Local: it is about this column, not the app.
 * A create carries the kind of the control that opened it: the field opens in
 * that group and the write is made with that kind.
 */
type Editing = { mode: 'create'; kind: ShelfKind } | { mode: 'rename'; id: string } | null

/** The noun a kind goes by in this column's copy. */
const NOUN: Record<ShelfKind, string> = { manual: 'shelf', queue: 'queue' }

/** The drop-target key a create control rings under: one per group, so only the one under the pointer lights. */
const createKey = (kind: ShelfKind): string => (kind === 'queue' ? 'create-queue' : 'create')

/**
 * The shelf section of the sidebar (D9): a Reading Queues group above the
 * Shelves group, the same rows and handlers in each.
 *
 * There are two **+** controls, not one with a menu, because a menu item cannot
 * take a drop and a book dropped on the queue's **+** starts a queue. The queue
 * group's header shows with no queues for the same reason: its **+** is always
 * reachable.
 *
 * Three things about its shape are deliberate:
 *
 * - **Its writes are attempted, not synced.** Nothing here updates the list
 *   after a create, rename or delete: main broadcasts `shelves:changed` and
 *   `useLibrary` re-reads, so the sidebar cannot show a shelf the share refused
 *   to write. The cost is one round trip of latency after Enter; the benefit is
 *   one source of truth.
 * - **A refusal keeps the field open, with the text in it.** Main's sentence
 *   says what was wrong with the name (empty, too long, already taken); a field
 *   that closed on refusal would make the user type it again to find out.
 * - **The confirmation is local.** Exactly one surface opens it, so it does not
 *   belong in `ui.store` beside the dialogs that five surfaces share (R8).
 *
 * Its create/rename/delete call `window.Musaeum.shelves.*` directly rather than
 * through a `src/lib` module: they are single-surface actions with no shared
 * vocabulary to drift from, unlike the add/remove pair five surfaces perform.
 * Their failures still go through `reportShelfFailure`.
 *
 * The `name` field is local state and no effect in this file writes it, so a
 * `shelves:changed` arriving mid-rename cannot clobber what is being typed
 * (Review Focus 3).
 *
 * Slice 3 landed: the rows are drop targets, and the **+** and the empty-state
 * row create with the dragged books (the drop's ids ride `pending`, so a field
 * abandoned with Escape takes nothing with it — S4). Slice 4 landed: one *Send
 * to ‹device›* per connected Kindle sits above *Delete Shelf…*, and a send of
 * more than `CONFIRM_ABOVE` books asks first (`src/lib/shelf-send.ts`).
 */
export function ShelfList() {
  const dialogRef = useDialogFocus()
  const sendDialogRef = useDialogFocus()
  const devices = useDeviceStore((s) => s.devices)
  const shelves = useShelvesStore((s) => s.shelves)
  const activeShelfId = useLibraryStore((s) => s.activeShelfId)
  const setActiveShelf = useLibraryStore((s) => s.setActiveShelf)
  const online = useNASStore((s) => s.status?.state === 'connected')
  const label = useNASStore((s) => s.status?.copy.label ?? undefined)
  const deleteBlocked = useNASStore((s) => s.status?.copy.deleteBlocked ?? undefined)

  const [editing, setEditing] = useState<Editing>(null)
  const [name, setName] = useState('')
  const [menu, setMenu] = useState<{ shelf: ShelfSummary; x: number; y: number } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  // A menu that cannot hold focus cannot be reached from the keyboard (S6852)
  useEffect(() => {
    if (menu) menuRef.current?.focus({ preventScroll: true })
  }, [menu])
  const [confirming, setConfirming] = useState<ShelfSummary | null>(null)
  /** A send big enough to ask about first (AC29): held here until Send or Cancel. */
  const [sendConfirm, setSendConfirm] = useState<ShelfSendPlan | null>(null)
  useEffect(() => {
    if (!sendConfirm) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setSendConfirm(null)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [sendConfirm])
  /** The row (or a create control's key) the pointer is over mid-drag; set by dragover, cleared by drop/leave. */
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  /** The books a create control was dropped with: outlives the drag, dies with the field (S4). */
  const [pending, setPending] = useState<string[] | null>(null)

  useEffect(() => {
    if (!menu) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(null)
    const onScroll = () => setMenu(null)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onScroll)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onScroll)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [menu])

  const startCreate = (ids: string[] | null, kind: ShelfKind) => {
    setName('')
    setPending(ids)
    setEditing({ mode: 'create', kind })
    setMenu(null)
  }

  const startRename = (shelf: ShelfSummary) => {
    setName(shelf.name)
    // A rename abandons any create field that was open, and the books that field
    // was holding go with it (S4): they were only ever the field's.
    setPending(null)
    setEditing({ mode: 'rename', id: shelf.id })
    setMenu(null)
  }

  /**
   * Whether a drag in flight is one of ours. The test is on the *event's* types,
   * not on the slot alone (S1): after a drag the window never saw end — Escape,
   * or a release over another app, with the source unmounted mid-drag so no
   * `dragend` reaches the window — the slot can still hold the previous drag's
   * ids, and a Finder file drop must not be answered from them.
   */
  const isBookDrag = (e: React.DragEvent): boolean =>
    [...(e.dataTransfer?.types ?? [])].includes(BOOK_DRAG_MIME)

  /**
   * Whether a drag in flight may land on this row.
   *
   * Refused — no ring, and a refusal `dropEffect`, which is what turns the
   * cursor into a "no" — when nothing is being carried, when the share cannot
   * take a write (AC28), and for the shelf that is already open: the books in
   * the payload are that shelf's own rows, so "adding" them is a no-op and the
   * toast would read *Already on To Read* for the one gesture most likely to
   * repeat (S3).
   *
   * The MIME test is part of the gate, but a drag that fails it must be **left
   * alone, not refused** — the callers return early on `isBookDrag` before they
   * could ever set a refusal, because refusing a foreign drag would suppress it
   * too (see `onRowDragOver`): a Finder file drop over the shelf section belongs
   * to the window's import handler.
   */
  const canAcceptDrop = (e: React.DragEvent, shelfId: string): boolean => {
    const ids = dragPayload()
    return isBookDrag(e) && Boolean(ids?.length) && online && shelfId !== activeShelfId
  }

  const onRowDragOver = (e: React.DragEvent, shelf: ShelfSummary) => {
    // `dropEffect` has to be set on every dragover: Chromium resets it
    if (!e.dataTransfer) return
    // A drag that is not ours falls through untouched — no refusal, no ring.
    // A `dropEffect = 'none'` refusal here would suppress the `drop` event
    // itself (measured 2026-09-28), and a Finder file drop over the shelf
    // section must still reach the window's import handler (part-3b review, F1)
    if (!isBookDrag(e)) return
    if (!canAcceptDrop(e, shelf.id)) {
      e.dataTransfer.dropEffect = 'none'
      setDropTarget((t) => (t === shelf.id ? null : t))
      return
    }
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    setDropTarget(shelf.id)
  }

  const onRowDrop = async (e: React.DragEvent, shelfId: string) => {
    e.preventDefault()
    setDropTarget(null)
    if (!isBookDrag(e)) return
    // The whole gate again, not just the MIME test: a `drop` can arrive without
    // an accepted `dragover` on some paths, and the open shelf's refusal must
    // hold in the handler too (part-3b review, F3)
    if (!canAcceptDrop(e, shelfId)) return
    const ids = dragPayload()
    if (!ids?.length) return
    // The id, re-looked-up: `shelves:changed` can land between the ring
    // appearing and the drop, and a captured object would be the old shelf
    // (Review Focus 3)
    const shelf = useShelvesStore.getState().shelves.find((s) => s.id === shelfId)
    if (!shelf) return
    await addToShelf(shelf, [...ids])
  }

  /**
   * A drop on a create control (`+`, or the empty-state row) opens the name
   * field with the dragged books held in `pending`, not in the drag's slot: the
   * slot's lifetime is the drag and the field outlives it (S4). Same shape as
   * the rows: a foreign drag falls through untouched (F1), and an
   * ours-but-refused one — nothing carried, or the share down — takes
   * `dropEffect = 'none'`, which (as measured) means no `drop` is delivered.
   */
  const onCreateDragOver = (e: React.DragEvent, kind: ShelfKind) => {
    if (!e.dataTransfer) return
    if (!isBookDrag(e)) return
    const key = createKey(kind)
    if (!dragPayload()?.length || !online) {
      e.dataTransfer.dropEffect = 'none'
      setDropTarget((t) => (t === key ? null : t))
      return
    }
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    setDropTarget(key)
  }

  /** An abandoned field takes the pending books with it — nothing was created (S4). */
  const onCreateDrop = (e: React.DragEvent, kind: ShelfKind) => {
    e.preventDefault()
    setDropTarget(null)
    if (!isBookDrag(e)) return
    const ids = dragPayload()
    if (!ids?.length || !online) return
    startCreate([...ids], kind)
  }

  /**
   * Enter commits, Escape and blur cancel, and an empty name is a cancel rather
   * than a refusal: an abandoned field is not an error to report.
   */
  const commit = async () => {
    if (!editing) return
    const trimmed = name.trim()
    if (!trimmed) {
      setEditing(null)
      setPending(null)
      return
    }
    try {
      if (editing.mode === 'create')
        await window.Musaeum.shelves.create(trimmed, pending ?? undefined, editing.kind)
      else await window.Musaeum.shelves.rename(editing.id, trimmed)
      setEditing(null)
      setPending(null)
      // A create selects nothing: the new row appears and the view stays where
      // the user put it (the sheet's `+` does not jump either)
    } catch (err) {
      reportShelfFailure(err)
    }
  }

  const remove = async (shelf: ShelfSummary) => {
    setConfirming(null)
    try {
      await window.Musaeum.shelves.delete(shelf.id)
    } catch (err) {
      reportShelfFailure(err)
    }
  }

  /** Read the shelf, then send it or ask first. The menu closes at once. */
  const send = async (shelf: ShelfSummary, device: { id: string; name: string }) => {
    setMenu(null)
    const plan = await loadShelfSend(shelf, device)
    if (!plan) return
    if (needsConfirm(plan)) setSendConfirm(plan)
    else startShelfSend(plan)
  }

  const { queues, manual } = groupShelves(shelves)

  /** The inline name field for a create, in the group of the kind being created. */
  const renderCreateField = (kind: ShelfKind) =>
    editing?.mode === 'create' &&
    editing.kind === kind && (
      <NameField
        kind={kind}
        value={name}
        onChange={setName}
        onCommit={commit}
        onCancel={() => {
          setEditing(null)
          setPending(null)
        }}
      />
    )

  /** One row, either kind: drag-over, drop, rename, context menu and double-click are shared. */
  const renderRow = (shelf: ShelfSummary) => {
    const active = shelf.id === activeShelfId
    return (
      <div key={shelf.id}>
        {editing?.mode === 'rename' && editing.id === shelf.id ? (
          <NameField
            kind={shelf.kind}
            value={name}
            onChange={setName}
            onCommit={commit}
            onCancel={() => {
              setEditing(null)
              setPending(null)
            }}
          />
        ) : (
          <button
            onClick={() => setActiveShelf(shelf.id, shelf.kind)}
            onDragOver={(e) => onRowDragOver(e, shelf)}
            onDragLeave={() => setDropTarget((t) => (t === shelf.id ? null : t))}
            onDrop={(e) => void onRowDrop(e, shelf.id)}
            onContextMenu={(e) => {
              e.preventDefault()
              setMenu({ shelf, x: e.clientX, y: e.clientY })
            }}
            onDoubleClick={() => startRename(shelf)}
            className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] ring-inset ${
              dropTarget === shelf.id ? 'ring-1 ring-gold-400' : ''
            } ${
              active
                ? 'bg-ink-800 font-medium text-parchment'
                : 'text-parchment-dim hover:bg-ink-800 hover:text-parchment'
            }`}
          >
            {shelf.kind === 'queue' && (
              <QueueIcon className="h-3.5 w-3.5 shrink-0 text-parchment-faint" />
            )}
            <span className="truncate">{shelf.name}</span>
            <span className="ml-auto text-[11px] tabular-nums text-parchment-faint">
              {shelf.count}
            </span>
          </button>
        )}
      </div>
    )
  }

  const noun = confirming ? NOUN[confirming.kind] : ''

  return (
    <div className="mb-4 px-2">
      <div className="mb-2">
        <div className="flex items-center gap-1 px-2 pb-1">
          <span className="font-display text-[11px] uppercase tracking-wider text-parchment-faint">
            Reading Queues
          </span>
          <button
            onClick={() => startCreate(null, 'queue')}
            onDragOver={(e) => onCreateDragOver(e, 'queue')}
            onDragLeave={() => setDropTarget((t) => (t === 'create-queue' ? null : t))}
            onDrop={(e) => onCreateDrop(e, 'queue')}
            disabled={!online}
            title={online ? 'New reading queue' : label}
            aria-label="New reading queue"
            className={`ml-auto rounded p-0.5 text-parchment-faint transition-colors hover:text-gold-400 disabled:pointer-events-none disabled:opacity-40 ${
              dropTarget === 'create-queue' ? 'ring-1 ring-gold-400 ring-inset' : ''
            }`}
          >
            <PlusIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        {renderCreateField('queue')}
        {queues.map(renderRow)}
      </div>

      <div className="flex items-center gap-1 px-2 pb-1">
        <span className="font-display text-[11px] uppercase tracking-wider text-parchment-faint">
          Shelves
        </span>
        <button
          onClick={() => startCreate(null, 'manual')}
          onDragOver={(e) => onCreateDragOver(e, 'manual')}
          onDragLeave={() => setDropTarget((t) => (t === 'create' ? null : t))}
          onDrop={(e) => onCreateDrop(e, 'manual')}
          disabled={!online}
          title={online ? 'New shelf' : label}
          aria-label="New shelf"
          className={`ml-auto rounded p-0.5 text-parchment-faint transition-colors hover:text-gold-400 disabled:pointer-events-none disabled:opacity-40 ${
            dropTarget === 'create' ? 'ring-1 ring-gold-400 ring-inset' : ''
          }`}
        >
          <PlusIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* The empty state is a *control*, not an instruction. The spec's line here
          was "Drag books here to start a shelf" — and it is a drop target now
          (slice 3), so dropping books on it starts the shelf with them; the
          sentence stays out because the control teaches the rest. It is the
          Shelves group's alone: queues have their header's **+**, always shown. */}
      {manual.length === 0 && !editing && (
        <button
          onClick={() => startCreate(null, 'manual')}
          onDragOver={(e) => onCreateDragOver(e, 'manual')}
          onDragLeave={() => setDropTarget((t) => (t === 'create' ? null : t))}
          onDrop={(e) => onCreateDrop(e, 'manual')}
          disabled={!online}
          title={online ? 'New shelf' : label}
          className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-parchment-faint transition-colors hover:bg-ink-800 hover:text-parchment disabled:pointer-events-none disabled:opacity-40 ${
            dropTarget === 'create' ? 'ring-1 ring-gold-400 ring-inset' : ''
          }`}
        >
          <PlusIcon className="h-3.5 w-3.5" />
          New shelf
        </button>
      )}

      {renderCreateField('manual')}
      {manual.map(renderRow)}

      {menu && (
        <div className="fixed inset-0 z-50">
          <DismissLayer
            label="Close the menu"
            dismissOnContextMenu
            onDismiss={() => setMenu(null)}
            className="absolute inset-0"
          />
          <div
            ref={menuRef}
            role="menu"
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
            style={{ left: menu.x, top: menu.y }}
            className="absolute w-44 animate-fade-in overflow-hidden outline-hidden rounded-lg border border-ink-700 bg-ink-850 py-1 shadow-cover-lift"
          >
            <button
              role="menuitem"
              disabled={!online}
              title={online ? undefined : label}
              onClick={() => startRename(menu.shelf)}
              className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[13px] text-parchment-dim hover:bg-ink-800 hover:text-parchment disabled:pointer-events-none disabled:opacity-40"
            >
              <PencilIcon className="h-3.5 w-3.5" />
              Rename
            </button>
            {devices.map((device) => (
              <button
                key={device.id}
                role="menuitem"
                disabled={!online}
                title={online ? undefined : label}
                onClick={() => void send(menu.shelf, device)}
                className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[13px] text-parchment-dim hover:bg-ink-800 hover:text-parchment disabled:pointer-events-none disabled:opacity-40"
              >
                <SendIcon className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">Send to {device.name}</span>
              </button>
            ))}
            <button
              role="menuitem"
              disabled={!online}
              title={deleteBlocked}
              onClick={() => {
                setConfirming(menu.shelf)
                setMenu(null)
              }}
              className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[13px] text-parchment-dim hover:bg-danger-500/15 hover:text-danger-400 disabled:pointer-events-none disabled:opacity-40"
            >
              <TrashIcon className="h-3.5 w-3.5" />
              {menu.shelf.kind === 'queue' ? 'Delete Queue…' : 'Delete Shelf…'}
            </button>
          </div>
        </div>
      )}

      {sendConfirm && (
        <ModalBackdrop label="Close this dialog" onDismiss={() => setSendConfirm(null)}>
          <div
            ref={sendDialogRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label={confirmQuestion(sendConfirm)}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-xl border border-ink-700 bg-ink-900 p-5 shadow-cover-lift"
          >
            <h2 className="font-display text-lg leading-snug text-parchment">
              {confirmQuestion(sendConfirm)}
            </h2>
            <p className="mt-2 text-[12px] leading-relaxed text-parchment-dim">
              They copy one at a time, and the queue cannot be cancelled as a whole once it starts.
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                data-autofocus
                onClick={() => setSendConfirm(null)}
                className="rounded-md border border-ink-600 px-3 py-1.5 text-[13px] text-parchment-dim hover:bg-ink-800 hover:text-parchment"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  startShelfSend(sendConfirm)
                  setSendConfirm(null)
                }}
                className="flex items-center gap-2 rounded-md bg-gold-500/20 px-3 py-1.5 text-[13px] text-gold-300 hover:bg-gold-500/30"
              >
                <SendIcon className="h-4 w-4" />
                Send {sendConfirm.sendable.length}
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}

      {confirming && (
        <ModalBackdrop label="Close this dialog" onDismiss={() => setConfirming(null)}>
          <div
            ref={dialogRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label={`Delete the ${noun} ${confirming.name}`}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-xl border border-ink-700 bg-ink-900 p-5 shadow-cover-lift"
          >
            <h2 className="font-display text-lg leading-snug text-parchment">
              Delete the {noun} “{confirming.name}”?
            </h2>
            <p className="mt-2 text-[12px] leading-relaxed text-parchment-dim">
              Its {confirming.count} books stay in your library.
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                data-autofocus
                onClick={() => setConfirming(null)}
                className="rounded-md border border-ink-600 px-3 py-1.5 text-[13px] text-parchment-dim hover:bg-ink-800 hover:text-parchment"
              >
                Cancel
              </button>
              <button
                onClick={() => void remove(confirming)}
                className="flex items-center gap-2 rounded-md bg-danger-500 px-3 py-1.5 text-[13px] font-semibold text-on-danger hover:bg-danger-500/90"
              >
                <TrashIcon className="h-4 w-4" />
                Delete {noun}
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}
    </div>
  )
}

/**
 * The inline name field: Enter commits, Escape cancels, blur cancels, and the
 * field is what holds focus from the moment it opens, so `+` then a name then
 * Enter is one uninterrupted gesture.
 */
function NameField({
  kind,
  value,
  onChange,
  onCommit,
  onCancel
}: {
  kind: ShelfKind
  value: string
  onChange(next: string): void
  onCommit(): void
  onCancel(): void
}) {
  // Focus when the field mounts, which is all `autoFocus` did (Sonar S9379
  // reads the attribute as focus taken from the user; here the user asked for
  // the field). A stable callback ref runs once, at attach.
  const focusOnMount = useCallback((el: HTMLInputElement | null) => el?.focus(), [])
  return (
    <input
      ref={focusOnMount}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') void onCommit()
        if (e.key === 'Escape') onCancel()
      }}
      onBlur={onCancel}
      maxLength={80}
      placeholder={kind === 'queue' ? 'Queue name' : 'Shelf name'}
      aria-label={kind === 'queue' ? 'Queue name' : 'Shelf name'}
      className="mb-0.5 w-full rounded-md border border-gold-500/60 bg-ink-850 px-2 py-1 text-[13px] text-parchment placeholder:text-parchment-faint focus:border-gold-500"
    />
  )
}
