import { describe, expect, it } from 'vitest'
import { usd } from './ask-book'

describe('usd', () => {
  it('never shows a real cost as nothing', () => {
    expect(usd(0.561)).toBe('$0.56')
    expect(usd(0.001)).toBe('$0.01')
    expect(usd(0)).toBe('$0.00')
  })
})
