// What the agent read out of the user's words, and the only file that decides which lane a request
// takes. `route.ts` turns this into a next step; nothing else reads the model's answer.
//
// The classification is a READING and not a check code can run. `UC-DOCAG-9`'s separator is the
// user calling existing documentation "not detailed enough" or "too detailed", which is a judgement
// about words, so a model answers it. This file's whole job is refusing to believe an answer it
// cannot read.

import { parseFencedJson } from '../../util/fenced-json'

// Published as a list rather than only as a union, because two readers of one rule drift: the
// prompt in `intent-prompt.ts` names these values in its prose and its spec loops over this same
// list, so a verdict the reader accepts and the prompt never mentions cannot exist.
export const DOC_VERDICTS = ['none', 'too-thin', 'too-long'] as const

export type DocVerdict = (typeof DOC_VERDICTS)[number]

export interface Intent {
  // A question is answered and changes nothing (`UC-DOCAG-7`). A change goes on to the knowledge
  // base check and, past it, to a draft.
  kind: 'question' | 'change'
  // What the change would do to the knowledge base. A request can do both; a question does neither.
  adds: boolean
  removes: boolean
  // The user's verdict on the documentation that ALREADY EXISTS, and the one field that separates
  // `UC-DOCAG-2` from `UC-DOCAG-9`. `UC-DOCAG-2`'s own `Given` carries "the request does not ask to
  // expand or to shorten that documentation", and that clause IS this field being `none`.
  verdict: DocVerdict
}

// The lane that changes nothing, and where every unreadable answer lands. A question returns an
// answer and leaves the knowledge base as it was, so the cost of being wrong here is one turn of
// the conversation; the cost of guessing a change is an edit nobody asked for, and `UC-DOCAG-9`'s
// own record says the tie goes to returning the existing text.
//
// Frozen because it is returned by reference from every unreadable answer: one caller editing the
// object it got back would otherwise edit every later caller's fallback.
export const UNREADABLE_INTENT: Intent = Object.freeze({
  kind: 'question',
  adds: false,
  removes: false,
  verdict: 'none',
})

const isVerdict = (value: unknown): value is DocVerdict =>
  (DOC_VERDICTS as readonly unknown[]).includes(value)

export function readIntent(raw: string): Intent {
  const parsed = parseFencedJson(raw)
  if (!parsed || typeof parsed !== 'object') return UNREADABLE_INTENT

  const answer = parsed as Partial<Intent>
  if (answer.kind !== 'question' && answer.kind !== 'change') return UNREADABLE_INTENT
  if (typeof answer.adds !== 'boolean' || typeof answer.removes !== 'boolean') {
    return UNREADABLE_INTENT
  }
  if (!isVerdict(answer.verdict)) return UNREADABLE_INTENT
  // A change that adds nothing and removes nothing names no change to make. It is not a third lane
  // and it is not an error to report: it is an answer this file could not read, so it takes the
  // same fallback as the rest and `routeRequest` never has to hold a branch for it.
  if (answer.kind === 'change' && !answer.adds && !answer.removes) return UNREADABLE_INTENT

  return {
    kind: answer.kind,
    adds: answer.adds,
    removes: answer.removes,
    verdict: answer.verdict,
  }
}

// The two things a round of feedback can do to the documentation, published as a list for the
// reason `DOC_VERDICTS` above is: the route that reads this value off an HTTP body has to validate
// it against something, and a second spelling of the pair in the controller would be two readers of
// one rule. `readFeedback` is the reader of the value, `judgeRequest` is what it decides.
export const FEEDBACK_DIRECTIONS = ['add', 'remove'] as const

export type FeedbackDirection = (typeof FEEDBACK_DIRECTIONS)[number]

// What a caller says about a draft they have been shown, read into the two facts this package
// decides on.
export interface FeedbackInput {
  text?: string
  // A STRING and not `FeedbackDirection`, because this is the unvalidated value as it arrives. The
  // reader below decides what anything else means.
  direction?: string
  needsCodeAnalysis?: boolean
}

export interface Feedback {
  text: string
  direction: FeedbackDirection
  needsCodeAnalysis: boolean
}

// Beside `readIntent` and shaped like it, because it answers the same KIND of question: what the
// caller meant. `UC-DOCAG-6`'s feedback scenario turns on "feedback that needs new code analysis",
// and that is a reading of the caller's words rather than a check code can run, exactly like the
// verdict `readIntent` reads off a first request. It is named here so the decision has one place:
// with no such function the agent would carry the reading in whichever `if` happened to need it
// first.
//
// Two defaults, each the strict side of its own risk:
//
//   * an absent or unrecognised `direction` reads as `add`. `remove` is the value that
//     short-circuits the guideline gate past the model (`guideline-gate.ts`), so a caller has to
//     name it to get it. A typo that bought the short-circuit would be the one override the
//     guidelines do not allow, taken by accident.
//
//     THE CALLER NOW HAS A WAY TO NAME IT, and until they did this default was the only answer this
//     function ever gave: the page route read no direction off its body at all, so every round of
//     feedback was judged as an addition. A removal then paid for the guideline model call this
//     file says a removal does not owe, and `change-set-prompt.ts` rendered "Add to the
//     documentation." over a sentence asking for something to be cut. MEASURED against the running
//     deployment. The default is unchanged and stays the strict side; what changed is that a
//     caller who means `remove` can say so (`doc-agent.controller.ts`, `DocAgentService.feedback`).
//   * an absent `needsCodeAnalysis` reads as false. An analysis is a model run over a repository,
//     and the corpus names the declared case only. A wrong false produces a revision from the
//     material already in hand, which the caller sees and can send back with the flag set; a wrong
//     true spends a workspace run nobody asked for.
//
// It does not judge the text. A blank request is refused at the admission boundary, and answering
// it again here would be a second answer to one question.
export function readFeedback(input: FeedbackInput): Feedback {
  return {
    text: input.text ?? '',
    direction: input.direction === 'remove' ? 'remove' : 'add',
    needsCodeAnalysis: input.needsCodeAnalysis === true,
  }
}
