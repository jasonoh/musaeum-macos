// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MigrationProgress } from '@shared/metadata.types'
import { MigrationWizard } from './MigrationWizard'

/**
 * The Calibre wizard rendered against a stubbed `window.Musaeum`, for triage
 * item 41: a failed PDF top-up must lead back to the first screen rather than
 * dead-end the dialog, and the two source buttons must wait for the folder
 * picker (a native dialog that is not modal to the window on macOS). What the
 * top-up and the migration *do* is `electron/main/services/migration.test.ts`'s.
 */

const TOPUP = 'Import PDFs from Calibre…'
const LOCATE = 'Locate Calibre Library…'

const progress = (extra: Partial<MigrationProgress>): MigrationProgress => ({
  jobId: 'job-1',
  phase: 'copying',
  total: 10,
  completed: 3,
  migrated: 0,
  needsReview: 0,
  noMetadata: 0,
  duplicates: 0,
  currentTitle: null,
  ...extra
})

/** What the next poll answers. */
let polled: MigrationProgress
/** Resolves the picker a case left open. */
let answerPicker: (path: string | null) => void

const migration = {
  chooseCalibrePath: vi.fn(
    () =>
      new Promise<string | null>((resolve) => {
        answerPicker = resolve
      })
  ),
  scanCalibreLibrary: vi.fn(async (path: string) => ({
    calibrePath: path,
    bookCount: 2,
    formatCounts: { epub: 2 },
    hasMetadataDb: true,
    estimatedSizeBytes: 1_000_000
  })),
  startMigration: vi.fn(async () => ({ jobId: 'job-1' })),
  startPdfTopUp: vi.fn(async () => ({ jobId: 'job-1' })),
  getMigrationProgress: vi.fn(async () => polled),
  confirmCutover: vi.fn(),
  chooseTargetFolder: vi.fn(async () => '/new-library')
}
/** The library switcher. The wizard must never reach it: a target is not a switch. */
const chooseLibraryRoot = vi.fn(async () => '/new-library')

function button(name: string): HTMLButtonElement {
  return screen.getByText(name).closest('button') as HTMLButtonElement
}

/** Click, and let the promise chain it starts settle. */
async function click(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(button(name))
  })
}

/** Answer the open picker with `path`. */
async function pick(path: string | null): Promise<void> {
  await act(async () => {
    answerPicker(path)
  })
}

/** Let the wizard's one-second poll run once. */
async function poll(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  for (const fn of [...Object.values(migration), chooseLibraryRoot]) fn.mockClear()
  polled = progress({})
  vi.stubGlobal('Musaeum', {
    migration,
    nas: { chooseLibraryRoot }
  })
  render(<MigrationWizard />)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a failed PDF top-up', () => {
  it('offers Back, and Back returns to the first screen with the error gone', async () => {
    await click(TOPUP)
    await pick('/calibre')
    polled = progress({ phase: 'error', error: 'metadata.db is locked' })
    await poll()
    expect(screen.getByText('metadata.db is locked')).toBeTruthy()

    await click('Back')

    expect(screen.getByText(TOPUP)).toBeTruthy()
    expect(screen.queryByText('metadata.db is locked')).toBeNull()
    expect(screen.queryByText('Back')).toBeNull()
  })

  it('offers no Back while the top-up is still running', async () => {
    await click(TOPUP)
    await pick('/calibre')
    await poll()

    expect(screen.getByText(/Copying PDFs/)).toBeTruthy()
    expect(screen.queryByText('Back')).toBeNull()
  })
})

describe('choosing where to migrate to', () => {
  it('uses the migration’s own folder picker and never switches the library', async () => {
    await click(LOCATE)
    await pick('/calibre')

    await click('Choose New Library Folder…')

    expect(migration.chooseTargetFolder).toHaveBeenCalledOnce()
    expect(chooseLibraryRoot).not.toHaveBeenCalled()
    expect(screen.getByText('New library: /new-library')).toBeTruthy()
  })
})

describe('a failed migration', () => {
  it('still offers no Back: it has copied books, and a rerun is a separate question', async () => {
    await click(LOCATE)
    await pick('/calibre')
    await click('Choose New Library Folder…')
    await click('Start Migration (2 books)')
    polled = progress({ phase: 'error', error: 'disk full' })
    await poll()

    expect(screen.getByText('disk full')).toBeTruthy()
    expect(screen.queryByText('Back')).toBeNull()
  })
})

describe('the folder picker', () => {
  it('holds both source buttons while it is open', async () => {
    await click(TOPUP)

    expect(button(TOPUP).disabled).toBe(true)
    expect(button(LOCATE).disabled).toBe(true)
    expect(migration.chooseCalibrePath).toHaveBeenCalledTimes(1)
  })

  it('lets them go when it is canceled', async () => {
    await click(LOCATE)
    await pick(null)

    expect(button(TOPUP).disabled).toBe(false)
    expect(button(LOCATE).disabled).toBe(false)
  })
})
