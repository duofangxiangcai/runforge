// The doc-review half of the write gate (`write-gate.service.ts`): whether a draft keeps the verdict
// it already carries, the bounded loop that asks the reviewer, and what a reviewer that threw
// becomes. Plain functions over the service's own ports, which it hands in; nothing here is a
// provider of its own.
import { sanitizeAuditMessage } from '../../audit/audit-detail'
import { autoApprove } from '../../docs/review/auto-approve'
import type { ChainRecord, DraftStorePort } from './draft-store'
import {
  DOC_REVIEW_ROUND_CAP,
  type DocReviewPort,
  type CorpusPage,
  type DocReviewRequest,
  type Draft,
  type ReviewVerdict,
} from './write-shapes'
import { errorMessage } from '../../util/error-message'

// What a reviewer that THREW becomes. A throw is not an answer, so it cannot be one: it is an
// attempt that produced no approval, which is a refusal.
//
// The same reasoning as `harness/gate/completion-gate.ts`, where a runner that throws becomes a
// named failing gate rather than a rejection: the verdict channel is not an error channel. Here it
// also decides what the caller sees, and losing the draft is the worse of the two outcomes. The
// agent has produced a diff, the workspace holds it, and a reviewer that is down is a fact about
// this deployment rather than about the draft, so the draft comes back with a refusal that says
// what happened instead of the whole call failing.
//
// The message is SANITIZED, and that is not decoration either. It is written onto a stored draft,
// shown to the caller and carried into the log, while an arbitrary throw can carry anything: a
// token in a URL, an address an upstream service echoed back, a whole response body. So it goes
// through the audit path's own scrubber, the one `GovernanceService.govern` puts every thrown
// message through (`core/audit/audit-detail.ts`): the repository's single redactor, the email
// scrub and the length bound, rather than a fresh guess here at what is safe.
//
// **It is flagged as an OUTAGE, and the sentence alone was not enough.** The refusal is right and
// stays: a draft nobody read is not a draft anybody approved. But the detail is prose, and the two
// readers that act on this verdict act on the shape: `decideWrite` refuses either way, which is the
// safe direction, while the documentation agent's repair loop renders the detail to the author as
// the reviewer's reasons. MEASURED on 2026-09-16: a review killed by a timeout was handed to the
// next authoring round under "The doc-review agent read your last draft and refused it, for these
// reasons", so the model rewrote a page against a sentence that was never a reading of it.
function reviewFailure(err: unknown): ReviewVerdict {
  const { message } = sanitizeAuditMessage(errorMessage(err))
  return {
    kind: 'refused',
    outage: true,
    detail:
      message === ''
        ? 'the doc-review agent failed without saying anything, so this draft has not been read'
        : `the doc-review agent failed rather than answering: ${message}`,
  }
}

// Whether a verdict is the reviewer's reading of the draft, or the record of it never having read
// one (`write-shapes.ts`'s `ReviewVerdict`). One reader for the question, so "was this a judgement"
// has a single answer on this seam.
const isOutage = (review: ReviewVerdict): boolean =>
  review.kind === 'refused' && review.outage === true

// The verdict this draft is to carry: the one it already has, or a reading.
//
// **THE HOLE THIS CLOSES, and it made the cap of two attempts decorative.** A draft id is the
// content hash over `(wiki, base, patch)`, so a feedback round on byte-identical material
// produces the SAME id, and `put` overwrites `byId` under it (`draft-store.ts`). While every
// `draft` call reviewed unconditionally, such a round bought a third reading of one content and
// the new verdict replaced the one the caller had already been shown. Repeated to a default
// chain's ten rounds that is up to 22 readings of one draft, and the first approval among them
// wins: precisely the loop that keeps asking until it hears what it wants, which the cap is
// there to prevent, and it also broke the promise `authorize` relies on, that a stored verdict
// cannot change under the caller (`decideAuthorization` reads it back rather than asking again).
//
// It asks whether the stored draft carries a VERDICT rather than whether a draft exists, and
// that distinction is the whole of the second branch: a draft with `reviewRounds: 0` was skipped
// because a mechanical check found something (`reviewDraft` below), the corpus can have moved
// since, so the checks may now be clean and the reviewer is owed the reading it never got.
//
// The feedback ROUND is spent either way and is not what this saves: that is the chain's budget
// of `UC-KNOW-30`, counted in the service's `draft`, and the review attempts belong to the draft.
//
// **An OUTAGE is not reused, and that is not a hole in the paragraph above.** What the reuse
// protects is a verdict somebody GAVE about this content, so that a caller cannot keep asking
// until it hears the answer it wants; a verdict flagged `outage` is the record of a reviewer that
// read nothing at all (`write-shapes.ts`'s `ReviewVerdict`), so there is no reading to replace
// and nothing to fish for. Reused, it would freeze a minute of downtime onto the draft for the
// life of the chain: every later round would answer out of the store, the reviewer would never be
// asked again, and the draft could never be authorized however healthy the deployment had become.
export async function reviewOf(
  // The service's own fields, handed over as they are: the store the verdict is reused from, the
  // reviewer port, and the feedback rounds this process holds per chain.
  deps: {
    drafts: DraftStorePort
    review: DocReviewPort
    feedbackRounds: ReadonlyMap<string, string[]>
    lowerLayers: readonly CorpusPage[]
  },
  draft: Draft,
  chain: ChainRecord,
): Promise<{ reviewRounds: number; review?: ReviewVerdict }> {
  const held = await deps.drafts.get(draft.chain, draft.id)
  if (held?.review !== undefined && !isOutage(held.review)) {
    return { reviewRounds: held.reviewRounds, review: held.review }
  }
  // The rounds of feedback the chain has spent, so the reviewer judges the draft against the
  // request AS IT NOW STANDS rather than against the sentence the chain was opened with. The
  // prompt stays the caller signal and is unchanged by them (`write-shapes.ts`'s
  // `DocReviewRequest`).
  const rounds = deps.feedbackRounds.get(draft.chain) ?? []
  return reviewDraft(deps.review, {
    draft,
    ...(chain.userPrompt === undefined ? {} : { userPrompt: chain.userPrompt }),
    // Station 6's input set, from the chain record and from nowhere else: the oracle the reviewer
    // judges removals against is the one the chain was opened with, not one a later caller hands
    // in. Spread for the prompt's reason, so a chain without one carries no key.
    ...(chain.ticket === undefined ? {} : { ticket: chain.ticket }),
    // Read-only context from the corpus the gate already read; absent when it holds none.
    ...(deps.lowerLayers.length === 0 ? {} : { lowerLayers: deps.lowerLayers }),
    // Spread rather than assigned, the way the prompt is: a chain nobody has given feedback on
    // carries no key at all, so the request a first draft produces is the one it always was.
    // Copied, because the map keeps the list and a reviewer is handed no handle on it.
    ...(rounds.length === 0 ? {} : { feedback: [...rounds] }),
  })
}

