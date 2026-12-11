import type { ReactNode } from 'react'

/**
 * Click-anywhere-else-to-dismiss, as a native button behind whatever it
 * dismisses rather than an `onClick` on a wrapping `div`.
 *
 * Every modal, menu and popover used to wrap its panel in a `div` that
 * closed it on click, with the panel stopping the click's propagation. Sonar
 * reads that wrapper as a non-native interactive element (S6848, 18 open on
 * 2026-12-11) and every new dialog copied it. A button is the native element
 * for "do something on click", so the finding has nothing to point at.
 *
 * It sits beside the panel, never around it: a button cannot hold the
 * panel's own controls. Being a sibling also means a press that starts in
 * the panel and is released over the backdrop (a text selection dragged out
 * of a field) no longer reads as a click on the backdrop: the browser sends
 * that click to the nearest element holding both ends, which is now the
 * wrapper with no handler, not the backdrop.
 *
 * Out of the tab order, and it never takes focus: a mouse press on it is
 * cancelled, so the focus stays in the panel, where keyboard handling
 * expects it. A screen reader can still find it by its label.
 */
export function DismissLayer({
  label,
  onDismiss,
  dismissOnContextMenu = false,
  className
}: {
  /** Says what it closes, e.g. "Close the editor" */
  label: string
  onDismiss: () => void
  /** Menus and popovers also close on a right-click elsewhere; dialogs do not */
  dismissOnContextMenu?: boolean
  /** Position and stacking, e.g. `fixed inset-0 z-40` */
  className: string
}) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={label}
      className={`${className} cursor-default`}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onDismiss}
      onContextMenu={dismissOnContextMenu ? onDismiss : undefined}
    />
  )
}

/**
 * The modal backdrop: a dimmed, blurred layer over the whole window with the
 * panel centered on it. A click on the dimmed part calls `onDismiss`; a
 * dialog that must not close right now (a job in flight) says so there.
 *
 * The dismiss layer is behind the panel by `-z-10` inside this layer's own
 * stacking context, so the panel needs no positioning of its own.
 */
export function ModalBackdrop({
  label,
  onDismiss,
  children
}: {
  label: string
  onDismiss: () => void
  children: ReactNode
}) {
  return (
    <div className="fixed inset-0 z-50 flex animate-fade-in items-center justify-center bg-scrim/80 p-8 backdrop-blur-xs">
      <DismissLayer label={label} onDismiss={onDismiss} className="absolute inset-0 -z-10" />
      {children}
    </div>
  )
}
