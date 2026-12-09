import { dialog } from 'electron'
import type { MigrationOptions } from '@shared/metadata.types'
import * as migration from '../services/migration'
import { handle } from './handle'

export function registerMigrationHandlers(): void {
  handle('migration:scanCalibreLibrary', (path: string) => migration.scanCalibreLibrary(path))
  handle('migration:startMigration', (options: MigrationOptions) =>
    migration.startMigration(options)
  )
  handle('migration:startPdfTopUp', (calibrePath: string) => migration.startPdfTopUp(calibrePath))
  handle('migration:getMigrationProgress', (jobId: string) => migration.getMigrationProgress(jobId))
  handle('migration:confirmCutover', () => migration.confirmCutover())

  handle('migration:chooseCalibrePath', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Locate Calibre Library',
      message: 'Select your existing Calibre library folder (contains metadata.db)',
      properties: ['openDirectory']
    })
    return result.canceled || !result.filePaths.length ? null : result.filePaths[0]
  })

  // The migration's target is a folder and nothing more: choosing it must not
  // switch the library (`nas:chooseLibraryRoot` does), because the switch is the
  // cutover the user confirms at the end
  // and the folder it answers is remembered here, in main, for `startMigration`:
  // the renderer shows it but never supplies it
  handle('migration:chooseTargetFolder', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Choose New Library Folder',
      message: 'Select an empty folder for the migrated library',
      properties: ['openDirectory', 'createDirectory']
    })
    const [path] = result.filePaths
    if (result.canceled || !path) return null
    migration.setMigrationTarget(path)
    return path
  })
}
