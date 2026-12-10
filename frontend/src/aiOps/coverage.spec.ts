import { describe, expect, it } from 'vitest'
import { covPct, headlinePct, sortedAuthors } from './coverage'
import { fmtPct } from './kpiRate'
import type { CoverageAuthor, CoverageView } from './contract'

describe('covPct', () => {
  it('rounds to one decimal place', () => {
    expect(covPct(1, 3)).toBe(33.3)
    expect(covPct(2, 3)).toBe(66.7)
    expect(covPct(160, 200)).toBe(80)
  })
  it('returns null when there is nothing to measure', () => {
    expect(covPct(0, 0)).toBeNull()
    expect(covPct(5, 0)).toBeNull()
    expect(covPct(5, -1)).toBeNull()
  })
})

describe('headlinePct', () => {
  it('prefers the snapshot pct', () => {
    const v: CoverageView = { asOf: 'x', scope: 'org', covered: 1, total: 4, pct: 99 }
    expect(headlinePct(v)).toBe(99)
  })
  it('re-derives when pct is null', () => {
    const v: CoverageView = { asOf: 'x', scope: 'org', covered: 1, total: 4, pct: null }
    expect(headlinePct(v)).toBe(25)
  })
})

describe('fmtPct', () => {
  it('formats a percentage and the not-measurable case', () => {
    expect(fmtPct(80)).toBe('80%')
    expect(fmtPct(66.7)).toBe('66.7%')
    expect(fmtPct(null)).toBe('—')
  })
})

describe('sortedAuthors', () => {
  const authors: CoverageAuthor[] = [
    { email: 'a@x', name: 'Alice', covered: 50, total: 100 }, // 50
    { email: 'b@x', name: 'Bob', covered: 90, total: 100 }, // 90
    { email: 'c@x', name: 'Cara', covered: 90, total: 100 }, // 90 — tie with Bob
    { email: 'd@x', name: 'Dan', covered: 0, total: 0 }, // null pct → last
  ]
  it('sorts by pct desc, ties broken by name, never mutates input', () => {
    const before = authors.map((a) => a.email)
    const out = sortedAuthors(authors)
    expect(out.map((a) => a.name)).toEqual(['Bob', 'Cara', 'Alice', 'Dan'])
    expect(authors.map((a) => a.email)).toEqual(before)
  })
})
