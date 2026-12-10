import { MACHINE_CHECK_RULES, REVIEWER_LANES } from './draft-rules'
import { REVIEW_SYSTEM } from './review/review-prompt'

// `REVIEWER_LANES` restates `REVIEW_SYSTEM`'s lanes for the authors, and a lane missing from the
// restatement is a refusal the author was never shown. The count is the tripwire: one bullet per
// numbered lane, so a lane added to the reviewer alone turns this red.
describe('REVIEWER_LANES', () => {
  const bullets = REVIEWER_LANES.filter((line) => line.startsWith('- '))

  it('restates every numbered lane of the reviewer, one bullet each', () => {
    const lanes = REVIEW_SYSTEM.split('\n').filter((line) => /^\d+\. /.test(line))
    expect(lanes.length).toBeGreaterThan(0)
    expect(bullets).toHaveLength(lanes.length)
  })

  it('shows the author the correction-clause lane', () => {
    expect(bullets.some((line) => line.includes('correction clause'))).toBe(true)
  })

  it('bounds the rule lane to coding rules and conventions, exempting procedures', () => {
    const lane = REVIEWER_LANES.join('\n')
    expect(lane).toContain('coding rule or convention')
    expect(lane).toMatch(/procedure|instruction|runbook/)
  })
})

describe('MACHINE_CHECK_RULES', () => {
  // Every page is written in English (the reviewer's language lane), so a sentence-limit rule that
  // talks about "the language the page is written in" contradicts the rule two blocks down.
  it('does not suggest a page may be written in another language', () => {
    expect(MACHINE_CHECK_RULES.join('\n')).not.toContain('language the page is written in')
  })
})
