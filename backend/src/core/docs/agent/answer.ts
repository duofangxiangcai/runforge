import { Inject, Injectable } from '@nestjs/common'
import { worstDegraded } from '../../kb/kb-shape'
import { ANSWER_GENERATOR } from '../../kb/kb.module'
import { topicQueryOf } from './topic-query'
import type { SearchResult } from '../../kb/kb-shape'
import type { AnswerCitation, AnswerEvent, KbAnswerGenerator } from '../../kb/answer/answer.types'
import { sha256Hex } from '../../util/sha256'

// The answer lane of the documentation agent (`UC-DOCAG-7`, second scenario). A question is
// answered from the knowledge base that already exists, and the knowledge base stays as it was.
//
// **This file imports nothing from `../../kb/write/`, and that is the claim rather than a habit.**
// The routing table sends a question here with no chain, and an answer lane holding a write path
// would leave "the knowledge base stays unchanged" as a property of how the method happens to be
// written today. Holding only the answer generator makes it a property of the object: there is
// nothing here to open a chain with, nothing to draft with and nothing to authorize with, so the
// paramtypes guard in the spec can assert it once for every call rather than per call.
//
// Nothing new is generated either. `ANSWER_GENERATOR` is the tiered generator the KB page already
// answers through, so a question asked of the documentation agent gets the same answer, the same
// citations and the same degradation caveat as the same question asked of the knowledge base.

// ---------------------------------------------------------------------------------------------
// A request that is nothing but a yes
// ---------------------------------------------------------------------------------------------

// The vocabulary of saying yes, in the language it is said in. Three lists and not one for the
// reader rather than for the reading: `namesNothingToDocument` is the only reading taken from them
// and it asks the union, so a word decides the same thing whichever of the three it sits in.
//
// SMALL AND CLOSED on purpose, and it is not a parse of either language. Every word here is one a
// person uses to accept the offer this file makes ("yes", "please", "document that"), plus the
// pronouns and articles such a sentence points with. A word that could name a subject must not be
// in it: the rule below refuses a request only when EVERY word of it is in this vocabulary, so one
// word too many is a refusal of a request that named something.
// Written as one string per language, the way `core/kb/language.ts` writes its own lists: the list
// is data, it is read as a list of words, and adding one does not reflow a screenful of diff.
const CONFIRM_DE = vocabulary(`
  ja jawohl jo klar genau richtig stimmt bitte danke gerne gern mach mache machs tu dokumentiere
  dokumentier dokumentiert dokumentieren schreib schreibe schreibt schreiben festhalten halte fest
  das dass die der den dem dies diese dieser dieses es antwort oben obige obigen auf mir mich uns
  für fuer und passt super prima weiter los
`)

const CONFIRM_EN = vocabulary(`
  yes yeah yep yup sure please thanks thank you do it that this the a an go ahead now and so right
  correct fine good great perfect document documented documenting write writing up draft answer
  above me my us for
`)

const CONFIRM_SHARED = vocabulary(`ok okay`)

// How long a request may be and still be nothing but a yes. It is a bound on the READING rather
// than on the sentence: every word has to be in the closed vocabulary above for a request to be
// refused, so the length changes almost nothing, and it is here so the rule stays what it says it
// is, a SHORT reply with no subject of its own.
const MAX_CONFIRMATION_WORDS = 12

function vocabulary(list: string): Set<string> {
  return new Set(list.trim().split(/\s+/))
}

