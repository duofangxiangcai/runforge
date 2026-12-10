import type { TextGenerationService } from '../../textgen/textgen.service'
import type { DocReviewRequest, Draft } from '../../kb/write/write-shapes'
import { DocReviewAgent, NO_MODEL_DETAIL, REVIEW_CALL_BUDGET } from './doc-review.agent'

const draft: Draft = {
  chain: 'c',
  id: 'd',
  wiki: 'w',
  base: 'b',
  patch: '',
  files: [{ path: 'one.md', kind: 'added', addedLines: 2, removedLines: 0 }],
  pages: [{ path: 'one.md', content: 'plain text' }],
  rounds: 0,
  reviewRounds: 0,
  class: { kind: 'free' },
  checks: [],
  capped: false,
  createdAt: '2026-09-11T00:00:00.000Z',
}

const request: DocReviewRequest = { draft }

const textgen = (over: Partial<TextGenerationService>): TextGenerationService =>
  ({
    available: () => true,
    generate: async () => '{"verdict":"approved"}',
    ...over,
  }) as TextGenerationService

describe('DocReviewAgent', () => {
  it('approves when the model approves', async () => {
    const agent = new DocReviewAgent(textgen({}))
    await expect(agent.review(request)).resolves.toEqual({ kind: 'approved' })
  })

  it('refuses by name when no model is bound, and marks it as an outage rather than a reading', async () => {
    // `outage` is new here, and the old expectation is what it corrects: without it the refusal
    // was shaped exactly like a judgement about the draft, and the documentation agent's repair
    // loop handed a missing setting to the model as the reviewer's reasons for rejecting the page.
    const agent = new DocReviewAgent(textgen({ available: () => false }))
    await expect(agent.review(request)).resolves.toEqual({
      kind: 'refused',
      detail: NO_MODEL_DETAIL,
      outage: true,
    })
  })

  it('names the setting an operator has to bind', () => {
    expect(NO_MODEL_DETAIL).toContain('no model')
  })

  it('refuses an answer it cannot read, rather than approving it', async () => {
    const agent = new DocReviewAgent(textgen({ generate: async () => 'looks fine' }))
    const verdict = await agent.review(request)
    expect(verdict.kind).toBe('refused')
  })

  it('refuses a model answer it cannot read as a READING, not as an outage', async () => {
    // The other side of the flag, and the one that keeps it meaningful: an answer the harness
    // cannot parse came out of a reviewer that ran, so it is not a deployment fault and a repair
    // round is worth spending on it. A flag set on every refusal would say nothing.
    const agent = new DocReviewAgent(textgen({ generate: async () => 'looks fine' }))
    const verdict = await agent.review(request)
    expect(verdict.kind === 'refused' && verdict.outage).toBeUndefined()
  })

  it('gives the model call a budget of its own, so a page-sized review is not killed at 90s', async () => {
    // MEASURED: with no budget the call inherits the streamer's default, which is the answer
    // lane's 90 seconds, and a review of a two-page draft was killed by it and came back as a
    // refusal of the draft. The assertion is on the NUMBER as well as on the object, because a
    // budget that silently fell back to the default would still be an object here.
    const seen: unknown[] = []
    const agent = new DocReviewAgent(
      textgen({
        generate: async (...args: unknown[]) => {
          seen.push(...args)
          return '{"verdict":"approved"}'
        },
      }),
    )
    await agent.review(request)
    expect(seen[2]).toEqual({ purpose: 'textgen:doc-review', budget: REVIEW_CALL_BUDGET })
    expect(REVIEW_CALL_BUDGET.totalMs).toBeGreaterThan(90_000)
    // Silence is what a stuck call shows, and the ceiling only stops a runaway, so the pair has to
    // carry both numbers: a budget with no idle half would be a longer version of the same wait.
    expect(REVIEW_CALL_BUDGET.idleMs).toBeGreaterThan(0)
  })

  it('sends the system prompt and the rendered request, and nothing else', async () => {
    const seen: unknown[] = []
    let calls = 0
    let argCount = 0
    const agent = new DocReviewAgent(
      textgen({
        // `...args` rather than two named parameters: naming them would only ever see the two the
        // signature declares, which is exactly the "and nothing else" this test is supposed to
        // check and previously did not. Counting the actual arguments received is what catches a
        // caller that starts passing a third one.
        generate: async (...args: unknown[]) => {
          calls += 1
          argCount = args.length
          seen.push(...args)
          return '{"verdict":"approved"}'
        },
      }),
    )
    await agent.review(request)
    // Stateless, one call per review: nothing else in this file asserts that the agent calls the
    // model exactly once, so a regression to zero, or a retry loop calling it twice, would pass
    // silently without this.
    expect(calls).toBe(1)
    // THREE now, and the count changed because the call gained the budget above. What this case is
    // for is unchanged and is still asserted below: only the system prompt and the rendered request
    // are TEXT, so nothing about the caller reaches the model. The third argument is a pair of
    // timeouts the streamer reads and never sends, which is why it is checked for its shape here
    // rather than for its content.
    expect(argCount).toBe(3)
    expect(seen[0]).toContain('value per character')
    expect(seen[1]).toContain('one.md')
    expect(typeof seen[2]).toBe('object')
  })
})
