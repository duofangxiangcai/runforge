import { describe, expect, it } from 'vitest'
import type { CommitTagAuthor, CommitTagView } from './contract'
import { aiPct, headlineAiPct, sortedByAi } from './aiContribution'

describe('aiPct', () => {
  it('rounds to one decimal and is null when nothing measurable', () => {
    expect(aiPct(1, 4)).toBe(25)
    expect(aiPct(1, 3)).toBe(33.3)
    expect(aiPct(0, 0)).toBeNull()
  })
})

describe('headlineAiPct', () => {
  it('always re-derives from ai/total (ignores the tag-rate pct)', () => {
    expect(headlineAiPct({ ai: 7, total: 37, pct: 90 } as CommitTagView)).toBe(18.9)
  })
})

describe('sortedByAi', () => {
  it('orders by AI rate desc, ties broken by name, without mutating the input', () => {
    const authors: CommitTagAuthor[] = [
      { email: 'a@x', name: 'Anna', tagged: 2, ai: 1, total: 2 }, // 50
      { email: 'b@x', name: 'Bob', tagged: 2, ai: 2, total: 2 }, // 100
      { email: 'c@x', name: 'Cara', tagged: 2, ai: 1, total: 2 }, // 50
    ]
    const sorted = sortedByAi(authors)
    expect(sorted.map((a) => a.name)).toEqual(['Bob', 'Anna', 'Cara'])
    expect(authors[0].name).toBe('Anna') // original untouched
  })
})
