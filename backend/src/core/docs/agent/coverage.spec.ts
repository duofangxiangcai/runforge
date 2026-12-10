import { DEGRADED_REASONS } from '../../kb/kb-shape'
import type { DegradedReason, SearchHit, SearchResult } from '../../kb/kb-shape'
import { coverageOf } from './coverage'

const hit = (documentId: string): SearchHit => ({
  title: 'The nightly run',
  source: 'gitlab',
  score: 0.9,
  citation: 'gitlab://export/nightly-run#top',
  snippet: 'The export runs at 02:00.',
  via: { source: 'gitlab', documentId, anchor: 'top', url: 'https://wiki.invalid/x' },
})

const result = (hits: SearchHit[], reason?: DegradedReason): SearchResult => ({
  query: 'the nightly export',
  asOf: '2026-09-11T00:00:00.000Z',
  indexVersion: 1,
  hits,
  reranked: false,
  degraded: reason === undefined ? undefined : { reason },
})

describe('coverageOf', () => {
  it('answers documented when the search found something', () => {
    expect(coverageOf(result([hit('wiki:w/a.md')]))).toBe('documented')
  })

  it('answers not-documented when nothing was found and nothing was degraded', () => {
    expect(coverageOf(result([]))).toBe('not-documented')
  })

  it('answers cannot-look when the search could not run', () => {
    expect(coverageOf(result([], 'embedder-unavailable'))).toBe('cannot-look')
  })

  it('answers cannot-look for every degradation the search can report', () => {
    for (const reason of DEGRADED_REASONS) {
      expect(coverageOf(result([], reason))).toBe('cannot-look')
    }
  })

  it('answers cannot-look even when a degraded search returned hits', () => {
    // The case a reader gets wrong. `SearchResult.degraded` says "this search is NOT trustworthy",
    // and the hits that came back are a subset of an unknown size: what is missing from the union
    // can no longer be told apart as "not written down" or "not read" (`kb-shape.ts`).
    expect(coverageOf(result([hit('wiki:w/a.md')], 'grants-unavailable'))).toBe('cannot-look')
  })

  it('reads nothing but the hits and the degradation', () => {
    // Neither the query nor the freshness nor the rerank flag changes the answer, which is what
    // keeps this a pure function of the one thing the corpus asks about.
    const clean = { ...result([]), reranked: true, asOf: '1999-01-01T00:00:00.000Z' }
    expect(coverageOf(clean)).toBe('not-documented')
  })
})
