import { describe, expect, it } from 'vitest'
import { composeAnswer } from './assistant'
import type { SearchHit } from './contract'

function hit(documentId: string, anchor: string, title: string, score: number): SearchHit {
  return {
    ref: { documentId, anchor },
    source: 'confluence',
    title,
    snippet: `snippet for ${anchor}`,
    score,
  }
}

describe('assistant grounding (RAG over the contract)', () => {
  it('cites nothing and invents nothing when there are no retrieved chunks', () => {
    const answer = composeAnswer('how do refunds work?', [])
    expect(answer.citations).toEqual([])
    expect(answer.text).toContain('couldn')
  })

  it('cites only retrieved chunks (every citation is a real, resolvable ref)', () => {
    const chunks = [
      hit('confluence:billing/sepa', 'Nightly run', 'SEPA mandate export', 3),
      hit('confluence:finance/rechnung', 'Abrechnung', 'Invoice run', 2),
    ]
    const answer = composeAnswer('how is sepa exported?', chunks)
    expect(answer.citations.length).toBeGreaterThan(0)
    const refs = new Set(chunks.map((c) => `${c.ref.documentId}#${c.ref.anchor}`))
    for (const c of answer.citations) {
      expect(refs.has(`${c.documentId}#${c.anchor}`)).toBe(true)
    }
  })

  it('caps the number of citations and draws the answer from the top hit', () => {
    const chunks = Array.from({ length: 6 }, (_, i) =>
      hit(`doc:${i}`, `Heading ${i}`, `Title ${i}`, 6 - i),
    )
    const answer = composeAnswer('q', chunks)
    expect(answer.citations.length).toBeLessThanOrEqual(3)
    expect(answer.text).toContain('snippet for Heading 0')
  })

  it('cites a section once even when several hits point at it', () => {
    const a = composeAnswer('invoice', [
      hit('doc:a', 'Run', 'Invoice run', 3),
      hit('doc:a', 'Run', 'Invoice run', 2),
      hit('doc:b', 'Run', 'Other', 1),
    ])
    expect(a.citations.map((c) => `${c.documentId}#${c.anchor}`)).toEqual([
      'doc:a#Run',
      'doc:b#Run',
    ])
    expect(a.text).toContain('2 cited sources (Invoice run, Other)')
  })

  it('does not quote an empty question when there are hits', () => {
    const a = composeAnswer('   ', [hit('doc:a', 'Run', 'Invoice run', 3)])
    expect(a.text).toMatch(/^Based on the knowledge base, here is what I found:/)
    expect(a.text).not.toContain('""')
  })
})
