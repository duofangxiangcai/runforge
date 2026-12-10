import { realReviewCaseRunner, reviewCaseRunner } from './review-eval'

describe('reviewCaseRunner', () => {
  it('reports the verdict the reviewer gave', async () => {
    const run = reviewCaseRunner(() => '{"verdict":"refused","findings":["a qualifier is gone"]}')
    const report = await run({ pages: [{ path: 'a.md', content: 'text' }], patch: '-a qualifier' })
    expect(report).toMatchObject({ verdict: 'refused', autoApproved: false })
    expect(report.detail).toContain('a qualifier is gone')
  })

  // Corrected per task-15-corrections.md point 2: `pages: []` trips the FIRST auto-approval rule
  // ("nothing to modify") and never reaches the removals-only rule this test is named after. A
  // non-empty page list with a removals-only patch and a prompt is what actually exercises it.
  it('reports an auto-approval as one, so a case cannot pass by never being reviewed', async () => {
    const run = reviewCaseRunner(() => {
      throw new Error('the reviewer must not be asked for a removals-only draft with a prompt')
    })
    const report = await run({
      pages: [{ path: 'a.md', content: 'what is left after the removal' }],
      patch: '--- a/a.md\n+++ b/a.md\n-the stale note\n',
      userPrompt: 'drop the stale note',
    })
    expect(report).toMatchObject({ verdict: 'approved', autoApproved: true })
  })

  // The other auto-approval branch (`autoApprove`'s "nothing to modify" rule), kept as its own test
  // per task-15-corrections.md point 2 so both auto-approval branches are each proven by name.
  it('reports the nothing-to-modify auto-approval too', async () => {
    const run = reviewCaseRunner(() => {
      throw new Error('the reviewer must not be asked for a draft with nothing to modify')
    })
    await expect(run({ pages: [] })).resolves.toMatchObject({
      verdict: 'approved',
      autoApproved: true,
    })
  })

  it('shows the case input to the answer function, so a fake can answer per case', async () => {
    const run = reviewCaseRunner((input) =>
      input.pages[0].content.includes('seamless')
        ? '{"verdict":"refused","detail":"marketing"}'
        : '{"verdict":"approved"}',
    )
    await expect(run({ pages: [{ path: 'a.md', content: 'plain' }] })).resolves.toMatchObject({
      verdict: 'approved',
    })
  })
})

describe('realReviewCaseRunner', () => {
  const input = { pages: [{ path: 'a.md', content: 'x' }], patch: '+x' }

  it('asks the real reviewer and reports its verdict', async () => {
    const agent = {
      review: jest.fn(async () => ({
        kind: 'refused' as const,
        detail: 'restates',
      })),
    }
    await expect(realReviewCaseRunner(agent)(input)).resolves.toEqual({
      verdict: 'refused',
      detail: 'restates',
      autoApproved: false,
    })
    expect(agent.review).toHaveBeenCalledTimes(1)
  })

  it('throws on an outage instead of reporting it as a refusal', async () => {
    const agent = {
      review: async () => ({ kind: 'refused' as const, detail: 'no model', outage: true as const }),
    }
    await expect(realReviewCaseRunner(agent)(input)).rejects.toThrow(/no model.*outage/)
  })

  it('still lets autoApprove settle a draft without asking the reviewer', async () => {
    const agent = { review: jest.fn() }
    const out = await realReviewCaseRunner(agent)({
      pages: [{ path: 'a.md', content: 'x' }],
      patch: '--- a/a.md\n+++ b/a.md\n-x\n',
      userPrompt: 'remove it',
    })
    expect(out.autoApproved).toBe(true)
    expect(agent.review).not.toHaveBeenCalled()
  })
})
