import { alignScores, applyRerank, identityReranker, rerankCandidates } from './reranker'
import type { Reranker } from './reranker'
import type { ScoredCandidate } from './kb-store'
import type { SearchHit } from './kb-shape'

const hit = (citation: string, score = 0): SearchHit => ({
  title: citation,
  source: 'gitlab',
  score,
  citation,
  snippet: `snippet for ${citation}`,
  via: { source: 'gitlab', documentId: citation, anchor: '', url: '' },
})

describe('alignScores', () => {
  it('projects rows (in any order) onto a scores array parallel to the inputs', () => {
    expect(
      alignScores(
        [
          { index: 2, score: 0.9 },
          { index: 0, score: 0.1 },
          { index: 1, score: 0.5 },
        ],
        3,
      ),
    ).toEqual([0.1, 0.5, 0.9])
  })
  it('throws when row count != inputs', () => {
    expect(() => alignScores([{ index: 0, score: 1 }], 2)).toThrow()
  })
  it('throws on an out-of-range index', () => {
    expect(() =>
      alignScores(
        [
          { index: 0, score: 1 },
          { index: 5, score: 1 },
        ],
        2,
      ),
    ).toThrow()
  })
  it('throws on a duplicate index', () => {
    expect(() =>
      alignScores(
        [
          { index: 0, score: 1 },
          { index: 0, score: 1 },
        ],
        2,
      ),
    ).toThrow()
  })
  it('throws on a non-finite score', () => {
    expect(() =>
      alignScores(
        [
          { index: 0, score: NaN },
          { index: 1, score: 1 },
        ],
        2,
      ),
    ).toThrow()
  })
})

describe('applyRerank', () => {
  it('reorders by score desc, rewrites SearchHit.score, and cuts to topK', () => {
    const hits = [hit('a'), hit('b'), hit('c')]
    const out = applyRerank(hits, [0.2, 0.9, 0.5], 2)
    expect(out.map((h) => h.citation)).toEqual(['b', 'c'])
    expect(out.map((h) => h.score)).toEqual([0.9, 0.5])
  })
  it('breaks score ties deterministically by citation', () => {
    const hits = [hit('z'), hit('a')]
    const out = applyRerank(hits, [0.5, 0.5], 2)
    expect(out.map((h) => h.citation)).toEqual(['a', 'z'])
  })
  it('returns all hits when topK exceeds the list length', () => {
    expect(applyRerank([hit('a'), hit('b')], [0.1, 0.2], 8).map((h) => h.citation)).toEqual([
      'b',
      'a',
    ])
  })
  it('returns [] for topK <= 0', () => {
    expect(applyRerank([hit('a')], [0.1], 0)).toEqual([])
  })
  it('is stable when both score and citation are equal (comparator returns 0)', () => {
    const a = { ...hit('dup'), title: 'first' }
    const b = { ...hit('dup'), title: 'second' }
    const out = applyRerank([a, b], [0.5, 0.5], 5)
    expect(out.map((h) => h.title)).toEqual(['first', 'second'])
  })
})

describe('identityReranker', () => {
  it('keeps the incoming order and cuts to topK', async () => {
    const hits = [hit('a'), hit('b'), hit('c')]
    expect((await identityReranker.rerank('q', hits, 2)).map((h) => h.citation)).toEqual(['a', 'b'])
  })
})

function candidate(citation: string, text: string, score: number): ScoredCandidate {
  return {
    hit: {
      title: citation,
      source: 'confluence',
      score,
      citation,
      snippet: text.slice(0, 10),
      contentLength: text.length,
      via: { source: 'confluence', documentId: citation, anchor: 'a', url: 'u' },
    },
    text,
  }
}

