import { DOC_REVIEW, NO_DOC_REVIEW_DETAIL, UnavailableDocReview } from './doc-review.port'
import { decideWrite, renderRefusal } from './write-gate'
import type { DocReviewPort, DocReviewRequest, Draft } from './write-shapes'

function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    chain: 'chain-7',
    id: '4d1e0a9c8b7f6e5d',
    wiki: 'general-wiki',
    base: '1f0c8b7a6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f10',
    patch: '--- a/projects/sampleapp/notes.md\n+++ b/projects/sampleapp/notes.md\n',
    files: [
      { path: 'projects/sampleapp/notes.md', kind: 'modified', addedLines: 3, removedLines: 0 },
    ],
    pages: [{ path: 'projects/sampleapp/notes.md', content: 'Notes.\n' }],
    rounds: 0,
    reviewRounds: 0,
    class: { kind: 'free' },
    checks: [],
    capped: false,
    createdAt: '2026-09-09T10:00:00.000Z',
    ...overrides,
  }
}

describe('UnavailableDocReview', () => {
  it('refuses by name instead of throwing', async () => {
    const port: DocReviewPort = new UnavailableDocReview()
    await expect(port.review({ draft: draft() })).resolves.toEqual({
      kind: 'refused',
      detail: NO_DOC_REVIEW_DETAIL,
    })
  })

  it('names the package that provides the reviewer and the fact that nothing is bound', () => {
    expect(NO_DOC_REVIEW_DETAIL).toContain('WP-40.6')
    expect(NO_DOC_REVIEW_DETAIL).toMatch(/bound|binding|configured/)
  })

  // The one property that matters, so it is asserted over drafts that differ in every field a
  // reviewer might look at: a port that approved anything it did not understand would turn this
  // package into a gate that passes everything (plan section 5.2).
  it('never approves, whatever the draft looks like', async () => {
    const port = new UnavailableDocReview()
    const drafts = [
      draft(),
      draft({ patch: '', files: [], pages: [] }),
      draft({
        class: {
          kind: 'forced',
          reasons: [{ kind: 'removal', path: 'memory.md', removes: 'page' }],
        },
      }),
      draft({ capped: true, rounds: 10 }),
    ]
    for (const candidate of drafts) {
      const verdict = await port.review({ draft: candidate })
      expect(verdict.kind).toBe('refused')
    }
  })

  it('is addressed by a token whose description names the port, so a binding error is readable', () => {
    expect(typeof DOC_REVIEW).toBe('symbol')
    expect(DOC_REVIEW.description).toBe('DOC_REVIEW')
  })
})

describe('the unbound reviewer at the gate', () => {
  // This is the reason the port refuses rather than throws: a refusal is exactly the shape the gate
  // carries, so an unbound reviewer arrives as a named `review-refused` that the chain renders,
  // instead of as an exception at the route. `UnavailableConfigWriter`
  // (`harness/config-model/config-write.port.ts:41`) throws because its caller has no refusal
  // channel at all; this one does.
  it('turns into a review-refused decision and not an exception', async () => {
    const review = await new UnavailableDocReview().review({ draft: draft() })
    const decision = decideWrite({
      draft: draft(),
      review,
      humanConfirmed: true,
      hasGrant: true,
    })
    expect(decision).toEqual({
      kind: 'refused',
      refusal: { kind: 'review-refused', detail: NO_DOC_REVIEW_DETAIL },
    })
  })

  it('renders a message that names WP-40.6, so an operator knows what is missing', async () => {
    const review = await new UnavailableDocReview().review({ draft: draft() })
    const decision = decideWrite({ draft: draft(), review, humanConfirmed: true, hasGrant: true })
    expect(decision.kind).toBe('refused')
    if (decision.kind !== 'refused') return
    expect(renderRefusal(decision.refusal)).toContain('WP-40.6')
  })
})

describe('the review request', () => {
  it('carries the draft, and the caller signal is the prompt being there', async () => {
    const request: DocReviewRequest = { draft: draft(), userPrompt: 'drop the stale note' }
    const verdict = await new UnavailableDocReview().review(request)
    expect(verdict).toEqual({ kind: 'refused', detail: NO_DOC_REVIEW_DETAIL })
  })

  it('carries Station 6 material when there is no prompt', async () => {
    const request: DocReviewRequest = {
      draft: draft(),
      ticket: {
        ref: 'HD-1',
        details: 'the deploy step logged nothing',
        agreedSpecs: [],
        mergeRequestComments: [],
        implementationSummary: 'added the log line',
        commits: [{ hash: 'abc1234', repository: 'sampleapp-b2c-service' }],
      },
    }
    expect(request.userPrompt).toBeUndefined()
    await expect(new UnavailableDocReview().review(request)).resolves.toMatchObject({
      kind: 'refused',
    })
  })
})
