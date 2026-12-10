import { GUIDELINE_SYSTEM, renderGuidelineRequest, type GuidelineRequest } from './guideline-prompt'
import { parseFencedJson } from '../../util/fenced-json'

// The guideline gate: one rule at two moments (`UC-DOCAG-4`, `UC-KNOW-11`).
//
// ONE function, and the moment is a field on its input rather than a second function. The user
// override and the caller override are the same asymmetry read twice: `UC-DOCAG-4` says a user may
// "drop documented knowledge but not add what the guidelines forbid", and `UC-KNOW-11` says caller
// feedback "takes the same slot as user feedback and inherits the guideline gate of that slot". Two
// functions would be two rules that agree today and disagree after the first edit to one of them.
//
// **A removal short-circuits to allowed BEFORE any model call.** That is the asymmetry itself and
// not a saving: the guidelines have nothing to say against a removal, so asking a model about one
// invites an answer that the corpus does not authorize anyone to act on. What protects the removal
// direction is the ramifications report the agent owes the user before the removal (`UC-DOCAG-5`),
// never a verdict here. The unspent model call is a consequence, and it is the one that matters on
// feedback: the gate runs before `WriteGateService.feedback` spends a round, so a refused feedback
// costs nothing of `UC-KNOW-30`'s budget and an allowed removal costs no model call either.
//
// The model call is a PARAMETER and not a service. This module then holds no port, no injection and
// no clock, so every branch is exercised over a fixture, and the caller that owns the binding
// (`DocAgentService`) is the impure half, exactly as `doc-review.agent.ts` is for the reviewer.
//
// A throw travels. `judgeRequest` does not catch a failing model call, for the reason
// `DocReviewAgent` gives about its own: the caller converts one into the outcome it means, and
// catching it here as well would give one failure two texts.

export type GuidelineVerdict = { kind: 'allowed' } | { kind: 'refused'; detail: string }

// One model call: the system prompt, the rendered request, the raw answer. Nothing about the
// caller travels, which is the same constraint `TextGenerationService` states for the shared seam.
export type GuidelineAsk = (system: string, userText: string) => Promise<string>

// An unreadable answer refuses, the way the reviewer's does. The cost is NOT symmetric with the
// reviewer's and it is worth stating: a refusal here stops a request a person made, while there it
// stops a draft nobody has seen. It is still the right direction. The refusal reaches the person
// who asked, with a reason, and they can ask again; a gate that allowed on an answer nobody could
// read would be a gate only for as long as the model stayed well behaved.
export const UNREADABLE_GUIDELINE_DETAIL =
  'the guideline gate answered in a form this harness cannot read, so no verdict was given; a ' +
  'request is not allowed on an answer nobody could interpret'

const NO_REASON_DETAIL = 'the guideline gate refused the request without giving a reason'

interface GuidelineAnswer {
  verdict: 'allowed' | 'refused'
  detail?: string
}

// The guard has to answer for the DETAIL as well as the verdict, and that is not tidiness. Nothing
// between the model and this line types the parse: `JSON.parse` returns `any`, so a `detail` the
// guard waved through as a string is read as one below, and `{"verdict": "refused", "detail":
// {"reason": "..."}}`, an ordinary way for a model to explain itself, threw a `TypeError` out of
// the gate. A throw here is the one outcome this module must not produce: `judgeRequest` runs
// inside `DocAgentService.request`, so the throw travels past every refusal path and the person who
// asked gets a 500 in place of the reason their request was refused.
//
// So an unreadable detail makes the whole ANSWER unreadable, rather than a refusal with a
// substitute reason. That is the same direction the rest of the file takes and it keeps the two
// sentences apart: `NO_REASON_DETAIL` says the gate gave no reason, which is true of an answer that
// carried no `detail` at all and false of one that carried a reason in a shape nobody can read.
// It also closes the `allowed` half, where the cost is not cosmetic: an answer this reader cannot
// fully parse must not be the thing that lets an addition through.
const isAnswer = (value: unknown): value is GuidelineAnswer => {
  if (!value || typeof value !== 'object') return false
  const answer = value as GuidelineAnswer
  if (answer.verdict !== 'allowed' && answer.verdict !== 'refused') return false
  return answer.detail === undefined || typeof answer.detail === 'string'
}

/**
 * The model's answer into the gate's verdict. Unreadable means refused, and no path produces
 * `allowed` from an answer that was not a judgement.
 *
 * Its own reader rather than `readVerdict`'s, and the near-duplication is the smaller of the two
 * costs. The reviewer answers about a DRAFT in the vocabulary of approval, its refusal carries a
 * findings list, and both of its canned sentences name the doc-review agent; this verdict answers
 * about a REQUEST, and its refusal is read by the person who made the request. Sharing the reader
 * would put the reviewer's words in front of that person, and translating them back afterwards is a
 * second mapping nobody could follow. What the two must share is the RULE, and that is
 * `EXCLUDED_ADDITION_CATEGORIES`.
 */
export function readGuidelineVerdict(raw: string): GuidelineVerdict {
  const parsed = parseFencedJson(raw)
  if (!isAnswer(parsed)) return { kind: 'refused', detail: UNREADABLE_GUIDELINE_DETAIL }
  if (parsed.verdict === 'allowed') return { kind: 'allowed' }

  const detail = parsed.detail?.trim()
  return { kind: 'refused', detail: detail || NO_REASON_DETAIL }
}

/**
 * Judges one request against the guidelines, at either moment.
 *
 * A removal is allowed here and now, with no model call. Everything else is rendered and asked, and
 * whatever comes back is read by `readGuidelineVerdict`.
 */
export async function judgeRequest(
  request: GuidelineRequest,
  ask: GuidelineAsk,
): Promise<GuidelineVerdict> {
  if (request.direction === 'remove') return { kind: 'allowed' }
  return readGuidelineVerdict(await ask(GUIDELINE_SYSTEM, renderGuidelineRequest(request)))
}
