// @vitest-environment jsdom
import { readFileSync } from 'fs'
import { join } from 'path'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThemeView } from '@shared/theme.types'
import { tokensToCssVars } from '@/lib/theme/css'
import { useThemeStore } from '@/stores/theme.store'
import { useUIStore } from '@/stores/ui.store'
import { TOKENS, themeView } from '../test/helpers/theme'
import App from './App'

/**
 * `App` mounted, to decide the one thing `useTheme.test.tsx` cannot: that the
 * root component calls the hook at all. Without the call, a theme picked after
 * launch never reaches the window — and before this file nothing in the suite
 * noticed its removal (typecheck catches only a call deleted without its import).
 *
 * The same holds for the other root mounts the suite relies on: `useLibrary` and
 * `useBookDrag` (whose own cases test the hook, not that anything calls it), the
 * one `ShelfRemoveDialog`, and the wizard the toolbar's "Migrate from Calibre…"
 * opens. Those four stubs are spies so the second `describe` can count them;
 * before it, source walks read `App.tsx` as text for the same claims.
 *
 * Every other child and hook of `App` is replaced by a factory that never loads
 * the real module, so nothing here depends on what they read from `window.Musaeum`
 * at import or mount. `useTheme` and the theme store stay real. The last case
 * holds this list against `App.tsx`'s own imports, so a new child cannot slip in
 * unstubbed and make the file depend on it.
 */

const STUBBED = [
  ['@/components/layout/Sidebar', 'Sidebar'],
  ['@/components/layout/Toolbar', 'Toolbar'],
  ['@/components/layout/StatusBar', 'StatusBar'],
  ['@/components/library/GridView', 'GridView'],
  ['@/components/library/ListView', 'ListView'],
  ['@/components/library/BookContextMenu', 'BookContextMenu'],
  ['@/components/library/BookDetail', 'BookDetail'],
  ['@/components/library/BookEditor', 'BookEditor'],
  ['@/components/library/CoverPicker', 'CoverPicker'],
  ['@/components/library/DeleteBookDialog', 'DeleteBookDialog'],
  ['@/components/library/BulkEditDialog', 'BulkEditDialog'],
  ['@/components/library/DeleteSelectionDialog', 'DeleteSelectionDialog'],
  ['@/components/library/ImportOverlay', 'ImportOverlay'],
  ['@/components/library/RemoveFromDeviceDialog', 'RemoveFromDeviceDialog'],
  ['@/components/library/RemoveBooksFromDeviceDialog', 'RemoveBooksFromDeviceDialog'],
  ['@/components/library/ShelfPicker', 'ShelfPicker'],
  ['@/components/library/ShelfRemoveDialog', 'ShelfRemoveDialog'],
  ['@/components/library/SelectionPanel', 'SelectionPanel'],
  ['@/components/metadata/ConflictQueue', 'ConflictQueue'],
  ['@/components/migration/MigrationWizard', 'MigrationWizard'],
  ['@/components/reader/ReaderView', 'ReaderView'],
  ['@/components/settings/SettingsModal', 'SettingsModal'],
  ['@/components/shared/NASStatusBanner', 'NASStatusBanner'],
  ['@/components/shared/Toasts', 'Toasts'],
  ['@/hooks/useAi', 'useAi'],
  ['@/hooks/useBookDrag', 'useBookDrag'],
  ['@/hooks/useDevice', 'useDevice'],
  ['@/hooks/useDragDrop', 'useDragDrop'],
  ['@/hooks/useLibrary', 'useLibrary'],
  ['@/hooks/useMenuCommands', 'useMenuCommands'],
  ['@/hooks/useNASStatus', 'useNASStatus'],
  ['@/hooks/usePythonEnv', 'usePythonEnv']
] as const

