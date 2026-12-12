import { describe, expect, it } from 'vitest'
import { bookFolderFor, deviceDisplayName, KOBO_BOOK_FOLDER } from './device-kind'

describe('bookFolderFor', () => {
  it('is Musaeum for a Kobo and documents for the others', () => {
    expect(bookFolderFor('kobo')).toBe('Musaeum')
    expect(KOBO_BOOK_FOLDER).toBe('Musaeum')
    expect(bookFolderFor('kindle')).toBe('documents')
    expect(bookFolderFor('boox')).toBe('documents')
  })
})

describe('deviceDisplayName', () => {
  it('shortens the factory volume name of a Kobo', () => {
    expect(deviceDisplayName('kobo', 'KOBOeReader')).toBe('Kobo')
  })

  it('keeps a name the owner chose', () => {
    expect(deviceDisplayName('kobo', 'Ada’s Kobo')).toBe('Ada’s Kobo')
  })

  it('leaves every other kind alone', () => {
    expect(deviceDisplayName('kindle', 'KOBOeReader')).toBe('KOBOeReader')
  })
})
