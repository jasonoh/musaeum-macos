// @vitest-environment jsdom
import { readFileSync, readdirSync } from 'fs'
import { join, relative } from 'path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DismissLayer, ModalBackdrop } from './Backdrop'

/**
 * Click-anywhere-else-to-dismiss as a native button beside the panel (Sonar
 * S6848, 18 wrappers replaced 2026-12-11). What jsdom cannot show, the
 * stacking (the panel painted over the dismiss layer, so a click on it is
 * the panel's), was checked in the running app.
 */

afterEach(cleanup)

function layer(dismissOnContextMenu = false) {
  const onDismiss = vi.fn()
  render(
    <DismissLayer
      label="Close the menu"
      onDismiss={onDismiss}
      dismissOnContextMenu={dismissOnContextMenu}
      className="fixed inset-0"
    />
  )
  return { onDismiss, button: screen.getByRole('button', { name: 'Close the menu' }) }
}

describe('DismissLayer', () => {
  it('never takes the focus: a press on it is cancelled, so the panel keeps it', () => {
    const { button } = layer()
    // fireEvent returns false when a handler called preventDefault
    expect(fireEvent.mouseDown(button)).toBe(false)
  })

  it('stays out of the tab order', () => {
    const { button } = layer()
    expect(button.tabIndex).toBe(-1)
  })

  it('dismisses on a right-click only when asked to (menus, not dialogs)', () => {
    const plain = layer(false)
    fireEvent.contextMenu(plain.button)
    expect(plain.onDismiss).not.toHaveBeenCalled()
    cleanup()
    const menu = layer(true)
    fireEvent.contextMenu(menu.button)
    expect(menu.onDismiss).toHaveBeenCalledTimes(1)
  })
})

describe('ModalBackdrop', () => {
  it('dismisses from its labelled backdrop button, never from a click inside the panel', () => {
    const onDismiss = vi.fn()
    render(
      <ModalBackdrop label="Close the editor" onDismiss={onDismiss}>
        <div role="dialog" aria-label="Editor">
          <button type="button">Save</button>
        </div>
      </ModalBackdrop>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(screen.getByRole('dialog'))
    expect(onDismiss).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Close the editor' }))
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })
})

/** Every `.tsx` under `src/`, tests and this component's own file left out */
function components(dir = join(process.cwd(), 'src')): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return components(path)
    if (!entry.name.endsWith('.tsx') || entry.name.endsWith('.test.tsx')) return []
    if (entry.name === 'Backdrop.tsx') return []
    return [path]
  })
}

describe('no wrapper comes back', () => {
  it('no full-window div takes a click: a dismiss is DismissLayer or ModalBackdrop', () => {
    // An opening <div …> tag across lines; a `>` straight after `=` is an
    // arrow function's, not the tag's end
    const DIV = /<div\b(?:[^>]|(?<==)>)*?(?<!=)>/g
    const offenders = components().flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(DIV)]
        .map((m) => m[0])
        .filter((tag) => tag.includes('fixed inset-0') && /\bonClick=/.test(tag))
        .map(() => relative(process.cwd(), file))
    )
    expect(offenders).toEqual([])
  })
})