// `vi.mock` is hoisted above the imports and takes only literal paths, so the
// list above cannot drive it; it is the record the drift case checks.
const { none, spies } = vi.hoisted(() => {
  const none = (): null => null
  return {
    none,
    spies: {
      useLibrary: vi.fn(none),
      useBookDrag: vi.fn(none),
      ShelfRemoveDialog: vi.fn(none),
      MigrationWizard: vi.fn(none)
    }
  }
})
vi.mock('@/components/layout/Sidebar', () => ({ Sidebar: none }))
vi.mock('@/components/layout/Toolbar', () => ({ Toolbar: none }))
vi.mock('@/components/layout/StatusBar', () => ({ StatusBar: none }))
vi.mock('@/components/library/GridView', () => ({ GridView: none }))
vi.mock('@/components/library/ListView', () => ({ ListView: none }))
vi.mock('@/components/library/BookContextMenu', () => ({ BookContextMenu: none }))
vi.mock('@/components/library/BookDetail', () => ({ BookDetail: none }))
vi.mock('@/components/library/BookEditor', () => ({ BookEditor: none }))
vi.mock('@/components/library/CoverPicker', () => ({ CoverPicker: none }))
vi.mock('@/components/library/DeleteBookDialog', () => ({ DeleteBookDialog: none }))
vi.mock('@/components/library/BulkEditDialog', () => ({ BulkEditDialog: none }))
vi.mock('@/components/library/DeleteSelectionDialog', () => ({ DeleteSelectionDialog: none }))
vi.mock('@/components/library/ImportOverlay', () => ({ ImportOverlay: none }))
vi.mock('@/components/library/RemoveFromDeviceDialog', () => ({ RemoveFromDeviceDialog: none }))
vi.mock('@/components/library/RemoveBooksFromDeviceDialog', () => ({
  RemoveBooksFromDeviceDialog: none
}))
vi.mock('@/components/library/ShelfPicker', () => ({ ShelfPicker: none }))
vi.mock('@/components/library/ShelfRemoveDialog', () => ({
  ShelfRemoveDialog: spies.ShelfRemoveDialog
}))
vi.mock('@/components/library/SelectionPanel', () => ({ SelectionPanel: none }))
vi.mock('@/components/metadata/ConflictQueue', () => ({ ConflictQueue: none }))
vi.mock('@/components/migration/MigrationWizard', () => ({
  MigrationWizard: spies.MigrationWizard
}))
vi.mock('@/components/reader/ReaderView', () => ({ ReaderView: none }))
vi.mock('@/components/settings/SettingsModal', () => ({ SettingsModal: none }))
vi.mock('@/components/shared/NASStatusBanner', () => ({ NASStatusBanner: none }))
vi.mock('@/components/shared/Toasts', () => ({ Toasts: none }))
vi.mock('@/hooks/useAi', () => ({ useAi: none }))
vi.mock('@/hooks/useBookDrag', () => ({ useBookDrag: spies.useBookDrag }))
vi.mock('@/hooks/useDevice', () => ({ useDevice: none }))
vi.mock('@/hooks/useDragDrop', () => ({ useDragDrop: none }))
vi.mock('@/hooks/useLibrary', () => ({ useLibrary: spies.useLibrary }))
vi.mock('@/hooks/useMenuCommands', () => ({ useMenuCommands: none }))
vi.mock('@/hooks/useNASStatus', () => ({ useNASStatus: none }))
vi.mock('@/hooks/usePythonEnv', () => ({ usePythonEnv: none }))

/** The listener `App` registered through `useTheme`, so a case can play main's broadcast. */
let broadcast: ((view: ThemeView) => void) | null
const unsubscribe = vi.fn()
const themeChanged = vi.fn((cb: (view: ThemeView) => void) => {
  broadcast = cb
  return unsubscribe
})

beforeEach(() => {
  broadcast = null
  unsubscribe.mockClear()
  themeChanged.mockClear()
  for (const spy of Object.values(spies)) spy.mockClear()
  useUIStore.setState({ modal: null })
  document.documentElement.removeAttribute('style')
  useThemeStore.setState({ view: null })
  vi.stubGlobal('Musaeum', { on: { themeChanged } })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('App mounts useTheme', () => {
  it('subscribes to main’s theme broadcast once, and lets go on unmount', () => {
    const { unmount } = render(<App />)
    expect(themeChanged).toHaveBeenCalledTimes(1)

    unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('writes a theme main broadcasts after launch onto the document', () => {
    render(<App />)
    act(() => broadcast!(themeView('base16:after-launch')))

    const style = document.documentElement.style
    const vars = tokensToCssVars(TOKENS)
    expect(
      Object.fromEntries(Object.keys(vars).map((name) => [name, style.getPropertyValue(name)]))
    ).toEqual(vars)
  })

  it('stubs every component and hook App imports except useTheme', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'App.tsx'), 'utf8')
    const imported = [
      ...source.matchAll(/^import \{ (\w+) \} from '(@\/(?:components|hooks)\/[^']+)'$/gm)
    ].map(([, name, path]) => [path, name])

    expect(imported).toContainEqual(['@/hooks/useTheme', 'useTheme'])
    expect(imported.filter(([path]) => path !== '@/hooks/useTheme')).toEqual(
      STUBBED.map(([path, name]) => [path, name])
    )
  })
})

describe('App mounts the root hooks and dialogs the rest of the suite assumes', () => {
  // One render of App is one call of each: a second call site would be a second
  // subscription (useLibrary's `shelves:changed` reload applied twice) or a
  // second window listener; none would be a hook whose own cases still pass
  it('calls useLibrary and useBookDrag once per render', () => {
    render(<App />)
    expect(spies.useLibrary).toHaveBeenCalledTimes(1)
    expect(spies.useBookDrag).toHaveBeenCalledTimes(1)
  })

  // Mounted with no key and no guard: it reads its target from the store and
  // returns null without one, so a second mount would be two dialogs for one ask
  it('renders one ShelfRemoveDialog, unconditionally', () => {
    render(<App />)
    expect(spies.ShelfRemoveDialog).toHaveBeenCalledTimes(1)
  })

  // The toolbar's second Add Books item opens `modal: 'migration'`
  // (`add-books.test.ts`); it is only real if that is how the wizard is mounted
  it('renders the migration wizard for the migration modal, and only then', () => {
    render(<App />)
    expect(spies.MigrationWizard).not.toHaveBeenCalled()

    act(() => useUIStore.getState().openModal('settings'))
    expect(spies.MigrationWizard).not.toHaveBeenCalled()

    act(() => useUIStore.getState().openModal('migration'))
    expect(spies.MigrationWizard).toHaveBeenCalled()
  })
})
