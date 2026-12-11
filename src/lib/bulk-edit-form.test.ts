import { describe, expect, it } from 'vitest'
import { makeBook } from '../../test/helpers/book'
import {
  EMPTY_BULK_FORM,
  buildBulkOps,
  claimsFields,
  previewBulkEdit,
  tagUnion
} from './bulk-edit-form'

describe('buildBulkOps (AC1)', () => {
  it('treats blank entries as untouched', () => {
    expect(buildBulkOps({ ...EMPTY_BULK_FORM, addTags: ' , ,', seriesMode: 'set' })).toBeNull()
  })

  it('maps each section to its own operation', () => {
    expect(
      buildBulkOps({
        addTags: 'a',
        removeTags: ['wip'],
        seriesMode: 'set',
        seriesName: ' Dune ',
        readStatus: 'reading'
      })
    ).toEqual({
      addTags: ['a'],
      removeTags: ['wip'],
      series: { name: 'Dune' },
      readStatus: 'reading'
    })
    expect(
      buildBulkOps({ ...EMPTY_BULK_FORM, seriesMode: 'clear', seriesName: 'ignored' })
    ).toEqual({ series: { clear: true } })
  })
})

describe('tagUnion', () => {
  it('counts books per tag case-insensitively, most-carried first', () => {
    const a = { ...makeBook('a'), tags: ['Sci-Fi', 'wip', 'wip'] }
    const b = { ...makeBook('b'), tags: ['sci-fi'] }
    const c = { ...makeBook('c'), tags: ['Zed'] }
    // `c` first, so the order is the sort's and not insertion's
    expect(tagUnion([c, a, b])).toEqual([
      { tag: 'Sci-Fi', count: 2 },
      { tag: 'wip', count: 1 },
      { tag: 'Zed', count: 1 }
    ])
  })
})

describe('claimsFields', () => {
  it('is true for any tag or series operation, removal included, and false for status alone', () => {
    expect(claimsFields({ removeTags: ['wip'] })).toBe(true)
    expect(claimsFields({ readStatus: 'read' })).toBe(false)
  })
})

describe('previewBulkEdit', () => {
  const have = { ...makeBook('a'), tags: ['sci-fi'], seriesName: 'Old', seriesIndex: 2 }
  const lack1 = makeBook('b')
  const lack2 = makeBook('c')
  const selected = [have, lack1, lack2]

  it('counts who gains a tag and who already has it', () => {
    expect(previewBulkEdit(selected, { addTags: ['Sci-Fi'] })).toEqual([
      'Adds Sci-Fi to 2 of 3 books; 1 already has it.'
    ])
  })

  it('counts who loses a tag', () => {
    expect(previewBulkEdit(selected, { removeTags: ['SCI-FI'] })).toEqual([
      'Removes SCI-FI from 1 of 3 books.'
    ])
  })

  it('names a tag in both lists only under removal', () => {
    expect(previewBulkEdit(selected, { addTags: ['x'], removeTags: ['x'] })).toHaveLength(1)
  })

  it('counts series moves, clears and status changes', () => {
    expect(previewBulkEdit(selected, { series: { name: 'Old' } })).toEqual([
      'Moves 2 of 3 books into Old; 1 already is in it.'
    ])
    expect(previewBulkEdit(selected, { series: { clear: true } })).toEqual([
      'Clears the series on 1 of 3 books.'
    ])
    expect(previewBulkEdit(selected, { readStatus: 'unread' })).toEqual([
      'Marks 0 of 3 books as unread; 3 already are.'
    ])
  })
})
