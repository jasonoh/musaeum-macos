// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThemeImportResult, ThemeView } from '@shared/theme.types'
import { useThemeStore } from '@/stores/theme.store'
import { themeOption, themeView } from '../../../test/helpers/theme'
import { AppearanceSection } from './AppearanceSection'

/**
 * The picker rendered, through the real theme store, against a stubbed
 * `window.Musaeum`. Until this file the section was decided by source walks —
 * the extension filter's spelling, "no `settings.save` in the path" — so a
 * refactor that kept those strings and broke the wiring passed. These cases
 * click and drop instead.
 */

const OPTIONS = [
  themeOption('builtin:musaeum', { name: 'Musaeum', provider: 'native', active: true }),
  themeOption('base16:gruvbox', { name: 'Gruvbox Dark' })
]
const VIEW = themeView('builtin:musaeum', OPTIONS)

/** The view main answers with once `id` has been applied. */
function applied(id: string): ThemeView {
  return themeView(
    id,
    OPTIONS.map((o) => ({ ...o, active: o.id === id }))
  )
}

const theme = {
  set: vi.fn(async (id: string) => applied(id)),
  importPaths: vi.fn(async (): Promise<ThemeImportResult> => ({
    view: VIEW,
    imported: [],
    updated: [],
    rejected: []
  })),
  importFromDialog: vi.fn(),
  scanFolder: vi.fn(),
  openFolder: vi.fn()
}
const settings = { save: vi.fn() }
const files = { getPathForFile: vi.fn((file: File) => `/dropped/${file.name}`) }

/** Open the list, which is closed on every mount. */
function openList(): void {
  fireEvent.click(screen.getByRole('button', { name: /Select theme/ }))
}

/** A row's apply button, found by the theme's name. */
function row(name: string): HTMLElement {
  return screen.getByText(name).closest('button')!
}

/** Drop `names` on the section, as Finder would hand them over. */
function drop(container: HTMLElement, names: string[]): void {
  const dropped = names.map((name) => new File(['x'], name))
  fireEvent.drop(container.querySelector('section')!, {
    dataTransfer: { files: dropped, types: ['Files'] }
  })
}

beforeEach(() => {
  for (const fn of [...Object.values(theme), settings.save, files.getPathForFile]) fn.mockClear()
  useThemeStore.setState({
    view: VIEW,
    themeError: null,
    lastImport: null,
    importError: null,
    busy: false
  })
  vi.stubGlobal('Musaeum', { theme, settings, files })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('AppearanceSection', () => {
  it('shows the applied theme and opens its list on the summary', () => {
    render(<AppearanceSection />)
    expect(screen.queryByText('Gruvbox Dark')).toBeNull()

    openList()

    expect(row('Gruvbox Dark').getAttribute('aria-pressed')).toBe('false')
    expect(row('Musaeum').getAttribute('aria-pressed')).toBe('true')
  })

  it('applies a theme on click, through theme.set alone — nothing waits for Save', async () => {
    render(<AppearanceSection />)
    openList()

    await act(async () => {
      fireEvent.click(row('Gruvbox Dark'))
    })

    expect(theme.set).toHaveBeenCalledExactlyOnceWith('base16:gruvbox')
    expect(settings.save).not.toHaveBeenCalled()
    // The store took main's answer, and the row says so
    expect(useThemeStore.getState().view?.active.id).toBe('base16:gruvbox')
    expect(row('Gruvbox Dark').getAttribute('aria-pressed')).toBe('true')
  })

  it('shows a refused theme its reason on its own row', async () => {
    theme.set.mockRejectedValueOnce(new Error('The theme file could not be read.'))
    render(<AppearanceSection />)
    openList()

    await act(async () => {
      fireEvent.click(row('Gruvbox Dark'))
    })

    expect(screen.getByText(/The theme file could not be read/)).toBeTruthy()
    expect(useThemeStore.getState().view?.active.id).toBe('builtin:musaeum')
  })

  it('imports the theme files dropped on it, and only those', async () => {
    const { container } = render(<AppearanceSection />)

    await act(async () => {
      drop(container, ['Dracula.yaml', 'Nord.itermcolors', 'A Book.epub'])
    })

    expect(theme.importPaths).toHaveBeenCalledExactlyOnceWith([
      '/dropped/Dracula.yaml',
      '/dropped/Nord.itermcolors'
    ])
  })

  it('walks a dropped folder and imports the theme inside it', async () => {
    const { container } = render(<AppearanceSection />)
    // Finder's shape: one extension-less item whose entry is a directory
    const themeCss = {
      isFile: true,
      isDirectory: false,
      name: 'theme.css',
      fullPath: '/Minimal/theme.css',
      file: (ok: (f: File) => void) => ok(new File(['x'], 'theme.css'))
    }
    const folder = {
      isFile: false,
      isDirectory: true,
      name: 'Minimal',
      fullPath: '/Minimal',
      createReader: () => {
        let read = false
        return {
          readEntries: (ok: (entries: unknown[]) => void) => {
            const first = !read
            read = true
            ok(first ? [themeCss] : [])
          }
        }
      }
    }
    const item = {
      kind: 'file',
      webkitGetAsEntry: () => folder,
      getAsFile: () => new File([], 'Minimal')
    }

    act(() => {
      fireEvent.drop(container.querySelector('section')!, {
        dataTransfer: { files: [new File([], 'Minimal')], items: [item], types: ['Files'] }
      })
    })

    await vi.waitFor(() =>
      expect(theme.importPaths).toHaveBeenCalledExactlyOnceWith(['/dropped/theme.css'])
    )
  })

  it('leaves a dropped book alone: no import is started for it', async () => {
    const { container } = render(<AppearanceSection />)

    await act(async () => {
      drop(container, ['A Book.epub', 'Another.pdf'])
    })

    expect(theme.importPaths).not.toHaveBeenCalled()
  })

  describe('the import report (spec A39)', () => {
    const entry = (id: string): ThemeImportResult['imported'][number] => ({
      id,
      name: id,
      provider: 'base16',
      variant: 'dark'
    })

    it('says a rescan of themes it already has found them, not that it imported them', () => {
      useThemeStore.setState({
        lastImport: { view: VIEW, imported: [], updated: ['a', 'b', 'c'].map(entry), rejected: [] }
      })
      render(<AppearanceSection />)
      expect(screen.getByText('3 already in the list')).toBeTruthy()
      expect(screen.queryByText(/imported/)).toBeNull()
    })

    it('lists new, already-held and rejected files in one line', () => {
      useThemeStore.setState({
        lastImport: {
          view: VIEW,
          imported: [entry('new')],
          updated: ['a', 'b', 'c'].map(entry),
          rejected: [{ path: '/t/broken.yaml', reason: 'no base05' }]
        }
      })
      render(<AppearanceSection />)
      expect(screen.getByText('1 imported, 3 already in the list, 1 rejected')).toBeTruthy()
    })
  })
})
