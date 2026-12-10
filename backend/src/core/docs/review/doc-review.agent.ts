import { Inject, Injectable } from '@nestjs/common'
import type { CallBudget } from '../../textgen/textgen.service'
import {
  admittedTextGeneration,
  boundToRun,
  type TextGenerator,
} from '../../../runtime/agt/admitted-text-generation'
import { IN_PROCESS_AGENTS } from '../../../runtime/agt/in-process-agents'
import { REVIEW_SYSTEM, renderRequest } from './review-prompt'
import { readVerdict } from './review-verdict'
import type { DocReviewPort, DocReviewRequest, ReviewVerdict } from '../../kb/write/write-shapes'

// The doc-review agent (`WP-40.6`): the thing the write path's `DOC_REVIEW` token has been bound to
// a refusing stand-in for. One agent, two callers, and a fresh run every time — which is structural
// here rather than asserted, because a one-shot generate call holds no state between reviews and
// there is no agent object to reuse.
//
// It holds no filesystem and no credential. The text generation service's workspace-bound variant
// would let the model read the surrounding code with its own tools, which would serve "an addition
// the code already shows" directly; it is deliberately not used, because the write path's isolation
// argument — the drafting agent works in a fetch-only clone with no route to `origin` — would then
// have to be made a second time for a second actor.

export const NO_MODEL_DETAIL =
  'this deployment has no model bound, so no draft can be read and no draft is approved; the ' +
  'doc-review agent runs over the shared text generation seam, which needs either a local claude ' +
  'CLI or a configured API key'

// What ONE review may take, and it is named here because the alternative is the streamer's own
// default, which is the ANSWER LANE's 90 seconds (`claude-cli-streamer.ts`'s
// `DEFAULT_CLAUDE_CLI_TIMEOUTS`). That number is the budget of a person waiting for a sentence, and
// a review is not that job: the reviewer reads every page the draft leaves behind, the whole removal
// diff and the ticket material before it answers anything.
//
// MEASURED on 2026-09-16: a review of a two-page draft was killed at 90 seconds, the throw became a
// refusal on the draft, and the documentation agent handed that refusal to the next authoring round
// as the reviewer's reasons. The budget removes the cause; `ReviewVerdict.outage`
// (`kb/write/write-shapes.ts`) is what keeps the remaining failures from reading as a judgement.
//
// The two numbers are the documentation agent's own (`docs/agent/doc-agent.options.ts`'s
// `DEFAULT_MODEL_TIMEOUT_MS` and `DEFAULT_MODEL_IDLE_MS`) and they are written out here rather than
// imported: nothing in `docs/review` imports from `docs/agent`, the two are peers rather than one
// inside the other, and this reviewer also serves Station 6, which runs no documentation agent at
// all. What is shared is the ARGUMENT, and it is the same one: the ceiling is deliberately far out
// of the way because it stops a runaway rather than a long answer, and SILENCE is what a stuck call
// actually shows, since a healthy one streams within a second or two. The ceiling came down from
// twenty minutes to ten on 2026-09-18 with the agent's, off what the lane was measured to cost, and
// it has to move WITH it: a reviewer allowed to run longer than the round it belongs to would be
// killed by the caller instead, which is the outage this budget exists to prevent.
export const REVIEW_CALL_BUDGET: CallBudget = { totalMs: 600_000, idleMs: 120_000 }

@Injectable()
export class DocReviewAgent implements DocReviewPort {
  // UC-OPS-11: the agent's model calls go through the admission for its own register row. A refusal
  // throws the "model unavailable" exception, which `askReviewer` turns into a named refusal
  // carrying `outage`, the same as a model that is not there.
  constructor(
    @Inject(admittedTextGeneration(IN_PROCESS_AGENTS.docReview))
    private readonly textgen: TextGenerator,
  ) {}

  async review(request: DocReviewRequest): Promise<ReviewVerdict> {
    // Checked rather than caught. `generate` throws when nothing is bound, and the write gate's
    // `reviewFailure` would turn that into a refusal naming an exception — true, but it would send
    // an operator looking for a fault when what is missing is a setting.
    //
    // It carries `outage`, because no draft was read: a deployment with no model bound is a fact
    // about this deployment and never a reading of the diff in front of it, and a caller that
    // cannot tell the two apart reports the missing setting to an author as a page to rewrite
    // (`write-shapes.ts`'s `ReviewVerdict`).
    if (!this.textgen.available('textgen:doc-review')) {
      return { kind: 'refused', detail: NO_MODEL_DETAIL, outage: true }
    }
    // A throw from here is still possible and is still not this class's to swallow: the caller's
    // `askReviewer` converts one into a named refusal that carries the same `outage`, and catching
    // it here as well would give one failure two texts.
    // One review is one run, admitted under the draft chain it reviews (UC-OPS-11).
    const raw = await boundToRun(this.textgen, request.draft.chain).generate(
      REVIEW_SYSTEM,
      renderRequest(request),
      { purpose: 'textgen:doc-review', budget: REVIEW_CALL_BUDGET },
    )
    return readVerdict(raw)
  }
}
