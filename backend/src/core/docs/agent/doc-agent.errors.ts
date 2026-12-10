import type { AdmissionRefusal } from './agent-shapes'

// The sentences of the documentation agent and the errors it raises, split out of
// `doc-agent.service.ts`. Each error class is defined here and nowhere else, so `instanceof` holds
// on every path that imports it, `doc-agent.controller.ts`'s status mapping included.

// The three refusals of the boundary, in the words the caller reads. They live here rather than in
// `admission.ts` because that module answers WHETHER a call is admitted, and a sentence is a thing
// a front end shows: the reason is the fact, the detail is the rendering of it.
export const REFUSAL_DETAIL: Record<AdmissionRefusal, string> = {
  'pipeline-agent':
    'the documentation agent serves a person on its page and a developer session over the ' +
    'workbench interface, and a main pipeline agent is neither (`UC-DOCAG-1`)',
  'undeclared-caller':
    'this call declares no caller, and an undeclared caller cannot be admitted: the two lanes ' +
    'differ in who opens the chain, so there is no safe default to fall back on',
  'blank-prompt':
    'this call carries no request. A chain opened from it would present as the documentation ' +
    'agent while saying nothing, which is the one draft no reviewer reads',
}

export const NOT_DOCUMENTED =
  'I cannot find this information in the knowledge base, so there is nothing to remove.'
// The SAME row, reached the other way, and the two owe the person different sentences. `coverageOf`
// answers `not-documented` for a search that came back empty, which is what the sentence above
// claims; `look` answers it as well when the search returned pages and the relevance round kept
// none of them, and `aboutSystem` when the pages it kept describe another system. Saying "I cannot
// find this information in the knowledge base" there is false about the search that just ran, and
// it leaves the person with no way to tell "nobody wrote it down" from "I looked past it". MEASURED
// against the running deployment: a removal naming the coding guidelines page was answered with the
// sentence above while the search had returned five hits, and the page itself was the top hit of a
// two-word query.
export const NOTHING_MATCHED =
  'I searched the knowledge base and none of the pages it came back with is about this, so there ' +
  'is nothing here for me to remove. That is not the same as the knowledge base holding nothing ' +
  'on it: naming the page or the component would let me look again.'
export const CANNOT_LOOK =
  'The knowledge base could not be searched, so I cannot tell whether this is documented. This is ' +
  'not a statement that it is undocumented.'
// A change that found its topic documented and no page it may edit. It says three halves, because
// they send their reader to three different places: the documentation is there, the copy this agent
// can change is not, and the change therefore has to be made where the documentation lives. The
// pages are named under it (`namedPages`), which is the half that makes the sentence worth sending:
// the ruling of 2026-09-17 is that the person is told plainly enough to go and make it themselves.
export const NOTHING_EDITABLE =
  'I found this documented, but none of the pages behind it is one I can edit: they live in ' +
  'sources this write path does not hold. A change to what they say has to be made where they ' +
  'are, and these are the pages to make it in:'
// The other half of the same ruling, on the lane that CAN place the work somewhere. An addition
// beside an unreachable page is drafted into a wiki this path holds rather than refused, and this
// is the sentence that tells the person what they are looking at: an addition beside the existing
// documentation and not a change to it. Without it the draft reads as a page written from nothing,
// which is how the measured copy went out with nobody able to tell it was one.
export const ADDITION_BESIDE =
  'This topic is already documented in a source this write path cannot edit, so what I drafted is ' +
  'an addition BESIDE that documentation rather than a change to it. It links to the pages below ' +
  'instead of repeating them, and what they already say has to be changed where they are:'

// The third reader of the same fact, on the lane that removes. A mixed set is a topic this write
// path holds one copy of and cannot reach the other: the removal takes out what it can reach, and
// saying nothing about the rest leaves the person believing the topic is gone while it stands in
// the source below. `routeRequest` sends a removal HERE only when at least one page is editable, so
// this sentence is about the half that is not, and never about a removal that could change nothing.
export const REMOVAL_LEAVES_ELSEWHERE =
  'This topic is also documented in a source this write path cannot edit, so the draft below ends ' +
  'it only where I can reach it. What these pages say stays as it is and has to be removed where ' +
  'they are:'

