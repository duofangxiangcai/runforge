import { BANNED_WORDS, BRITISH_SPELLINGS, NOMINALIZATIONS, PHRASAL_VERBS } from './word-lists'

describe('the word lists', () => {
  it('holds the marketing adjectives the writing standard names', () => {
    for (const word of ['seamless', 'robust', 'powerful', 'cutting-edge', 'effortless']) {
      expect(BANNED_WORDS).toContain(word)
    }
  })

  it('is lower-case throughout, because every check folds case before it looks', () => {
    for (const word of [...BANNED_WORDS, ...NOMINALIZATIONS, ...BRITISH_SPELLINGS.keys()]) {
      expect(word).toBe(word.toLowerCase())
    }
  })

  it('holds the phrasal verb the writing standard names, with a plain verb for each', () => {
    const spin = PHRASAL_VERBS.find((entry) => entry.particle === 'up' && entry.forms[0] === 'spin')
    expect(spin?.plain).toBe('start')
    for (const entry of PHRASAL_VERBS) {
      expect(entry.forms.length).toBeGreaterThan(0)
      for (const word of [...entry.forms, entry.particle, entry.plain]) {
        expect(word).toBe(word.toLowerCase())
      }
    }
  })

  it('maps a British spelling to its American form and never to itself', () => {
    expect(BRITISH_SPELLINGS.get('colour')).toBe('color')
    for (const [british, american] of BRITISH_SPELLINGS) {
      expect(british).not.toBe(american)
    }
  })
})