// The doc-review loop of plan decision 4: at most `DOC_REVIEW_ROUND_CAP` attempts on ONE draft,
// stopping at the first approval, and the count of what it spent.
//
// The cap resets per draft rather than per chain, which is what `write-shapes.ts` records the
// number for: a revision is a new draft and gets its own two attempts, while the chain's own
// budget is the feedback cap and is counted somewhere else entirely.
//
// Asking the SAME draft twice is deliberate and is the whole shape of the loop as the corpus
// describes it: the harness does not edit the draft between attempts, since authoring is the
// agent's (plan 5.1 point 1). A second attempt is worth having anyway, because the reviewer is a
// model call and a model call fails in ways that a repeat answers: a timeout, a truncated
// response, a transport error. What it must not become is a loop that keeps asking until it
// hears what it wants, and the cap alone does NOT prevent that: it bounds one entry into this
// function, while a caller sending feedback that changes nothing enters it again. The two halves
// together are what bound the readings of one content, this cap and the reuse of a stored
// verdict in `reviewOf` above.
async function reviewDraft(
  reviewer: DocReviewPort,
  request: DocReviewRequest,
): Promise<{ reviewRounds: number; review?: ReviewVerdict }> {
  // The reviewer is not asked at all when a mechanical check already found something. "A check
  // that code can run never goes to an agent"
  // (know-knowledge-and-context-architecture.md:810), and the gate refuses such a draft one step
  // before the review anyway, so asking would spend a model call to learn nothing that could
  // change the outcome. That draft carries `reviewRounds: 0` and no verdict, which is the one
  // state in which the field is absent (`write-shapes.ts`).
  if (request.draft.checks.length > 0) {
    return { reviewRounds: 0 }
  }

  // `UC-DOCGL-3`: the two cases the harness settles itself. `reviewRounds` stays 0 because no
  // review ran, and the verdict is present, which is the one combination `reviewRounds: 0` did not
  // previously produce — the field's doc comment in `write-shapes.ts` is updated to say so.
  const settled = autoApprove(request)
  if (settled !== null) return { reviewRounds: 0, review: settled }

  // The first attempt is unconditional and the loop is the RETRY, so there is no arrangement of
  // the cap that produces a draft with a `reviewRounds` above zero and no verdict on it. Written
  // this way rather than as a counted loop for exactly that: a `for` over the cap would need a
  // fallback verdict for the case where it never ran, and that fallback is a verdict nobody
  // gave.
  let review = await askReviewer(reviewer, request)
  let reviewRounds = 1
  while (review.kind === 'refused' && reviewRounds < DOC_REVIEW_ROUND_CAP) {
    review = await askReviewer(reviewer, request)
    reviewRounds += 1
  }
  return { reviewRounds, review }
}

// One attempt. A throw becomes the refusal it amounts to and never leaves this function, for the
// reasons `reviewFailure` states.
async function askReviewer(
  reviewer: DocReviewPort,
  request: DocReviewRequest,
): Promise<ReviewVerdict> {
  try {
    return await reviewer.review(request)
  } catch (err) {
    return reviewFailure(err)
  }
}
