import { describe, expect, it } from 'vitest'
import type { BulkEditProgress } from '@shared/bulk-edit.types'
import { describeBulkEdit } from './bulk-edit-feedback'

const BASE: BulkEditProgress = {
  completed: 0,
  total: 0,
  changed: 0,
  unchanged: 0,
  skipped: 0,
  failed: 0,
  failedIds: [],
  running: false
}
const run = (extra: Partial<BulkEditProgress>) => ({ ...BASE, ...extra })

describe('describeBulkEdit', () => {
  it('says nothing for an empty job', () => {
    expect(describeBulkEdit(BASE)).toBeNull()
  })

  it('reports a clean run as a success with the count, singular for one', () => {
    const t = describeBulkEdit(run({ completed: 12, total: 12, changed: 12 }))!
    expect(t.kind).toBe('success')
    expect(t.message).toBe('Edited 12 books')
    expect(describeBulkEdit(run({ completed: 1, total: 1, changed: 1 }))!.message).toBe(
      'Edited 1 book'
    )
  })

  it('names the books that already matched and those skipped', () => {
    const t = describeBulkEdit(
      run({ completed: 5, total: 5, changed: 1, unchanged: 3, skipped: 1 })
    )!
    expect(t.kind).toBe('success')
    expect(t.detail).toBe('3 already matched · 1 skipped')
  })

  it('reads a failure as an error naming the count and the last error', () => {
    const t = describeBulkEdit(
      run({ completed: 4, total: 4, changed: 3, failed: 1, lastError: 'disk full' })
    )!
    expect(t.kind).toBe('error')
    expect(t.message).toBe('Edit failed for 1 of 4 books')
    expect(t.detail).toContain('Edited 3 books')
    expect(t.detail).toContain('disk full')
  })

  it('truncates a long last error to one line', () => {
    const t = describeBulkEdit(
      run({ completed: 1, total: 1, failed: 1, lastError: `a\n${'x'.repeat(500)}` })
    )!
    expect(t.detail!.length).toBeLessThan(250)
    expect(t.detail).not.toContain('\n')
  })

  it('says the library went offline, with edited and not-reached counts', () => {
    const t = describeBulkEdit(run({ completed: 3, total: 10, changed: 3, stopped: 'offline' }))!
    expect(t.kind).toBe('error')
    expect(t.message).toContain('offline')
    expect(t.detail).toBe('3 edited · 7 not reached')
  })

  it('says canceled as info, with the same counts', () => {
    const t = describeBulkEdit(run({ completed: 2, total: 10, changed: 2, stopped: 'canceled' }))!
    expect(t.kind).toBe('info')
    expect(t.message).toBe('Edit canceled')
    expect(t.detail).toBe('2 edited · 8 not reached')
  })

  it('says nothing changed when every book already matched', () => {
    const t = describeBulkEdit(run({ completed: 3, total: 3, unchanged: 3 }))!
    expect(t.kind).toBe('info')
    expect(t.message).toBe('Nothing to change')
    expect(t.detail).toBe('All 3 books already matched')
  })
})