describe('rerankCandidates', () => {
  it('sends the FULL text to the reranker, never the snippet', async () => {
    const seen: string[] = []
    const spy: Reranker = {
      rerank: async (_q, hits, topK) => {
        seen.push(...hits.map((h) => h.snippet))
        return hits.slice(0, topK)
      },
    }
    const long = 'q'.repeat(900)
    await rerankCandidates(spy, 'sepa', [candidate('c1', long, 0.1)], 1)
    expect(seen[0]).toBe(long) // not the snippet, which DEFAULT_SNIPPET_MAX cut to 500
  })

  it('returns the ORIGINAL hits (snippet intact) reordered by the reranker', async () => {
    const reorder: Reranker = {
      rerank: async (_q, hits, topK) => [...hits].reverse().slice(0, topK),
    }
    const out = await rerankCandidates(
      reorder,
      'sepa',
      [candidate('a', 'aaa', 0.9), candidate('b', 'bbb', 0.1)],
      2,
    )
    expect(out.map((h) => h.citation)).toEqual(['b', 'a'])
    // What leaves the gateway is the original hit, never the full text fed to the reranker.
    expect(out[0].snippet).toBe('bbb')
  })

  it('keeps the reranker score but every other field from the original hit', async () => {
    const rescore: Reranker = {
      rerank: async (_q, hits) => hits.map((h) => ({ ...h, score: 4.25 })),
    }
    const long = 'z'.repeat(900)
    const out = await rerankCandidates(rescore, 'q', [candidate('c1', long, 0.1)], 1)
    expect(out[0].score).toBe(4.25)
    expect(out[0].snippet).toBe(long.slice(0, 10))
    expect(out[0].contentLength).toBe(900)
    expect(out[0].citation).toBe('c1')
  })

  it('cuts to topK', async () => {
    const out = await rerankCandidates(
      identityReranker,
      'q',
      [candidate('a', 'a', 1), candidate('b', 'b', 1)],
      1,
    )
    expect(out).toHaveLength(1)
  })

  // The topK cut has to be rerankCandidates' own, not the reranker's: identityReranker and applyRerank
  // both slice, so a test that only uses them cannot tell whether anything here enforces the limit.
  // A Reranker that ignores topK must not be able to push more than `limit` hits out to the gateway.
  it('cuts to topK even when the reranker ignores it', async () => {
    const overReturns: Reranker = { rerank: async (_q, hits) => hits }
    const out = await rerankCandidates(
      overReturns,
      'q',
      [candidate('a', 'aaa', 3), candidate('b', 'bbb', 2), candidate('c', 'ccc', 1)],
      2,
    )
    expect(out.map((h) => h.citation)).toEqual(['a', 'b'])
  })

  it('returns [] for topK <= 0 even when the reranker returns hits', async () => {
    const overReturns: Reranker = { rerank: async (_q, hits) => hits }
    expect(await rerankCandidates(overReturns, 'q', [candidate('a', 'aaa', 1)], 0)).toEqual([])
  })

  it('returns [] for no candidates without calling the reranker', async () => {
    let called = false
    const spy: Reranker = {
      rerank: async (_q, hits, topK) => {
        called = true
        return hits.slice(0, topK)
      },
    }
    expect(await rerankCandidates(spy, 'q', [], 5)).toEqual([])
    expect(called).toBe(false)
  })

  // boundChunkSize splits an oversized section into several chunks that all keep the SAME anchor, and
  // toHit's citation is `source://doc#anchor` with no ordinal — so two candidates in ONE search can
  // legitimately share a citation. Round-tripping by citation alone would collapse them onto one hit.
  it('round-trips each candidate to its own hit even when two share a citation', async () => {
    const out = await rerankCandidates(
      identityReranker,
      'q',
      [candidate('dup', 'alpha text', 0.9), candidate('dup', 'beta text!', 0.1)],
      2,
    )
    expect(out.map((h) => h.snippet)).toEqual(['alpha text', 'beta text!'])
  })

  // …and once there are TEN of those siblings, the synthetic key's index is compared as a STRING by
  // applyRerank's tie-break, so `10` sorts between `1` and `2`. The tie-break exists to make the order
  // deterministic; a decimal index makes it deterministically WRONG — the reader gets a section whose
  // chunks are out of order, and so does the answer generator, with nothing to say anything moved.
  // The reranker here is TeiReranker's own shape (applyRerank over aligned scores), not a stand-in:
  // an all-equal score row is exactly what a cross-encoder returns for near-identical sibling chunks.
  it('keeps sibling order under a score tie when a citation has ten or more chunks', async () => {
    const tied: Reranker = {
      rerank: async (_q, hits, topK) =>
        applyRerank(
          hits,
          hits.map(() => 0.5),
          topK,
        ),
    }
    const siblings = Array.from({ length: 11 }, (_, i) => candidate('dup', `chunk ${i} text`, 1))
    const out = await rerankCandidates(tied, 'q', siblings, siblings.length)
    expect(out.map((h) => h.snippet)).toEqual(siblings.map((c) => c.hit.snippet))
  })

  it('throws (never leaks the full text) when the reranker returns a hit it was not given', async () => {
    const rogue: Reranker = { rerank: async () => [hit('invented')] }
    await expect(
      rerankCandidates(rogue, 'q', [candidate('c1', 'x'.repeat(900), 1)], 1),
    ).rejects.toThrow(/rerank/i)
  })
})
