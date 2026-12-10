import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFetchKnowledgeBase } from './fetchProvider'

// `GET /api/kb/search` returns the backend `SearchResult` unprojected, `degraded` included
// (kb.controller.ts). This provider rebuilds the shape field-by-field, which is exactly how the signal
// got dropped — the same defect the backend already had once, in multi-query.ts.

function respondWith(body: unknown) {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () => JSON.stringify(body),
  }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const HIT = {
  via: { documentId: 'doc-1', anchor: 'Export#Nightly run' },
  source: 'confluence',
  title: 'Export',
  snippet: 'nightly',
  score: 0.7,
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('fetchProvider.search — the degraded caveat', () => {
  it('carries the caveat the BFF sent, so the reader can be told the index was not fully read', async () => {
    respondWith({ hits: [], asOf: '2026-08-04T00:00:00.000Z', degraded: { reason: 'index-empty' } })
    const kb = createFetchKnowledgeBase(() => 't')

    const result = await kb.search('sepa')

    // Zero hits AND a caveat: without the caveat this renders as "No matching sections", which is a
    // claim about the knowledge base that this search never established (design 2026-08-04 §6.1).
    expect(result.chunks).toEqual([])
    expect(result.degraded).toEqual({ reason: 'index-empty' })
  })

  it('carries it on a non-empty result too — a partial list is untrustworthy, not just an empty one', async () => {
    respondWith({ hits: [HIT], degraded: { reason: 'embedder-unavailable' } })
    const kb = createFetchKnowledgeBase(() => null)

    const result = await kb.search('sepa')

    expect(result.degraded).toEqual({ reason: 'embedder-unavailable' })
    // …and the hits still map, so the caveat is not bought by breaking the mapping.
    expect(result.chunks).toEqual([
      {
        ref: { documentId: 'doc-1', anchor: 'Export#Nightly run' },
        source: 'confluence',
        title: 'Export',
        snippet: 'nightly',
        score: 0.7,
      },
    ])
  })

  it('carries a reason this build cannot name — refusing to pass one on is the bug being fixed', async () => {
    respondWith({ hits: [], degraded: { reason: 'quota-exhausted' } })
    const kb = createFetchKnowledgeBase(() => null)

    expect((await kb.search('sepa')).degraded).toEqual({ reason: 'quota-exhausted' })
  })

  it('leaves it undefined for a trustworthy search — absence must keep meaning "trustworthy"', async () => {
    respondWith({ hits: [HIT], asOf: '2026-08-04T00:00:00.000Z' })
    const kb = createFetchKnowledgeBase(() => null)

    expect((await kb.search('sepa')).degraded).toBeUndefined()
  })
})
