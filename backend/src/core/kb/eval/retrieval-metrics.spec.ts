import type { SearchHit } from '../kb-shape'
import {
  calibrate,
  firstRelevantRank,
  legOfFirstRelevant,
  mean,
  recallAtK,
  reciprocalRank,
  scoreStats,
} from './retrieval-metrics'

// Minimal hit — only the fields the metrics read matter.
function hit(documentId: string, score = 0.5): SearchHit {
  return {
    title: documentId,
    source: 'pk',
    score,
    citation: `${documentId}#a`,
    snippet: '',
    via: { source: 'pk', documentId, anchor: 'a', url: 'http://x' },
  }
}

describe('retrieval-metrics', () => {
  const hits = [hit('a'), hit('b'), hit('c'), hit('d')]

  it('recallAtK is 1 when a relevant doc is within top-k, else 0', () => {
    expect(recallAtK(hits, ['c'], 3)).toBe(1)
    expect(recallAtK(hits, ['c'], 2)).toBe(0)
    expect(recallAtK(hits, ['d'], 4)).toBe(1)
    expect(recallAtK(hits, [], 4)).toBe(0) // off-topic: no relevant doc
  })

  it('firstRelevantRank is 1-based, null when absent', () => {
    expect(firstRelevantRank(hits, ['a'])).toBe(1)
    expect(firstRelevantRank(hits, ['c'])).toBe(3)
    expect(firstRelevantRank(hits, ['z'])).toBeNull()
  })

  it('reciprocalRank is 1/rank, 0 when absent', () => {
    expect(reciprocalRank(hits, ['a'])).toBe(1)
    expect(reciprocalRank(hits, ['c'])).toBeCloseTo(1 / 3)
    expect(reciprocalRank(hits, ['z'])).toBe(0)
  })

  it('mean and scoreStats', () => {
    expect(mean([])).toBe(0)
    expect(mean([1, 2, 3])).toBe(2)
    expect(scoreStats([])).toEqual({ count: 0, min: 0, median: 0, max: 0 })
    expect(scoreStats([0.3, 0.1, 0.2])).toEqual({ count: 3, min: 0.1, median: 0.2, max: 0.3 })
    expect(scoreStats([0.1, 0.2, 0.3, 0.4]).median).toBeCloseTo(0.25) // even → average of middle two
  })

  it('calibrate finds the max-separation threshold (Youden J)', () => {
    const c = calibrate([0.85, 0.86], [0.79, 0.8], 0.8)
    expect(c.bestThreshold).toBe(0.85)
    expect(c.bestJ).toBe(1)
    expect(c.current.onTopicPassRate).toBe(1) // both on-topic >= 0.8
    expect(c.current.offTopicPassRate).toBe(0.5) // one off-topic (0.80) >= 0.8
    expect(c.onTopic.max).toBe(0.86)
    expect(c.offTopic.min).toBe(0.79)
  })

  it('calibrate on empty input yields a finite, JSON-safe result', () => {
    const c = calibrate([], [])
    expect(c.bestJ).toBe(0)
    expect(c.bestThreshold).toBe(0.8) // default `current`
    expect(Number.isFinite(c.bestJ)).toBe(true)
  })

  it('legOfFirstRelevant reports the leg that surfaced the first relevant hit', () => {
    // 'a' is irrelevant, so the lexical leg that produced it must not be credited — the answer is the
    // leg behind 'b', the first hit that actually counts.
    const attributed = [
      { ...hit('a'), foundBy: 'lexical' as const },
      { ...hit('b'), foundBy: 'vector' as const },
    ]
    expect(legOfFirstRelevant(attributed, ['b'])).toBe('vector')
  })

  it('legOfFirstRelevant returns null when nothing relevant was retrieved', () => {
    // The miss case is what makes the attribution table add up to the number of cases run.
    expect(legOfFirstRelevant([{ ...hit('a'), foundBy: 'both' as const }], ['z'])).toBeNull()
  })

  it('legOfFirstRelevant returns null when the store did not attribute the hit', () => {
    // `foundBy` is optional on SearchHit — an unattributed store (or a reranked path that rebuilt its
    // hits) must not be silently counted under one leg.
    expect(legOfFirstRelevant([hit('a')], ['a'])).toBeNull()
  })
})
