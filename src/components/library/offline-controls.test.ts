import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'

/**
 * Two source walks over what the library's controls do when the library cannot
 * take a write. The renderer has no DOM harness (Node environment, no React
 * testing library), so a wiring claim is decided by reading the files; what the
 * controls then do is the running app's, read over CDP (2026-12-06).
 */
const read = (...parts: string[]): string =>
  readFileSync(join(process.cwd(), 'src', 'components', ...parts), 'utf8')

/** The opening tag that contains `marker`, and a little past it. */
function tagAround(source: string, marker: string, tag: string): string {
  const at = source.indexOf(marker)
  expect(at, `"${marker}" is in the file`).toBeGreaterThan(-1)
  const open = source.lastIndexOf(`<${tag}`, at)
  expect(open, `a <${tag} opens before "${marker}"`).toBeGreaterThan(-1)
  return source.slice(open, at + 220)
}

describe('Book Detail: rating and read status are writes (multi-machine backlog)', () => {
  const detail = read('library', 'BookDetail.tsx')

  /**
   * `updateBook` asserts the library is online, so an offline click on either
   * control rejected into nothing: no change, no message, an unhandled rejection.
   * Both now sit behind `online` like their neighbours, and go through `run`,
   * which reports a failure that still gets through (a share lost mid-click).
   */
  it.each([
    ['the rating stars', 'rating: book.rating === n', 'button'],
    ['the read-status select', 'readStatus: e.target.value', 'select']
  ])('%s are disabled offline and report a failure', (_name, marker, tag) => {
    const control = tagAround(detail, marker, tag)
    expect(control).toContain('disabled={!online')
    expect(control).toMatch(/run\(/)
  })
})

describe('context menus can take focus (Sonar S6852)', () => {
  /**
   * A `role="menu"` that cannot be focused cannot be reached from the keyboard
   * at all. Each is `tabIndex={-1}` and takes focus when it opens; Escape already
   * closes it from the window.
   */
  it.each([
    ['library', 'BookContextMenu.tsx'],
    ['layout', 'ShelfList.tsx']
  ])('every role="menu" in %s/%s is focusable and focused on open', (dir, file) => {
    const source = read(dir, file)
    const menus = [...source.matchAll(/role="menu"/g)]
    expect(menus.length).toBeGreaterThan(0)
    for (const m of menus) {
      const open = source.lastIndexOf('<div', m.index)
      const tag = source.slice(open, source.indexOf('>', m.index))
      expect(tag, `${file}: a menu element`).toContain('tabIndex={-1}')
    }
    expect(source).toMatch(/\.focus\(/)
  })
})
