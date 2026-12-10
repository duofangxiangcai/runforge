import { describe, expect, it } from 'vitest'
import { fmtPct, ratePct, sortedByRate } from './kpiRate'

describe('ratePct', () => {
  it('rounds part/total to one decimal and is null when nothing is measurable', () => {
    expect(ratePct(1, 3)).toBe(33.3)
    expect(ratePct(3, 4)).toBe(75)
    expect(ratePct(0, 0)).toBeNull()
    expect(ratePct(5, -1)).toBeNull()
  })

  it('is null for a non-finite input or an impossible rate, so the card falls back to the dash', () => {
    expect(ratePct(1, Number.NaN)).toBeNull()
    expect(ratePct(Number.NaN, 4)).toBeNull()
    expect(ratePct(1, Number.POSITIVE_INFINITY)).toBeNull()
    expect(ratePct(-1, 4)).toBeNull()
    expect(ratePct(5, 4)).toBeNull()
  })
})

describe('fmtPct', () => {
  it('prints a dash for an unmeasurable rate', () => {
    expect(fmtPct(null)).toBe('—')
    expect(fmtPct(66.7)).toBe('66.7%')
  })

  it('prints a dash for a non-finite value instead of NaN% or Infinity%', () => {
    expect(fmtPct(Number.NaN)).toBe('—')
    expect(fmtPct(Number.POSITIVE_INFINITY)).toBe('—')
  })
})

describe('sortedByRate', () => {
  const rows = [
    { name: 'B', total: 4, part: 1 },
    { name: 'A', total: 4, part: 1 },
    { name: 'C', total: 0, part: 0 },
    { name: 'D', total: 4, part: 3 },
  ]

  it('orders by rate descending, unmeasurable last, ties by name, without mutating', () => {
    const sorted = sortedByRate(rows, (r) => r.part).map((r) => r.name)
    expect(sorted).toEqual(['D', 'A', 'B', 'C'])
    expect(rows.map((r) => r.name)).toEqual(['B', 'A', 'C', 'D'])
  })
})
