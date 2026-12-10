import { loadGoldenSet, validateGoldenSet, type GoldenCase } from './golden-set'

describe('validateGoldenSet', () => {
  const ok: GoldenCase = {
    id: 'a',
    query: 'q',
    lang: 'en',
    category: 'on-topic',
    relevantDocIds: ['pk:x'],
  }

  it('accepts a well-formed set', () => {
    expect(() => validateGoldenSet([ok])).not.toThrow()
  })

  it('rejects a missing id', () => {
    expect(() => validateGoldenSet([{ ...ok, id: '' }])).toThrow(
      /golden-set: missing\/duplicate id:/,
    )
  })

  it('rejects a duplicate id', () => {
    expect(() => validateGoldenSet([ok, { ...ok }])).toThrow(/golden-set: missing\/duplicate id:/)
  })

  it('rejects an empty query', () => {
    expect(() => validateGoldenSet([{ ...ok, query: '   ' }])).toThrow(/golden-set: empty query in/)
  })

  it('rejects a bad lang', () => {
    expect(() => validateGoldenSet([{ ...ok, lang: 'fr' as never }])).toThrow(
      /golden-set: bad lang in/,
    )
  })

  it('rejects a bad category', () => {
    expect(() => validateGoldenSet([{ ...ok, category: 'nope' as never }])).toThrow(
      /golden-set: bad category in/,
    )
  })

  it('rejects off-topic with non-empty relevantDocIds', () => {
    expect(() =>
      validateGoldenSet([{ ...ok, category: 'off-topic', relevantDocIds: ['pk:x'] }]),
    ).toThrow(/golden-set: off-topic .* must have empty relevantDocIds/)
  })

  it('rejects a non-off-topic case with empty relevantDocIds', () => {
    expect(() => validateGoldenSet([{ ...ok, relevantDocIds: [] }])).toThrow(
      /golden-set: .* needs >=1 relevantDocId/,
    )
  })
})

describe('golden-set', () => {
  const cases = loadGoldenSet()

  it('loads a non-trivial set with unique ids', () => {
    expect(cases.length).toBeGreaterThanOrEqual(40)
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length)
  })

  it('every case is well-formed', () => {
    for (const c of cases) {
      expect(c.query.trim().length).toBeGreaterThan(0)
      expect(['en', 'de', 'zh']).toContain(c.lang)
      expect(['on-topic', 'exact-term', 'off-topic']).toContain(c.category)
      if (c.category === 'off-topic') {
        expect(c.relevantDocIds).toHaveLength(0)
      } else {
        expect(c.relevantDocIds.length).toBeGreaterThan(0)
      }
    }
  })

  it('covers off-topic (for calibration) and exact-term (for the lexical-leg diagnostic)', () => {
    expect(cases.some((c) => c.category === 'off-topic')).toBe(true)
    expect(cases.some((c) => c.category === 'exact-term')).toBe(true)
  })
})
