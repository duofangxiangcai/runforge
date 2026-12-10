import {
  KB_SEARCH_AUDIT_CITATION_MAX,
  KB_SEARCH_AUDIT_HITS,
  KB_SEARCH_AUDIT_QUERY_MAX,
  kbSearchAuditDetail,
} from './kb-search-audit'

describe('kbSearchAuditDetail', () => {
  it('keeps the query and the citation of each hit, in rank order', () => {
    expect(
      kbSearchAuditDetail(
        { q: 'counter reset' },
        { hits: [{ citation: 'confluence://a#x' }, { citation: 'confluence://b#y' }] },
      ),
    ).toEqual({ query: 'counter reset', hits: ['confluence://a#x', 'confluence://b#y'] })
  })

  // The row is durable and readable over HTTP, so the query passes the audit's own controls: the
  // repository's secret redactor, the email scrub, and a length bound.
  it('redacts a credential and an address in the query, and bounds its length', () => {
    const detail = kbSearchAuditDetail(
      { q: `why does glpat-abcdefghijklmnopqrst1234 fail for wang@example.com ${'x'.repeat(500)}` },
      { hits: [] },
    )
    expect(detail?.query).not.toContain('glpat-abcdefghijklmnopqrst1234')
    expect(detail?.query).not.toContain('wang@example.com')
    expect((detail?.query as string).length).toBeLessThanOrEqual(KB_SEARCH_AUDIT_QUERY_MAX)
  })

  it('keeps at most a bounded number of hits and skips a hit with no citation', () => {
    const hits = Array.from({ length: KB_SEARCH_AUDIT_HITS + 5 }, (_, i) => ({ citation: `c${i}` }))
    const detail = kbSearchAuditDetail({ q: 'q' }, { hits: [{ title: 'no citation' }, ...hits] })
    expect(detail?.hits).toHaveLength(KB_SEARCH_AUDIT_HITS)
    expect((detail?.hits as string[])[0]).toBe('c0')
  })

  // A citation is an identifier the forge or the store hands back, and nothing bounds its length
  // there: one long enough is a body of text on a durable row, twenty of them twenty bodies.
  it('bounds the length of each citation', () => {
    const detail = kbSearchAuditDetail(
      { q: 'q' },
      {
        hits: [{ citation: 'confluence://' + 'c'.repeat(5000) }, { citation: 'confluence://b#y' }],
      },
    )
    const hits = detail?.hits as string[]
    expect(hits[0].length).toBeLessThanOrEqual(KB_SEARCH_AUDIT_CITATION_MAX)
    expect(hits[0].startsWith('confluence://ccc')).toBe(true)
    expect(hits[1]).toBe('confluence://b#y')
  })

  // A reader of the row has to be able to tell a clipped record from a whole one: a cut query, a cut
  // citation and a cut hit list each set the flag, and a row nothing was cut from carries none.
  it('flags the row as truncated when the query, a citation or the hit list was cut', () => {
    const many = Array.from({ length: KB_SEARCH_AUDIT_HITS + 1 }, (_, i) => ({ citation: `c${i}` }))
    expect(kbSearchAuditDetail({ q: 'x'.repeat(500) }, { hits: [] })?.truncated).toBe(true)
    expect(
      kbSearchAuditDetail({ q: 'q' }, { hits: [{ citation: 'c'.repeat(5000) }] })?.truncated,
    ).toBe(true)
    expect(kbSearchAuditDetail({ q: 'q' }, { hits: many })?.truncated).toBe(true)
    expect(kbSearchAuditDetail({ q: 'q' }, { hits: [{ citation: 'c' }] })).not.toHaveProperty(
      'truncated',
    )
  })

  it('describes nothing when the result is not a search result', () => {
    expect(kbSearchAuditDetail({ q: 'q' }, null)).toBeUndefined()
    expect(kbSearchAuditDetail({ q: 'q' }, { hits: 'no' })).toBeUndefined()
  })
})
