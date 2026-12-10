import { DEFAULT_SNIPPET_MAX, toHit } from './search-hit'
import type { KbChunk, KbDocument } from './kb-shape'

const doc: KbDocument = {
  id: 'confluence:billing/sepa',
  source: 'confluence',
  url: 'https://example.test/sepa',
  title: { de: '', en: 'SEPA', zh: '' },
  sourceLang: 'en',
  contentHash: 'h',
  sourceLastModified: '2026-08-01T00:00:00Z',
  ingestedAt: '2026-08-02T00:00:00Z',
  tombstoned: false,
  chunks: [],
}

function chunk(content: string, anchor = 'Export'): KbChunk {
  return {
    id: `${doc.id}#0`,
    documentId: doc.id,
    anchor,
    ordinal: 0,
    content,
    tokens: [],
    embedding: [],
  }
}

describe('toHit snippet', () => {
  it('reports the original content length even when the snippet is cut', () => {
    const long = 'x'.repeat(900)
    const hit = toHit(chunk(long), doc, 0.5)
    expect(hit.contentLength).toBe(900)
    expect(hit.snippet).toHaveLength(DEFAULT_SNIPPET_MAX)
    expect(hit.snippet.endsWith('…')).toBe(true)
  })

  it('defaults to 500 characters, not the old hardwired 140', () => {
    expect(DEFAULT_SNIPPET_MAX).toBe(500)
    expect(toHit(chunk('y'.repeat(300)), doc, 0.5).snippet).toHaveLength(300)
  })

  it('honours an explicit snippet budget', () => {
    const hit = toHit(chunk('z'.repeat(400)), doc, 0.5, 50)
    expect(hit.snippet).toHaveLength(50)
    expect(hit.contentLength).toBe(400)
  })

  it('measures contentLength on the normalized one-line form, so it matches the snippet scale', () => {
    const hit = toHit(chunk('a  \n\n  b'), doc, 0.5)
    expect(hit.snippet).toBe('a b')
    expect(hit.contentLength).toBe(3)
  })
})

describe('toHit citation anchor', () => {
  it('keeps the ASCII slug it always produced', () => {
    expect(toHit(chunk('c', 'Export#Nightly run'), doc, 0.5).citation).toBe(
      'confluence://billing/sepa#export-nightly-run',
    )
  })

  it('keeps non-ASCII letters instead of dropping them', () => {
    // 'Übersicht' used to slug to 'bersicht', which names no heading in the source system — a
    // click-through that quietly lands nowhere, which is worse than an obvious error.
    expect(toHit(chunk('c', '\u00dcbersicht'), doc, 0.5).citation).toBe(
      'confluence://billing/sepa#\u00fcbersicht',
    )
    expect(toHit(chunk('c', '\u5bfc\u51fa'), doc, 0.5).citation).toBe(
      'confluence://billing/sepa#\u5bfc\u51fa',
    )
  })

  it('never ends the citation in a bare # for a symbol-only anchor', () => {
    // A trailing '#' reads downstream as "no anchor at all", so a symbol-only heading lost its
    // provenance entirely. The percent-encoded raw anchor is at least non-empty and reversible.
    const citation = toHit(chunk('c', '+++'), doc, 0.5).citation
    expect(citation).toBe('confluence://billing/sepa#%2B%2B%2B')
    expect(citation.endsWith('#')).toBe(false)
  })

  it('still trims separator runs at both ends', () => {
    expect(toHit(chunk('c', '(intro)'), doc, 0.5).citation).toBe('confluence://billing/sepa#intro')
  })
})

// L-0157 on the pgvector path: the hit's document has `chunks: []`, so the citation can only be as
// unique as the stored anchor. Anchors the ingest made unique give distinct citations.
describe('toHit citation of disambiguated anchors', () => {
  it('gives sections of a repeated heading distinct citations', () => {
    const citations = ['Run', 'Run-1', 'Run-2'].map((a) => toHit(chunk('x', a), doc, 1).citation)
    expect(new Set(citations).size).toBe(3)
    expect(citations[1]).toBe('confluence://billing/sepa#run-1')
  })
})
