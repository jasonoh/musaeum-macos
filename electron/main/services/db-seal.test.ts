import { describe, expect, it } from 'vitest'
import { closeDb, getDb, sealDb } from './db'

// Its own file: sealing is for the rest of the process, so it must not share
// a module instance with any suite that reopens the database afterwards.
describe('sealDb', () => {
  it('keeps the database closed: getDb throws rather than reopening it', () => {
    getDb()
    sealDb()
    expect(() => getDb()).toThrow('database sealed for quit')
    // closeDb after the seal is a no-op, not a way back in
    closeDb()
    expect(() => getDb()).toThrow('database sealed for quit')
  })
})
