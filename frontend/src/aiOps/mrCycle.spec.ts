import { describe, expect, it } from 'vitest'
import { fmtDays } from './mrCycle'

describe('fmtDays', () => {
  it('renders a number of days with a "d" suffix', () => {
    expect(fmtDays(2.8)).toBe('2.8d')
    expect(fmtDays(5)).toBe('5d')
  })

  it('renders an em dash when there is no value', () => {
    expect(fmtDays(null)).toBe('—')
  })

  it('renders an em dash for an absent or non-finite value instead of "undefinedd"/"NaNd"', () => {
    expect(fmtDays(undefined as unknown as number | null)).toBe('—')
    expect(fmtDays(Number.NaN)).toBe('—')
    expect(fmtDays(Number.POSITIVE_INFINITY)).toBe('—')
  })
})