// THE SENTENCES OF THE ANSWER LANE, IN ENGLISH BECAUSE THEY ARE CODE. They were rendered per
// language for a day, read off the request, and that is what this is the removal of: `CLAUDE.md`
// rules that everything written into this repository is English, log and error strings included,
// and these are strings in a source file. The removal report is the other case and keeps its own
// rule, which the developer gave it on 2026-09-18: a MODEL writes it, so it follows the language of
// the request. Nothing here is written by a model, so there is nothing here to switch on, and the
// next reader should not put the switch back.

// A follow-up naming an answer this run is not holding. It says what is missing and never whether
// the run exists, whose it is, or whether it ever answered anything: a run id is a handle and never
// a permission (`requireRequester`), and the same sentence therefore serves a wrong id, a run that
// ended, a run of another party and a run that was never answered at all.
export const NO_SUCH_ANSWER =
  'No answer with that id is waiting here to be documented. An answer is offered for documenting ' +
  'by the call that gave it, and the offer is taken up by naming that answer (`answerId`) beside ' +
  'the run it came from: the draft is then written from the answer you read rather than from the ' +
  'words of your reply. If you meant something else, send it as its own request, in your own ' +
  'words, and leave the run id out.'

// A call that continues a run opened for another request and names neither of the two things a run
// is continued by. It is `requireOneRequest`'s refusal, hoisted beside its neighbour so both
// sentences of this lane are rendered from one place.
export const UNRELATED_RUN =
  'This call continues a run that was opened for a different request, and it names neither of ' +
  'the two things a run can be continued by: no removal report it acknowledges and no answer it ' +
  'asks to have documented. So there is no way to tell which of the two texts is the request. ' +
  'Send what you want documented as its own request, in your own words, and leave the run id ' +
  'out: a run id continues the second call of a removal, where it names the report you ' +
  'acknowledged, or the offer of an answer, where it names that answer.'

// A request that is nothing but a yes. It NAMES THE TWO VALUES the reply is missing, because that
// is the whole of what the person did wrong: they followed an offer that told them to say so and
// said so. Both values were in the answered outcome they are replying to, so naming them is asking
// for something they already hold rather than for something they have to go and find.
//
// It names the other way out beside it, because a person who meant something else is in here too:
// a request in their own words, with the run id left out.
export const NAMES_NOTHING =
  'This request says yes and names nothing to document. The offer of an answer is taken up by ' +
  'naming two things, and this call names neither: the run the answer was given on (`run`) and ' +
  'the answer itself (`acknowledgedAnswer`, the `answerId` that was handed out beside it). Both ' +
  'of them are in the answer you are replying to. If you meant something else, send it as its ' +
  'own request, in your own words: a page written out of a confirmation sentence is a page about ' +
  'the confirmation sentence.'

// What an `authorize` call answers when it hands back a draft instead of a grant, because the wiki
// moved while this one was waiting. The three sentences are three different things the person has to
// know, and the third is the one the ruling insists on: the authorization they may already hold
// names the old draft and nothing else, so nothing rides over on it.
export const REFRESHED_INSTEAD =
  'Somebody committed to the wiki while this draft was waiting, so nothing is written from the ' +
  'draft you read: it was taken against a commit the wiki has moved past. The work was re-applied ' +
  'on the wiki as it now stands and read again, and this is what came out. It is a different ' +
  'draft, so read it and authorize this one; an authorization given for the earlier draft names ' +
  'nothing that still exists and can write nothing.'

