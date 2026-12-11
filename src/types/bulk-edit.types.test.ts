import { describe, expect, it } from 'vitest'
import {
  BULK_PATCH_KEYS,
  bulkPatch,
  type BulkEditOps,
  type BulkPatchSource
} from './bulk-edit.types'

const book = (over: Partial<BulkPatchSource> = {}): BulkPatchSource => ({
  tags: ['Fantasy', 'Epic'],
  seriesName: 'Old Series',
  seriesIndex: 3,
  seriesTotal: 7,
  readStatus: 'unread',
  ...over
})

describe('bulkPatch — tags (bulk edit D3, AC4)', () => {
  it('trims, drops empties and collapses request duplicates case-insensitively when adding', () => {
    const patch = bulkPatch(book({ tags: [] }), {
      addTags: ['  Sci-Fi ', '', '   ', 'sci-fi', 'SCI-FI', 'Space']
    })
    expect(patch.tags).toEqual(['Sci-Fi', 'Space'])
  })

  it('skips a tag the book already has under any casing, keeping its spelling and order', () => {
    const patch = bulkPatch(book({ tags: ['Fantasy', 'Epic'] }), { addTags: ['EPIC', 'New'] })
    expect(patch.tags).toEqual(['Fantasy', 'Epic', 'New'])
  })

  it('removes case-insensitively without reordering what remains', () => {
    const patch = bulkPatch(book({ tags: ['B', 'Fantasy', 'A', 'Epic'] }), {
      removeTags: ['fantasy', ' EPIC ']
    })
    expect(patch.tags).toEqual(['B', 'A'])
  })

  it('lets remove win when one request both adds and removes the same tag', () => {
    // One casing on both sides, so this case is about the order, not the matching
    const patch = bulkPatch(book({ tags: ['Epic'] }), { addTags: ['gone'], removeTags: ['gone'] })
    expect(patch).toEqual({})
  })
})

describe('bulkPatch — series (Q2 = a, AC5)', () => {
  it('a different name clears the stale index and total', () => {
    expect(bulkPatch(book(), { series: { name: 'New Series' } })).toEqual({
      seriesName: 'New Series',
      seriesIndex: null,
      seriesTotal: null
    })
  })

  it('the same name (trimmed) is no patch, so the index survives', () => {
    expect(bulkPatch(book(), { series: { name: '  Old Series ' } })).toEqual({})
  })

  it('clear nulls all three, and only the ones that were set', () => {
    expect(bulkPatch(book(), { series: { clear: true } })).toEqual({
      seriesName: null,
      seriesIndex: null,
      seriesTotal: null
    })
    expect(
      bulkPatch(book({ seriesName: null, seriesIndex: null, seriesTotal: null }), {
        series: { clear: true }
      })
    ).toEqual({})
  })

  it('a blank name sets nothing', () => {
    expect(bulkPatch(book(), { series: { name: '   ' } })).toEqual({})
  })
})

describe('bulkPatch — read status (D5, invariant 5)', () => {
  it('carries a changed status and omits an unchanged one', () => {
    expect(bulkPatch(book({ readStatus: 'unread' }), { readStatus: 'read' })).toEqual({
      readStatus: 'read'
    })
    expect(bulkPatch(book({ readStatus: 'read' }), { readStatus: 'read' })).toEqual({})
  })
})

describe('bulkPatch — the closed key set (D2, AC6)', () => {
  it('never emits a key outside the closed set, whatever the ops and whatever else the row carries', () => {
    const wide = {
      ...book(),
      title: 'T',
      author: 'A',
      sortTitle: 'T',
      description: 'd'
    } as BulkPatchSource
    const ops: BulkEditOps = {
      addTags: ['x'],
      removeTags: ['Epic'],
      series: { name: 'Z' },
      readStatus: 'read'
    }
    const keys = Object.keys(bulkPatch(wide, ops))
    expect(keys.length).toBeGreaterThan(0)
    for (const k of keys) expect(BULK_PATCH_KEYS).toContain(k)
    expect([...BULK_PATCH_KEYS].sort()).toEqual([
      'readStatus',
      'seriesIndex',
      'seriesName',
      'seriesTotal',
      'tags'
    ])
  })
})