// A word without the punctuation around it. The same shape `topic-query.ts` uses for the same job,
// so "Ja," and "ja" are one word here as they are there.
function tokensOf(text: string): string[] {
  return text
    .split(/\s+/)
    .map((word) => withoutEdgePunctuation(word).toLowerCase())
    .filter((word) => word.length > 0)
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u

// Strips the run of non-letter, non-digit code points at both ends of a word. An index scan rather
// than `/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu`, whose end-anchored branch is retried at every
// position of a long punctuation run (quadratic on user text).
function withoutEdgePunctuation(word: string): string {
  const chars = [...word]
  let start = 0
  let end = chars.length
  while (start < end && !LETTER_OR_DIGIT.test(chars[start])) start++
  while (end > start && !LETTER_OR_DIGIT.test(chars[end - 1])) end--
  return chars.slice(start, end).join('')
}

/**
 * Whether this request is nothing but a yes: a short reply that names nothing to document.
 *
 * **MEASURED, and it is this file's own offer being followed to the letter.** The offer below used
 * to end "say so and I will prepare a draft", so somebody said so: `POST /docs-agent/requests
 * {prompt: 'Ja, bitte dokumentiere diese Antwort.'}` with no run and no acknowledgement. It was
 * read as an ordinary addition request, and 628 seconds of model time later the agent handed over a
 * 9670 character wiki page about the confirmation sentence, which the doc-review agent then
 * approved. The draft's own notes said it plainly: the topic "is a conversational affirmation, not
 * a subject", so the author had picked the only "answer" it could find in the repository and
 * documented that instead.
 *
 * **The reading is not a model's.** It is the subject of a request that is missing, and this
 * repository already decides what the subject of a request is: `topicQueryOf` cuts one down to it.
 * What is left after that cut is compared against a closed list of the words people say yes with,
 * and a request is refused only when EVERY one of its words is in that list. So "Ja, bitte
 * dokumentiere ZUGFeRD" names a subject and is a request, while "Ja, bitte dokumentiere das" names
 * none and is answered with what it is missing (`DocAgentOutcome`'s `names-nothing`).
 *
 * **It is the cheap half of a guard that has no expensive half.** Nothing downstream can catch
 * this: the intent reading, the guideline gate, the search, the placement and the review are all
 * about writing the page well, and none of them asks whether there is a subject to write about.
 */
export function namesNothingToDocument(prompt: string): boolean {
  const said = tokensOf(topicQueryOf(prompt))
  if (said.length === 0 || said.length > MAX_CONFIRMATION_WORDS) return false
  return said.every(
    (word) => CONFIRM_DE.has(word) || CONFIRM_EN.has(word) || CONFIRM_SHARED.has(word),
  )
}

// ---------------------------------------------------------------------------------------------
// The offer
// ---------------------------------------------------------------------------------------------

// The offer that closes an answered outcome.
//
// ENGLISH BECAUSE IT IS CODE, and that is a decision rather than an omission. This sentence and the
// three refusals of this lane in `doc-agent.errors.ts` were rendered per language for a day, read
// off the request. They are strings written into this repository, and `CLAUDE.md` rules that
// everything written here is English, log and error strings included. The removal report is the
// other case and keeps its own rule: a MODEL writes it, so it follows the language of the request.
// There is nothing here to switch on, and a reader who meets an English sentence under a German
// answer is meeting the rule rather than an oversight.
//
// IT NAMES WHAT THE NEXT CALL HAS TO CARRY, and that is the rewrite. It used to say "say so and I
// will prepare a draft", while saying so is the one shape the service refuses: the offer is taken
// up by naming the run the answer came from and the answer itself (`DocAgentRequest.run` and
// `acknowledgedAnswer`, over the `answerId` of the same outcome), and the sentence named neither.
// MEASURED in the second campaign, both ways round: the confirmation sent WITH the run id and
// without the answer id answered 409 in 3 ms, and the same confirmation sent as a plain request
// spent 628 seconds authoring a page about the confirmation sentence. The protocol change that made
// the acceptance explicit reached the HTTP route and the MCP schema and not the one sentence a
// person reads, so the advertised path was the refused one.
export const DOCUMENT_THE_ANSWER_OFFER =
  'Nothing in the knowledge base changed. If this answer should be documented, ask again with the ' +
  'run id above in `run` and the `answerId` of this answer in `acknowledgedAnswer`, and I will ' +
  'prepare a draft for you to authorize. A reply that names neither of them names no answer, so it ' +
  'is refused rather than drafted.'

export const NO_ANSWER_DETAIL =
  'the answer generator produced no answer, so there is nothing to return and nothing to offer to ' +
  'document'

// The handle of one answer, taken over what the person was shown.
//
// It is `reportIdOf`'s twin one lane over and exists for the same reason: the follow-up that asks
// to have an answer documented has to name WHICH answer, and an id over the text and its citations
// is what makes a "yes" belong to the answer it was written about. A run that answers again mints a
// different id, so an acceptance meant for the earlier answer no longer unlocks a draft, which is
// the direction that fails closed.
//
// Over the citations as well as the text, because they are part of what was read: the same prose
// grounded in other pages is a different answer, and a draft is written from both halves.
export function answerIdOf(answer: string, citations: readonly AnswerCitation[]): string {
  const material = [
    answer,
    ...citations.map(
      (citation) =>
        `${citation.documentId}#${citation.anchor}|${citation.label}|${citation.marker}`,
    ),
  ].join('\n')
  return sha256Hex(material)
}

// The answer of this lane, turned into the material a draft is written from when the person takes
// the offer up.
//
// IT LIVES HERE because the offer above is this file's, and the offer is only honest if taking it
// up drafts what was just answered. MEASURED against the running deployment before the run held
// anything: the follow-up was read as a request of its own, and 5.8 minutes of model time later the
// draft was a page asserting that the answered topic is undocumented.
//
// THE CITATIONS ARE NOT IN HERE, and this comment used to argue that they were. They are rendered
// by `renderChangeSet` out of its own `citations` field, which is where the rule about what to do
// with a source belongs, beside the rest of the authoring rules. This file rendered them into the
// material only because that file was not that change's to edit, and the seam was declared on both
// sides and wired on neither: the field existed, no caller set it, and the list had one home by
// accident rather than by decision. It has one home by decision now.
//
// WHAT STAYS IS THE ABSENCE. "The answer named no source" is a statement about this material and
// not a citation, and the author reads it where the material is: an answer standing on its own
// words is a different thing to document from one that can point at a page.
//
// The MATERIAL and never a second request: nothing here tells the model what to do with it, because
// that is `renderChangeSet`'s half and a second set of instructions would be a second prompt.
export function answerMaterialOf(
  held: { answer: string; citations: readonly AnswerCitation[] },
  alsoSupplied?: string,
): string {
  return [
    'The answer this agent already gave the person, which is what they asked to have documented:',
    held.answer,
    held.citations.length === 0
      ? 'The answer named no source, so everything it says has to stand on its own words above.'
      : undefined,
    alsoSupplied === undefined ? undefined : `What the person supplied beside it:\n${alsoSupplied}`,
  ]
    .filter((part): part is string => part !== undefined)
    .join('\n\n')
}

// The stream folded into a value. `complete` is its own field rather than an inference from a
// non-empty text: a stream that broke off mid-sentence has text and is not an answer.
//
// The field is `text` here and `answer` on the outcome below, on purpose: this is the raw fold of
// whatever the generator emitted, and only the outcome that survived the completeness check is an
// answer the service can hand on as the `answered` member of `DocAgentOutcome`.
export interface ResearchedAnswer {
  text: string
  citations: AnswerCitation[]
  degraded?: NonNullable<SearchResult['degraded']>
  complete: boolean
}

// Folds the generator's event stream, and it is a faithful record of that stream rather than a
// judgement about it.
//
// Three readings are worth stating, because each of them is a decision:
//   - **The last citation list wins.** The agentic generator falls back to the single-shot one, and
//     the fallback emits its own terminal citations plus done, so one stream can carry two terminal
//     sequences. The last list belongs to the text the caller is actually looking at.
//   - **Every degradation counts, and the worst one is kept.** `worstDegraded` is reused rather
//     than an if-chain of its own, on the rule kb-shape.ts states: two priority lists drift apart
//     and the drift is silent.
//   - **The progress events are dropped.** `searching`, `reading` and `code_search_started` are for
//     a UI that renders as the answer arrives; none of them carries any part of the answer.
export async function collectAnswer(events: AsyncIterable<AnswerEvent>): Promise<ResearchedAnswer> {
  let text = ''
  let citations: AnswerCitation[] = []
  const degradations: (SearchResult['degraded'] | undefined)[] = []
  let complete = false

  for await (const event of events) {
    switch (event.type) {
      case 'token':
        text += event.text
        break
      case 'citations':
        citations = event.citations
        break
      case 'degraded':
        degradations.push({ reason: event.reason })
        break
      case 'done':
        complete = true
        break
      default:
        break
    }
  }

  const degraded = worstDegraded(degradations)
  return { text, citations, complete, ...(degraded ? { degraded } : {}) }
}

// The answer, and the offer that is the whole of what this lane does about documenting it.
export interface AnsweredOutcome {
  kind: 'answered'
  answer: string
  citations: AnswerCitation[]
  // The offer, which is `DOCUMENT_THE_ANSWER_OFFER` and never a sentence of its own.
  //
  // A `string`, and the literal type this field used to carry was one in name only: the constant is
  // a concatenation of literals and TypeScript widens that to `string`, so the guard the comment
  // here claimed ("an outcome carrying a different sentence does not compile") never held. What
  // holds instead is a real property of the value: the lane has one offer, it is written once, and
  // the spec compares the outcome against that constant.
  offer: string
  // Present when the retrieval behind the answer was not trustworthy. It does NOT make the outcome
  // unavailable: answer.types.ts states the contract, a degraded retrieval is never an error and a
  // degraded retrieval that still found hits is still answered from them.
  degraded?: NonNullable<SearchResult['degraded']>
}

export interface AnswerUnavailable {
  kind: 'unavailable'
  detail: string
}

export type AnswerLaneOutcome = AnsweredOutcome | AnswerUnavailable

@Injectable()
export class AnswerLane {
  constructor(@Inject(ANSWER_GENERATOR) private readonly generator: KbAnswerGenerator) {}

  // No `KbAskOptions` are passed, and the two that exist are both deliberate omissions: deep search
  // escalates a KB question rather than a documentation request, and `codeSearch` is admin only and
  // checked by the controller that owns the identity, which this lane does not have.
  async answer(question: string, username: string): Promise<AnswerLaneOutcome> {
    const collected = await collectAnswer(this.generator.generate(question, username))
    // An offer to document nothing is worse than no offer, so a stream that ended early or produced
    // no text is reported as unavailable instead of being dressed up as an answer.
    if (!collected.complete || collected.text.trim() === '') {
      return { kind: 'unavailable', detail: NO_ANSWER_DETAIL }
    }
    return {
      kind: 'answered',
      answer: collected.text,
      citations: collected.citations,
      // One sentence on every answer, whatever the question was written in: see the offer above.
      offer: DOCUMENT_THE_ANSWER_OFFER,
      ...(collected.degraded ? { degraded: collected.degraded } : {}),
    }
  }
}