// A run another party asked for. Raised rather than answered, for `ForeignChainError`'s reason: a
// run id is a handle and never a permission, and the message names neither party.
//
// Naming no party is not the whole of it, which the second live run measured: this sentence and
// `requireRun`'s unknown-run sentence differ from each other, and both used to go out as the body of
// the 404, so one caller could tell a live run of somebody else from an id nothing holds, and could
// watch the same id flip from the first sentence to the second when its owner deleted it. The
// sentence stays as it is, because the audit row and the log are entitled to it;
// `doc-agent.controller.ts` is where it stopped reaching the caller.
export class ForeignRunError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ForeignRunError'
  }
}

// A call that names a run opened for another request and acknowledges no report. The run is real
// and is the caller's own; the two texts it then carries are what cannot be read as one request
// (`requireOneRequest`).
export class UnrelatedRunError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnrelatedRunError'
  }
}

// An answer to a question the agent did not ask.
export class NoPendingQuestionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoPendingQuestionError'
  }
}

// A draft this process is not holding, addressed by the PAIR a front end names it with: no live run
// here holds `(chain, id)` (`runOfDraft`). That is the whole of it now, and it used to be four
// different facts under one name, which the controller could not tell apart because it maps a CLASS
// and not a sentence. The other three were "this run holds no draft yet", which is a run this
// process can address perfectly well, and the two "the workspace of that chain is not held here",
// which is the sentence the controller already spends a 410 on.
//
// MEASURED against the running backend: `authorize` on a LIVE run of the caller that had produced no
// draft answered 404 "This run has produced no draft", and four milliseconds later the same run
// answered 409 on the answer route, so one call told a front end the run was gone and the next one
// proved it was not. The two now separated out are `NoDraftOnRunError` below and
// `WorkspaceGoneError`.
export class NoDraftYetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoDraftYetError'
  }
}

// The run is here, it is the CALLER'S OWN, and it has simply produced no draft yet. Its own class
// next to the one above, because the two sit on opposite sides of the line the controller draws: 404
// is what this process cannot address, 409 is a run it can address that is not in the state the call
// assumes. `NoPendingQuestionError` is the same shape on the answer route and already travels as a
// 409, and this is the authorize route's twin of it.
//
// Separating it from the 404 family leaks nothing, for `NoPendingQuestionError`'s reason and it is
// worth repeating here: `authorize` asks `requireRequester` BEFORE it looks for a draft, so a caller
// who is not the party the run belongs to is refused one step earlier and never sees this sentence
// at all. Only the requester can tell the two codes apart, and they are entitled to.
export class NoDraftOnRunError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoDraftOnRunError'
  }
}

// The two gates contradicting each other, read out of the demands one repair loop has already
// answered. It is the mechanical check asking back for exactly what the doc-review agent refused in
// between, which is a state no further round can leave: the next repair satisfies one of them and
// trips the other again.
//
// MEASURED against the running deployment, three rounds of 176 s, 130 s and 136 s that every one of
// them ended unwritable. The check demands a code-path record, the author writes the example value
// the check's own detail hands it, the reviewer refuses that value as fabricated, the next attempt
// takes it out again, and the person is handed the flagged draft with no sentence anywhere saying
// that satisfying one gate is what tripped the other. Every answer they read carried `reviewRounds`
// 0 and no review, so nothing in it could even be traced back to a reviewer.
//
// It NAMES BOTH DEMANDS and settles neither: the reviewer's refusal on `review`, the machine
// check's findings on `draft.checks` of the very draft it hands over. Neither gate is wrong and
// this code is not the
// party that may overrule one: the check is code and the refusal is a reading, and what they
// disagree about is whether the draft may state something it cannot support. That is a person's
// decision, and the outcome is what puts it in front of them.
//
// The sentence that says so, once, for the `deadlocked` member of `DocAgentOutcome`. Exported so
// the spec asserts against the text a person reads rather than a paraphrase of it.
export const HARNESS_CONTRADICTION =
  'The harness contradicts itself about this draft, so it goes out as it stands and needs a ' +
  'person. A repair answered the machine check, the doc-review agent refused what that repair ' +
  'wrote, and the check then asked for it again. Neither gate is overruled here: which of the two ' +
  'gives way is your decision.'
