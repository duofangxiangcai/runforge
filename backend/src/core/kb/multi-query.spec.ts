import { DEGRADED_REASONS, worstDegraded } from './kb-shape'
import { BlankQuestionError, multiQuerySearch, queryVariants } from './multi-query'
import type { DegradedReason, SearchHit, SearchResult } from './kb-shape'

function hit(doc: string, anchor: string, score: number): SearchHit {
  return {
    title: doc,
    source: 'gitlab',
    score,
    citation: `confluence://${doc}#${anchor}`,
    snippet: `${doc} ${anchor}`,
    via: { source: 'gitlab', documentId: doc, anchor, url: `https://git/${doc}` },
  }
}

function result(hits: SearchHit[]): SearchResult {
  return { query: 'q', asOf: '2026-06-11T00:00:00Z', indexVersion: 53, hits, reranked: false }
}

describe('queryVariants', () => {
  it('keeps the original question first', () => {
    expect(queryVariants('How is the SEPA export scheduled?')[0]).toBe(
      'How is the SEPA export scheduled?',
    )
  })

  it('adds clause splits for multi-part questions', () => {
    const v = queryVariants('How is the SEPA export scheduled? What about retries?')
    expect(v).toContain('How is the SEPA export scheduled')
    expect(v).toContain('What about retries')
  })

  it('adds a keyword-only variant when stopwords can be stripped', () => {
    const v = queryVariants('怎么配置 SEPA 导出的重试策略')
    expect(v.some((q) => q.includes('SEPA') && !q.includes('怎么'))).toBe(true)
  })

  it('dedupes and caps the variant count', () => {
    const v = queryVariants('SEPA export. SEPA export. SEPA export? One; two; three; four; five')
    expect(new Set(v.map((x) => x.toLowerCase())).size).toBe(v.length)
    expect(v.length).toBeLessThanOrEqual(4)
  })
})

// A one-character question used to be a 500: the `q.length >= 2` in `push` dropped the **original
// question** along with everything else, so variants was empty, `results[0]` was undefined, and
// `first.asOf` threw a TypeError. The two boundaries have to be treated separately — the original
// question is the sentence the user actually said out loud, whereas a single character inside a
// derived variant (clause split / keyword-style) is only a fragment.
describe('queryVariants at the short end', () => {
  it('keeps a one-character question — one CJK character can be the whole term', () => {
    expect(queryVariants('税')).toEqual(['税'])
  })

  it('still drops a one-character DERIVED fragment, which is noise the user never asked', () => {
    expect(queryVariants('SEPA export? x')).not.toContain('x')
  })

  it('yields nothing for a blank question — there is no term to search for', () => {
    expect(queryVariants('   ')).toEqual([])
  })
})

describe('multiQuerySearch', () => {
  it('searches a one-character question instead of throwing', async () => {
    const seen: string[] = []
    const r = await multiQuerySearch(
      async (q) => {
        seen.push(q)
        return result([hit('doc1', 'x', 0.5)])
      },
      '税',
      5,
    )
    expect(seen).toEqual(['税'])
    expect(r.hits).toHaveLength(1)
    expect(r.asOf).toBe('2026-06-11T00:00:00Z')
  })

  // For a blank question there is not a single search that could serve as the source of
  // asOf/indexVersion, so we can neither make up a result here nor dereference an empty array the
  // way we used to. An error that has a name can be translated into a 400 at the HTTP boundary; a
  // TypeError can only be a 500.
  it('refuses a blank question by name, and never reaches the store', async () => {
    const search = jest.fn()
    await expect(multiQuerySearch(search, '   ', 5)).rejects.toBeInstanceOf(BlankQuestionError)
    expect(search).not.toHaveBeenCalled()
  })

  it('merges variant hits, deduping by citation with the best score', async () => {
    const byQuery: Record<string, SearchHit[]> = {
      'alpha? beta': [hit('doc1', 'x', 0.5)],
      alpha: [hit('doc1', 'x', 0.9), hit('doc2', 'y', 0.4)],
      beta: [hit('doc3', 'z', 0.6)],
    }
    const r = await multiQuerySearch(async (q) => result(byQuery[q] ?? []), 'alpha? beta', 5)
    expect(r.hits.map((h) => h.citation)).toEqual([
      'confluence://doc1#x',
      'confluence://doc3#z',
      'confluence://doc2#y',
    ])
    expect(r.hits[0].score).toBe(0.9)
    expect(r.query).toBe('alpha? beta')
    expect(r.indexVersion).toBe(53)
  })

  it('caps chunks per document for diversity, then backfills up to the limit', async () => {
    const hits = [
      hit('doc1', 'a', 0.9),
      hit('doc1', 'b', 0.8),
      hit('doc1', 'c', 0.7),
      hit('doc2', 'a', 0.6),
    ]
    const r = await multiQuerySearch(async () => result(hits), 'only one clause', 4)
    expect(r.hits.map((h) => h.citation)).toEqual([
      'confluence://doc1#a',
      'confluence://doc1#b',
      'confluence://doc2#a',
      'confluence://doc1#c',
    ])
  })

  it('respects the overall limit', async () => {
    const hits = Array.from({ length: 10 }, (_, i) => hit(`doc${i}`, 'a', 1 - i / 10))
    const r = await multiQuerySearch(async () => result(hits), 'wide question', 8)
    expect(r.hits).toHaveLength(8)
  })

  // UC-HARN-11. `reranked` reports expenditure, and every variant runs through the one search that
  // spends it — so the merged answer has to be `any`, exactly like `degraded` below. It was a
  // literal `false` until 2026-09-09, which made a fan-out that spent four rerank calls report that
  // it had spent nothing.
  describe('reranked merging', () => {
    const spent = (hits: SearchHit[], reranked: boolean): SearchResult => ({
      ...result(hits),
      reranked,
    })

    it('reports a rerank when ANY sub-search spent one', async () => {
      // Only the first variant spends one — counted rather than matched on the query text, so the
      // assertion does not quietly depend on how `queryVariants` splits this sentence today.
      let calls = 0
      const r = await multiQuerySearch(async () => {
        calls += 1
        return spent([hit(`doc${calls}`, 'a', 0.9)], calls === 1)
      }, 'split question, and a second part')
      expect(calls).toBeGreaterThan(1)
      expect(r.reranked).toBe(true)
    })

    it('reports none when no sub-search spent one', async () => {
      const r = await multiQuerySearch(
        async () => spent([hit('doc', 'a', 0.9)], false),
        'split question, and a second part',
      )
      expect(r.reranked).toBe(false)
    })
  })

  // design 2026-08-04 §6.1. The merged result is what RetrieveThenGenerate and DiagramAssistService
  // consume, and `degraded` absent is defined to mean "trustworthy". Rebuilding the result
  // field-by-field without it makes the type assert that a fan-out behind a dead TEI was fine.
  describe('degraded merging', () => {
    const degraded = (hits: SearchHit[], reason: DegradedReason): SearchResult => ({
      ...result(hits),
      degraded: { reason },
    })

    it('reports degradation when ANY sub-search reported it', async () => {
      const r = await multiQuerySearch(
        async (q) =>
          q === 'alpha' ? degraded([hit('doc2', 'y', 0.4)], 'embedder-unavailable') : result([]),
        'alpha? beta',
        5,
      )
      // The merged hit list is the UNION of the sub-searches, so one unreachable leg makes every
      // absence in that union unexplainable. "All must be degraded" would call this trustworthy.
      expect(r.degraded).toEqual({ reason: 'embedder-unavailable' })
    })

    it('picks the most severe reason when the sub-searches disagree', async () => {
      const byQuery: Record<string, SearchResult> = {
        'alpha? beta': degraded([], 'reranker-unavailable'),
        alpha: degraded([], 'index-empty'),
        beta: degraded([], 'embedder-unavailable'),
      }
      const r = await multiQuerySearch(async (q) => byQuery[q] ?? result([]), 'alpha? beta', 5)
      // DEGRADED_REASONS order, not first-variant-wins and not last-writer-wins.
      expect(r.degraded).toEqual({ reason: 'embedder-unavailable' })
    })

    it('stays silent when every sub-search was trustworthy', async () => {
      const r = await multiQuerySearch(
        async () => result([hit('doc1', 'x', 0.5)]),
        'alpha? beta',
        5,
      )
      expect(r.degraded).toBeUndefined()
      expect('degraded' in r).toBe(false)
    })
  })
})

