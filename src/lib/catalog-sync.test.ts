import { describe, expect, it } from 'vitest'
import type { CatalogSyncState } from '@shared/book.types'
import {
  applyRebuildProgress,
  canStartCatalogSync,
  describeCatalogSync,
  settleCatalogSync,
  settledLineExpires,
  startCatalogSync
} from './catalog-sync'

function state(over: Partial<CatalogSyncState>): CatalogSyncState {
  return {
    kind: 'rebuild',
    completed: 0,
    total: null,
    outcome: 'running',
    books: null,
    gone: 0,
    unreadable: 0,
    filesMissing: 0,
    ...over
  }
}

/**
 * The line's job is to make the *cheap* action and the *twenty-minute* one
 * distinguishable, and to survive the Settings dialog that started it. Both the
 * verb and the settled states are therefore wording with a decider.
 */
describe('describeCatalogSync', () => {
  it('names the job a refresh and a rebuild differently while running', () => {
    expect(describeCatalogSync(state({ kind: 'refresh' })).text).toBe('Reloading library')
    expect(describeCatalogSync(state({ kind: 'rebuild' })).text).toBe('Rebuilding catalog')
  })

  it('shows a folder count only once the walk has reported one', () => {
    // A refresh never reports a total, and a rebuild's first tick has not
    // arrived yet — both must render as a bare verb rather than "0/null"
    expect(describeCatalogSync(state({ kind: 'refresh', total: null })).progress).toBeNull()
    expect(describeCatalogSync(state({ kind: 'rebuild', total: null })).progress).toBeNull()
    expect(describeCatalogSync(state({ completed: 412, total: 7101 })).progress).toBe('412/7101')
  })

  it('is busy only while running', () => {
    expect(describeCatalogSync(state({ outcome: 'running' })).tone).toBe('busy')
    expect(describeCatalogSync(state({ outcome: 'done', books: 1 })).tone).toBe('done')
    expect(describeCatalogSync(state({ outcome: 'canceled' })).tone).toBe('stopped')
    expect(describeCatalogSync(state({ outcome: 'failed' })).tone).toBe('stopped')
  })

  it('names a failure as a failure, and says which job failed', () => {
    expect(describeCatalogSync(state({ outcome: 'failed' })).text).toBe(
      'Couldn’t reload the catalog'
    )
    expect(describeCatalogSync(state({ kind: 'refresh', outcome: 'failed' })).text).toBe(
      'Couldn’t reload the library'
    )
  })

  it('reports a cancel as a cancel, not as a missing result', () => {
    const line = describeCatalogSync(state({ outcome: 'canceled' }))
    expect(line.text).toContain('canceled')
    // The claim the walk's design rests on, said out loud
    expect(line.text).toContain('nothing was written')
    expect(line.progress).toBeNull()
  })

  it('counts the books it reloaded, and singularizes one', () => {
    expect(describeCatalogSync(state({ outcome: 'done', books: 7101 })).text).toBe(
      'Catalog rebuilt — 7101 books'
    )
    expect(describeCatalogSync(state({ outcome: 'done', books: 1 })).text).toBe(
      'Catalog rebuilt — 1 book'
    )
    expect(describeCatalogSync(state({ kind: 'refresh', outcome: 'done', books: 2 })).text).toBe(
      'Library reloaded — 2 books'
    )
  })

  it('never claims a book count it does not have', () => {
    // A canceled run produced no count; a done one always has one, and a null
    // must not render as "— null books"
    expect(describeCatalogSync(state({ outcome: 'done', books: null })).text).toBe(
      'Catalog rebuilt'
    )
  })
})

/**
 * A Refresh or a Rebuild now reports the rows it could not take at face value
 * (docs/invariants/nas-and-catalog.md): books removed because their folder is
 * gone, and folders that could not be read, whose books were kept. Removed and
 * kept are different answers, so the line names each, after the count.
 */
