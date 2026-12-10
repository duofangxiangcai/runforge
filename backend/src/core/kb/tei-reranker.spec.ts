import { Logger } from '@nestjs/common'
import { TeiReranker } from './tei-reranker'
import type { SearchHit } from './kb-shape'

const hit = (citation: string): SearchHit => ({
  title: citation,
  source: 'gitlab',
  score: 0,
  citation,
  snippet: `snippet for ${citation}`,
  via: { source: 'gitlab', documentId: citation, anchor: '', url: '' },
})

const okJson = (rows: unknown) => ({ ok: true, status: 200, json: async () => rows })

describe('TeiReranker', () => {
  afterEach(() => {
    jest.restoreAllMocks()
    delete (global as { fetch?: unknown }).fetch
  })

  it('reorders hits by the TEI scores and cuts to topK', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      okJson([
        { index: 0, score: 0.2 },
        { index: 1, score: 0.9 },
        { index: 2, score: 0.5 },
      ]),
    )
    const out = await new TeiReranker('http://tei').rerank('q', [hit('a'), hit('b'), hit('c')], 2)
    expect(out.map((h) => h.citation)).toEqual(['b', 'c'])
    expect(out.map((h) => h.score)).toEqual([0.9, 0.5])
  })

  it('sends { query, texts: [...snippets] } with no e5-style prefix', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okJson([{ index: 0, score: 1 }]))
    global.fetch = fetchMock
    await new TeiReranker('http://tei').rerank('how do I bill?', [hit('a')], 1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://tei/rerank')
    expect(JSON.parse(init.body)).toEqual({ query: 'how do I bill?', texts: ['snippet for a'] })
  })

  it('returns [] without calling fetch when there are no candidates', async () => {
    const fetchMock = jest.fn()
    global.fetch = fetchMock
    expect(await new TeiReranker('http://tei').rerank('q', [], 5)).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('degrades to the original order + topK on a non-2xx response', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) })
    const out = await new TeiReranker('http://tei').rerank('q', [hit('a'), hit('b'), hit('c')], 2)
    expect(out.map((h) => h.citation)).toEqual(['a', 'b'])
  })

  it('degrades on a timeout and logs the same text the abort path always did', async () => {
    global.fetch = jest.fn(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        }),
    ) as unknown as typeof fetch
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    const out = await new TeiReranker('http://tei', 10).rerank('q', [hit('a'), hit('b')], 8)
    expect(out.map((h) => h.citation)).toEqual(['a', 'b'])
    expect(warn).toHaveBeenCalledWith(
      'TEI /rerank failed (This operation was aborted) — degrading to identity order',
    )
  })

  it('degrades to identity on a network error', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'))
    const out = await new TeiReranker('http://tei').rerank('q', [hit('a'), hit('b')], 8)
    expect(out.map((h) => h.citation)).toEqual(['a', 'b'])
  })

  it('degrades to identity on a malformed response (row count mismatch)', async () => {
    global.fetch = jest.fn().mockResolvedValue(okJson([{ index: 0, score: 1 }]))
    const out = await new TeiReranker('http://tei').rerank('q', [hit('a'), hit('b')], 2)
    expect(out.map((h) => h.citation)).toEqual(['a', 'b'])
  })

  // Every degradation above returns hits that look perfectly normal — the caller cannot tell a
  // cross-encoder ordering from the raw RRF one. This flag is the only way out (design §6.1).
  describe('lastRerankDegraded', () => {
    it('is false before anything has been reranked', () => {
      expect(new TeiReranker('http://tei').lastRerankDegraded()).toBe(false)
    })

    it('is false after a healthy rerank', async () => {
      global.fetch = jest.fn().mockResolvedValue(okJson([{ index: 0, score: 1 }]))
      const reranker = new TeiReranker('http://tei')
      await reranker.rerank('q', [hit('a')], 1)
      expect(reranker.lastRerankDegraded()).toBe(false)
    })

    it.each([
      ['a non-2xx response', { ok: false, status: 500, json: async () => ({}) }, false],
      ['a malformed body (row count mismatch)', okJson([{ index: 0, score: 1 }]), false],
      ['a network error', new Error('ECONNREFUSED'), true],
    ])('is true after %s', async (_label, outcome, rejects) => {
      global.fetch = rejects
        ? jest.fn().mockRejectedValue(outcome)
        : jest.fn().mockResolvedValue(outcome)
      const reranker = new TeiReranker('http://tei')
      await reranker.rerank('q', [hit('a'), hit('b')], 2)
      expect(reranker.lastRerankDegraded()).toBe(true)
    })

    it('clears once TEI recovers', async () => {
      let broken = true
      global.fetch = jest.fn(async () =>
        broken
          ? { ok: false, status: 500, json: async () => ({}) }
          : okJson([{ index: 0, score: 1 }]),
      ) as unknown as typeof fetch
      const reranker = new TeiReranker('http://tei')

      await reranker.rerank('q', [hit('a')], 1)
      expect(reranker.lastRerankDegraded()).toBe(true)
      broken = false
      await reranker.rerank('q', [hit('a')], 1)
      expect(reranker.lastRerankDegraded()).toBe(false)
    })

    it('an empty candidate list neither degrades nor clears — it says nothing about TEI', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'))
      const reranker = new TeiReranker('http://tei')
      await reranker.rerank('q', [hit('a')], 1)
      expect(reranker.lastRerankDegraded()).toBe(true)
      await reranker.rerank('q', [], 1)
      expect(reranker.lastRerankDegraded()).toBe(true)
    })
  })
})