describe('worstDegraded', () => {
  it('is undefined only when nothing reported anything', () => {
    expect(worstDegraded([])).toBeUndefined()
    expect(worstDegraded([undefined, undefined])).toBeUndefined()
  })

  it('orders by DEGRADED_REASONS, not by argument order', () => {
    expect(
      worstDegraded([
        { reason: 'reranker-unavailable' },
        { reason: 'grants-unavailable' },
        { reason: 'index-empty' },
      ]),
    ).toEqual({ reason: 'index-empty' })
    expect(worstDegraded([{ reason: 'index-empty' }, { reason: 'reranker-unavailable' }])).toEqual({
      reason: 'index-empty',
    })
  })

  // The adjacent class to "holds within one call, breaks on the second": holds for every input we
  // HAPPEN to pass today. `DEGRADED_REASONS.find(r => live.has(r))` returned `undefined` for a reason
  // outside the enum — and `undefined` is defined here to mean "this result is trustworthy". So a
  // caveat the function could not name became "nothing was wrong": silently discarding what you cannot
  // name, in the under-reporting direction, i.e. §6.1's failure mode reached through §6.1's own guard.
  // Unreachable from today's call sites, all of which pass enum members — but the enum is a compile-
  // time fact, and a cast is exactly how the original `degraded` bug got past tsc in the first place.
  // The rule (and the frontend twin `worseReason`'s): rank an unknown reason LAST, never drop it.
  const unknown = 'vector-store-unreachable' as DegradedReason

  it('never drops a reason it cannot name — an unnameable caveat is still a caveat', () => {
    expect(worstDegraded([{ reason: unknown }])).toEqual({ reason: unknown })
    expect(worstDegraded([undefined, { reason: unknown }, undefined])).toEqual({ reason: unknown })
  })

  it('ranks an unknown reason last, so it cannot displace one we can explain', () => {
    expect(worstDegraded([{ reason: unknown }, { reason: 'reranker-unavailable' }])).toEqual({
      reason: 'reranker-unavailable',
    })
    expect(worstDegraded([{ reason: 'embedder-unavailable' }, { reason: unknown }])).toEqual({
      reason: 'embedder-unavailable',
    })
  })

  it('breaks a tie between two unnameable reasons deterministically (first wins)', () => {
    const other = 'grants-stale' as DegradedReason
    expect(worstDegraded([{ reason: unknown }, { reason: other }])).toEqual({ reason: unknown })
    expect(worstDegraded([{ reason: other }, { reason: unknown }])).toEqual({ reason: other })
  })

  it('lists every reason the enum has, so a new one cannot be added without ranking it', () => {
    expect([...DEGRADED_REASONS]).toEqual([
      'embedder-unavailable',
      'index-empty',
      'grants-unavailable',
      'reranker-unavailable',
      'not-observed',
    ])
  })
})
