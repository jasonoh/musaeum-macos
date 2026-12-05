import { describe, expect, it } from 'vitest'
import { forLog } from './log-safe'

/**
 * A request's URL and path segments reach the REST server's warning lines.
 * A client could put a line break in them and forge a log line of its own
 * (Sonar tssecurity:S5145), so every request-derived value is escaped first.
 */
describe('forLog', () => {
  it('leaves an ordinary request target as it is', () => {
    expect(forLog('/api/books/42/shelves?x=1')).toBe('/api/books/42/shelves?x=1')
  })

  it('escapes CR and LF so a value cannot start a new log line', () => {
    const out = forLog('/api/books\r\n[rest] forged line')
    expect(out).not.toMatch(/[\r\n]/)
    expect(out).toBe('/api/books\\r\\n[rest] forged line')
  })

  it('escapes every other control character too', () => {
    expect(forLog('a\u0000b\u001bc\u007fd\u2028e')).toBe('a\\u0000b\\u001bc\\u007fd\\u2028e')
  })

  it('logs a missing value as a word rather than "undefined"', () => {
    expect(forLog(undefined)).toBe('(none)')
  })
})
