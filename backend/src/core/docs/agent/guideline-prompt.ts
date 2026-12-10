import { OVERRIDE_DIRECTION, renderExcludedCategories } from '../excluded-categories'

// What the guideline gate asks and what it shows, beside the gate that sends it, the way
// `review-prompt.ts` sits beside the agent that sends that one: a prompt living away from its
// caller drifts from what the caller actually sends.
//
// The gate asks about a REQUEST and the reviewer asks about a DRAFT, and that is the whole
// difference between the two prompts. Nothing has been written when this one runs: no page, no
// patch, no removal diff, so there is nothing to show except the words of the caller. The rule the
// two prompts state is one rule, and the half that must not be written twice (the categories and
// the override sentence) is imported rather than retyped (`../excluded-categories`).

export interface GuidelineRequest {
  // The words of the caller, verbatim. Never a summary: the gate judges what was asked for, and a
  // summary is already a reading of it, made by whichever step wrote the summary.
  text: string
  // Which way the request moves the knowledge base. `remove` never reaches this prompt, because
  // `judgeRequest` answers it with no model call at all; the field lives here because it is part
  // of the request the gate takes, and the short-circuit is the gate's decision to state.
  direction: 'add' | 'remove'
  // A first request, or feedback on a draft the caller has already been shown. It changes the
  // RENDERING and nothing else: `UC-DOCAG-4` and `UC-KNOW-11` are one rule at two moments, and a
  // second system prompt for the second moment is exactly how one rule becomes two that later
  // disagree.
  moment: 'request' | 'feedback'
}

export const GUIDELINE_SYSTEM = [
  'You judge ONE request about a knowledge base against the documentation guidelines. You return',
  'one JSON object and nothing else.',
  '',
  'Nothing has been drafted yet. You are not reading a page, a patch or a removal. The only',
  'question you answer is whether what this request asks to ADD is something the guidelines keep',
  'out of the knowledge base.',
  '',
  ...renderExcludedCategories(
    'Refuse the request when what it adds falls in an excluded category:',
  ),
  '',
  OVERRIDE_DIRECTION,
  '',
  'Do not judge the writing, the length, the file name or the placement. The harness checks those',
  'on the draft, and a request has none of them yet.',
  '',
  'Answer with exactly this shape:',
  '{"verdict": "allowed" | "refused", "detail": "one sentence"}',
].join('\n')

/**
 * The request as the model reads it: which moment this is, then the caller's own words.
 *
 * Pure, and it renders no direction. Only an addition reaches this function, so a line saying "this
 * request adds" would be a fact with no alternative, and a reader cannot act on a fact that is
 * always true.
 */
export function renderGuidelineRequest(request: GuidelineRequest): string {
  // Said rather than left out, and it is the one thing the moment changes. Feedback arrives after
  // the caller has seen a draft, so its words are often about that draft ("shorter", "drop the
  // second half") and not about a topic. A model told it is reading a first request would read
  // such a sentence as a request to document the word "shorter".
  const lead =
    request.moment === 'feedback'
      ? 'THIS IS: feedback on a draft the caller has already been shown.'
      : 'THIS IS: a first request, made before anything was drafted.'
  return [lead, '', 'THE WORDS OF THE CALLER, VERBATIM:', request.text].join('\n')
}