describe('the report on gone and unreadable folders', () => {
  it('names books removed because their folders are gone, singular and plural', () => {
    expect(
      describeCatalogSync(state({ kind: 'refresh', outcome: 'done', books: 5, gone: 1 })).text
    ).toBe('Library reloaded — 5 books · 1 book removed — its folder is gone')
    expect(describeCatalogSync(state({ outcome: 'done', books: 5, gone: 3 })).text).toBe(
      'Catalog rebuilt — 5 books · 3 books removed — their folders are gone'
    )
  })

  it('names folders that could not be read as kept, singular and plural', () => {
    expect(describeCatalogSync(state({ outcome: 'done', books: 5, unreadable: 1 })).text).toBe(
      'Catalog rebuilt — 5 books · 1 folder couldn’t be read — kept as it was'
    )
    expect(
      describeCatalogSync(state({ kind: 'refresh', outcome: 'done', books: 5, unreadable: 2 })).text
    ).toBe('Library reloaded — 5 books · 2 folders couldn’t be read — kept as they were')
  })

  it('names books kept with only the formats still there, singular and plural', () => {
    expect(describeCatalogSync(state({ outcome: 'done', books: 5, filesMissing: 1 })).text).toBe(
      'Catalog rebuilt — 5 books · 1 book is missing files — showing only the formats still there'
    )
    expect(describeCatalogSync(state({ outcome: 'done', books: 5, filesMissing: 2 })).text).toBe(
      'Catalog rebuilt — 5 books · 2 books are missing files — showing only the formats still there'
    )
  })

  it('settling carries the missing-files count of a finished run and drops it otherwise', () => {
    const report = { gone: 0, unreadable: 0, filesMissing: 3 }
    expect(settleCatalogSync(null, 'rebuild', 'done', 9, report).filesMissing).toBe(3)
    expect(settleCatalogSync(null, 'rebuild', 'failed', 9, report).filesMissing).toBe(0)
  })

  it('a line naming missing files stays until dismissed', () => {
    expect(settledLineExpires(state({ outcome: 'done', books: 5, filesMissing: 1 }))).toBe(false)
  })

  it('settling carries the report of a finished run and drops it otherwise', () => {
    const report = { gone: 2, unreadable: 1, filesMissing: 0 }
    const done = settleCatalogSync(startCatalogSync('rebuild'), 'rebuild', 'done', 9, report)
    expect([done.gone, done.unreadable]).toEqual([2, 1])

    const failed = settleCatalogSync(startCatalogSync('rebuild'), 'rebuild', 'failed', 9, report)
    expect([failed.gone, failed.unreadable]).toEqual([0, 0])
  })

  it('a line with a report stays until dismissed; only a clean finish clears itself', () => {
    expect(settledLineExpires(state({ outcome: 'done', books: 5 }))).toBe(true)
    expect(settledLineExpires(state({ outcome: 'done', books: 5, gone: 1 }))).toBe(false)
    expect(settledLineExpires(state({ outcome: 'done', books: 5, unreadable: 1 }))).toBe(false)
    expect(settledLineExpires(state({ outcome: 'failed' }))).toBe(false)
    expect(settledLineExpires(state({ outcome: 'canceled' }))).toBe(false)
  })
})

describe('the transitions', () => {
  it('starts a job with no counts and no result', () => {
    expect(startCatalogSync('refresh')).toEqual({
      kind: 'refresh',
      completed: 0,
      total: null,
      outcome: 'running',
      books: null,
      gone: 0,
      unreadable: 0,
      filesMissing: 0
    })
  })

  it('a folder tick turns a refresh into a rebuild', () => {
    // The fallback becoming visible, which is the one place a user finds out
    // that "Reload" is going to take twenty minutes
    const ticking = applyRebuildProgress(startCatalogSync('refresh'), {
      completed: 3,
      total: 7101
    })

    expect(ticking?.kind).toBe('rebuild')
    expect(ticking?.completed).toBe(3)
    expect(describeCatalogSync(ticking as CatalogSyncState).text).toBe('Rebuilding catalog')
  })

  it('a tick with no job running changes nothing', () => {
    // The event can outlive a job whose promise already settled
    expect(applyRebuildProgress(null, { completed: 1, total: 2 })).toBeNull()
  })

  it('settling keeps the kind the run actually had, not the one it was asked for', () => {
    const wasRefresh = startCatalogSync('refresh')
    const becameRebuild = applyRebuildProgress(wasRefresh, { completed: 9, total: 9 })
    const settled = settleCatalogSync(becameRebuild, 'refresh', 'done', 7101)

    expect(settled.kind).toBe('rebuild')
    expect(describeCatalogSync(settled).text).toBe('Catalog rebuilt — 7101 books')
  })

  it('settling drops the count when the run did not finish', () => {
    // Otherwise a canceled run's line could claim books that were never
    // reloaded — the one claim the cancel path must not make
    const canceled = settleCatalogSync(startCatalogSync('rebuild'), 'rebuild', 'canceled', 7101)

    expect(canceled.books).toBeNull()
    expect(describeCatalogSync(canceled).text).toContain('nothing was written')
  })

  it('settling falls back to the caller’s kind when nothing was running', () => {
    expect(settleCatalogSync(null, 'refresh', 'done', 2).kind).toBe('refresh')
  })
})

/**
 * Three doors start a refresh — Settings' Reload, ⌘R, and the sidebar's icon.
 * Settings disables its button from the state it can see; the other two can be
 * pressed at any moment, so they read this predicate instead.
 */
describe('canStartCatalogSync', () => {
  it('allows a start over a connected library with nothing running', () => {
    expect(canStartCatalogSync('connected', null)).toBe(true)
  })

  it('allows a start once the previous job has settled', () => {
    for (const outcome of ['done', 'canceled', 'failed'] as const) {
      expect(canStartCatalogSync('connected', state({ outcome }))).toBe(true)
    }
  })

  it('refuses while a refresh or a rebuild is running', () => {
    expect(canStartCatalogSync('connected', state({ kind: 'refresh' }))).toBe(false)
    expect(canStartCatalogSync('connected', state({ kind: 'rebuild' }))).toBe(false)
  })

  it('refuses unless the library is connected', () => {
    for (const nas of [
      'disconnected',
      'reconnecting',
      'missing',
      'unconfigured',
      undefined
    ] as const) {
      expect(canStartCatalogSync(nas, null)).toBe(false)
    }
  })
})
