import { PURPOSES, declOf, purposeChain, REVIEW_MAX_TOKENS } from './purposes'

describe('purposes', () => {
  it('chains a tiered id down to the wildcard, without a group for ungrouped purposes', () => {
    expect(purposeChain('attempt-agent:opencode:strong')).toEqual([
      'attempt-agent:opencode:strong',
      'attempt-agent:opencode',
      'attempt-agent',
      '*',
    ])
  })

  it('puts the group before the wildcard', () => {
    expect(purposeChain('kb-answer').slice(-2)).toEqual(['group:backend-text', '*'])
    expect(purposeChain('inner-review:opencode')).toEqual([
      'inner-review:opencode',
      'inner-review',
      'group:review-lanes',
      '*',
    ])
  })

  it('has unique ids', () => {
    const ids = PURPOSES.map((p) => p.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('charges the attempt only for the author-token purposes', () => {
    const charging = PURPOSES.filter((p) => p.chargesAttempt).map((p) => p.id)
    expect(charging.length).toBeGreaterThan(0)
    for (const id of charging) {
      expect(id.startsWith('attempt-agent:') || id.startsWith('inner-review:')).toBe(true)
    }
  })

  it('carries the review limit on inner-review', () => {
    expect(declOf('inner-review')?.reviewMaxTokens).toBe(32_000_000)
    expect(REVIEW_MAX_TOKENS).toBe(32_000_000)
  })

  it('marks exactly the four slice-2 purposes as env-routed', () => {
    expect(
      PURPOSES.filter((p) => p.envRoutedUntilSlice2)
        .map((p) => p.id)
        .sort(),
    ).toEqual(['advisors', 'eval-judge', 'ocr-review', 'outer-review'])
  })

  it('walks the tier suffix to the declaration', () => {
    expect(declOf('attempt-agent:claude-code:x')?.id).toBe('attempt-agent:claude-code')
    expect(declOf('nope')).toBeUndefined()
  })

  it('declares the ticket investigator on the anthropic wire with tools', () => {
    expect(declOf('agent:ticket-investigator')).toMatchObject({
      wire: 'anthropic',
      tools: true,
      class: 'batch',
    })
  })
})
