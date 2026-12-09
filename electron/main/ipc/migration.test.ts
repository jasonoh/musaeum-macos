import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { app, dialog, type OpenDialogReturnValue } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, setConfig } from '../services/db'
import { clearIpcHandlers, invokeIpc } from '../../../test/mocks/electron'
import { getMigrationTarget, setMigrationTarget } from '../services/migration'
import { registerMigrationHandlers } from './migration'

/**
 * The migration's target picker. Choosing where to copy a Calibre library is a
 * folder choice, not a library switch: the wizard used to call
 * `nas:chooseLibraryRoot`, which writes `library_root` and syncs, so the library
 * the user was looking at was replaced by an empty folder before anything ran.
 * The switch is `confirmCutover`'s, at the end.
 */
let root: string

/** Every `app_config` row, so "it wrote nothing" is decidable. */
const config = (): Record<string, string> =>
  Object.fromEntries(
    (
      getDb().prepare('SELECT key, value FROM app_config').all() as { key: string; value: string }[]
    ).map((r) => [r.key, r.value])
  )

beforeEach(() => {
  closeDb()
  const dir = app.getPath('userData')
  for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
    rmSync(join(dir, f), { force: true })
  }
  root = mkdtempSync(join(tmpdir(), 'musaeum-current-'))
  setConfig('library_root', root)
  setMigrationTarget(null)
  clearIpcHandlers()
  registerMigrationHandlers()
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

describe('migration:chooseTargetFolder', () => {
  it('answers the chosen folder and switches nothing', async () => {
    const shown = vi.spyOn(dialog, 'showOpenDialog').mockResolvedValue({
      canceled: false,
      filePaths: ['/Volumes/books/new-library']
    } as OpenDialogReturnValue)
    const before = config()

    const answer = await invokeIpc('migration:chooseTargetFolder')

    expect(answer).toEqual({ success: true, data: '/Volumes/books/new-library' })
    expect(config()).toEqual(before)
    // Remembered in main: the migration takes its target from here, not the renderer
    expect(getMigrationTarget()).toBe('/Volumes/books/new-library')
    expect(shown).toHaveBeenCalledOnce()
  })

  it('answers null when the picker is canceled', async () => {
    vi.spyOn(dialog, 'showOpenDialog').mockResolvedValue({
      canceled: true,
      filePaths: []
    } as OpenDialogReturnValue)

    setMigrationTarget('/Volumes/books/chosen-earlier')

    expect(await invokeIpc('migration:chooseTargetFolder')).toEqual({ success: true, data: null })
    // The wizard keeps showing the earlier choice, so main keeps it too
    expect(getMigrationTarget()).toBe('/Volumes/books/chosen-earlier')
  })
})
