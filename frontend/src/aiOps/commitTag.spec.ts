import { describe, expect, it } from 'vitest'
import type { CommitTagAuthor, CommitTagView } from './contract'
import { headlinePct, sortedAuthors, tagPct } from './commitTag'
import { fmtPct } from './kpiRate'

describe('tagPct', () => {
  it('rounds to one decimal and is null when nothing measurable', () => {
    expect(tagPct(3, 4)).toBe(75)
    expect(tagPct(1, 3)).toBe(33.3)
    expect(tagPct(0, 0)).toBeNull()
    expect(tagPct(5, 0)).toBeNull()
  })
})

describe('headlinePct', () => {
  it("prefers the view's own pct, falling back to re-derivation", () => {
    expect(headlinePct({ pct: 88.8 } as CommitTagView)).toBe(88.8)
    expect(headlinePct({ pct: null, tagged: 1, total: 2 } as CommitTagView)).toBe(50)
  })
})

describe('fmtPct', () => {
  it('renders an em dash for null, else NN.N%', () => {
    expect(fmtPct(null)).toBe('—')
    expect(fmtPct(66.7)).toBe('66.7%')
  })
})

describe('sortedAuthors', () => {
  it('orders by tag-rate desc, ties broken by name, without mutating the input', () => {
    const authors: CommitTagAuthor[] = [
      { email: 'a@x', name: 'Anna', tagged: 1, ai: 0, total: 2 }, // 50
      { email: 'b@x', name: 'Bob', tagged: 2, ai: 1, total: 2 }, // 100
      { email: 'c@x', name: 'Cara', tagged: 1, ai: 1, total: 2 }, // 50
    ]
    const sorted = sortedAuthors(authors)
    expect(sorted.map((a) => a.name)).toEqual(['Bob', 'Anna', 'Cara'])
    expect(authors[0].name).toBe('Anna') // original untouched
  })
})
