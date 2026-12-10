import type { Coverage } from './coverage'
import type { Intent } from './intent'

// The one place that decides what happens next, written as the table the design record carries and
// in its order. Pure, and it reads three inputs: what the user asked for, what the knowledge base
// answered, and whether the user handed over the information themselves.
//
// | coverage       | intent            | verdict | next step                                    |
// | -------------- | ----------------- | ------- | -------------------------------------------- |
// | any            | question          | any     | answer lane, no chain                        |
// | documented     | change            | none    | return the pages, ask about further changes  |
// | documented     | change            | too-thin| draft, direction add                         |
// | documented     | change            | too-long| ramifications first, then draft, remove      |
// | not-documented | remove            | any     | the not-found sentence, no chain             |
// | not-documented | add, supplied     | any     | draft from what the user supplied            |
// | not-documented | add, not supplied | any     | analyze code                                 |
// | cannot-look    | any               | any     | unavailable step, never a not-found          |
//
// THE AGENT NEVER GRADES THE DOCUMENTATION ITSELF. The verdict is the user's, read from their own
// words by `readIntent`. An agent that judged the existing pages would turn every request about a
// documented topic into an expansion candidate, and the tie goes to returning the existing text:
// returning it and asking is recoverable, an unasked-for edit is not.
//
// THE DOCUMENTED ROWS ASK ONE MORE THING, and it is a fact about the material rather than a fifth
// column of the table: whether any page in hand is one this write path can address at all
// (`editable`). It splits each drafting row in two, and the two halves answer differently:
//
//   * a change to what an unreachable page SAYS is not made here. The agent says so and names the
//     page, so the person can make it where the page lives. That is the removal row, and it is the
//     modification as well: a modification removes, and the removing half is the half that cannot
//     happen.
//   * an ADDITION stays on its drafting row. It can sensibly live somewhere else, and a real
//     placement in a wiki this path holds beats a refusal, so the draft is written as a delta that
//     LINKS to the page it is beside instead of repeating it.
//
// The `none` row is untouched by it. Returning the pages and asking changes nothing, so there is
// nothing that could fail to reach its source, and refusing there would answer a request to read
// with a refusal to write.
export type RouteStep =
  // `UC-DOCAG-7`: the researched answer, with an offer to document it. No chain, no draft.
  | { kind: 'answer' }
  // `UC-DOCAG-2`, first scenario: the pages the search found, and the question about further
  // additions or removals.
  | { kind: 'return-pages' }
  // `material` is what the draft is written FROM, and it is not a detail: an addition built from
  // the pages the knowledge base already holds and one built from text the user handed over are
  // two different jobs with two different inputs, and only the second one skips the code.
  //
  // WHICH IS A CLAIM ABOUT THE CALLER, since a step decides nothing by itself, and for a while the
  // caller did the opposite: `existing-pages` never reached the analysis, so the one row meant to
  // close a documented gap could only rearrange the text it was shown. `DocAgentService.proceed`
  // reads the code on this row now, where the pages RECORD a repository or where the request ASKED
  // for it (`DocAgentRequest.needsCodeAnalysis`): nothing recorded means every configured root read
  // for a row that already holds its material, which is a cost worth paying when somebody asked for
  // it and not before.
  | { kind: 'draft'; direction: 'add' | 'remove'; material: 'existing-pages' | 'user-supplied' }
  // `UC-DOCAG-5`: the report is what the FIRST call of a removal returns instead of a draft, so
  // the step names both halves and the drafting half waits for a second call.
  | { kind: 'report-then-draft'; direction: 'remove' }
  // `UC-DOCAG-2`, second scenario: the agent tells the user it cannot find the information.
  | { kind: 'not-found' }
  // `UC-DOCAG-2`, third scenario.
  | { kind: 'analyze-code' }
  // The change belongs in a page this write path cannot edit, so the agent does not make it and
  // names the source and the page instead. It is the row a live deployment sits on whenever the
  // knowledge base holds its documentation somewhere no wiki reader writes back to: the topic IS
  // documented, and the copy this agent could change does not exist (`pages.ts`).
  //
  // NOT `unavailable` and not `not-found`. Nothing is broken and nothing is missing: the reason is
  // a property of the source rather than of this deployment's health, and what the person does next
  // is open the page and make the change themselves.
  | { kind: 'not-editable' }
  // The knowledge base could not be read. Said plainly, and never dressed up as an absence.
  //
  // ONE STEP HERE AND TWO OUTCOMES OUT THERE, deliberately. This table decides what happens next,
  // and nothing about the next step turns on WHY the look failed: whichever way it did, no claim
  // may be made about what the knowledge base holds. Who has to act about it is a different
  // question and it is not the router's, so the caller answers it out of what its own look
  // reported: a degraded search is the deployment's (`unavailable`), a relevance answer nobody
  // could read is the model's (`model-gave-up`). `agent-shapes.ts` carries the split, measured on
  // 2026-09-18, and the word here keeps meaning what this file always said it meant.
  | { kind: 'unavailable' }

// The sentence the two RETURNING rows of `UC-DOCAG-2` owe the user: "And the agent asks the user
// about further additions or removals" ends both the documented scenario and the not-found one.
//
// It lives here, beside the two steps that owe it, because a `RouteStep` is a decision and carries
// no user-facing text, and because one sentence with two homes drifts into two sentences.
// `DocAgentService` renders THIS constant into `followUp` on the `documented` and the `not-found`
// outcome; it does not spell a second copy of it.
export const FURTHER_CHANGES =
  'Is there anything else to add to this, or anything to remove from it?'

/**
 * The next step for one request.
 *
 * `supplied` is whether the user handed over the information to document. It is a parameter rather
 * than a field of `Intent` because it is a fact about what the request CARRIED, while the intent is
 * a reading of what the request SAID, and the caller is the only one that can see the first.
 *
 * `editable` is the same kind of parameter one step further out: whether any page the knowledge base
 * kept for this request carries a target this write path can address (`AgentPage.target`). The
 * caller is again the only party that can see it, and it is a fact about the material rather than a
 * judgement about it.
 */
export function routeRequest(
  intent: Intent,
  coverage: Coverage,
  supplied: boolean,
  // Defaulted to true, which is the row every caller stood on before this parameter existed: a
  // fixture built out of wiki pages, and a deployment whose corpus is the wiki it writes to. A
  // caller holding the pages answers it, and one that holds none changes nothing by leaving it.
  editable = true,
): RouteStep {
  // Row one. It is first, so it also wins the one overlap in the table: a question on a degraded
  // search is answered rather than refused. Row eight exists to stop a degraded search from
  // claiming a topic is undocumented or sending the agent into the code, and an answer does
  // neither. The answer lane reports its own gaps.
  //
  // IT IS ALSO THE ROW A CALLER CAN SEE COMING, and `DocAgentService.request` acts on that: the
  // verdict here reads the intent and nothing else, so a request read as a question is answered
  // before anything has searched, and the search and its relevance call are not spent on hits this
  // row drops unread. That is the same rule, applied earlier, rather than a second copy of it: the
  // table still decides for every request that reaches `proceed`, which is every change and every
  // resumed run.
  if (intent.kind === 'question') return { kind: 'answer' }

  // Row eight, before every change row: an unreadable knowledge base decides nothing about what the
  // knowledge base holds.
  if (coverage === 'cannot-look') return { kind: 'unavailable' }

  // Rows two to four. The verdict alone decides here, and `adds` and `removes` are deliberately not
  // read: the separator `UC-DOCAG-2`'s `Given` names is what the user said about the EXISTING
  // documentation, so a request to drop part of a page reaches this branch as `too-long` and a
  // request that judges nothing reaches it as `none` however it was phrased.
  if (coverage === 'documented') return documentedStep(intent, editable)

  // Rows five to seven, and the verdict is not read at all: there is no existing text to have a
  // verdict about. `readIntent` refuses a change that names no direction, so the fall-through is a
  // removal and never a request with nothing in it.
  if (intent.adds) {
    return supplied
      ? { kind: 'draft', direction: 'add', material: 'user-supplied' }
      : { kind: 'analyze-code' }
  }
  return { kind: 'not-found' }
}

// Rows two to four, for a change the knowledge base already documents.
function documentedStep(intent: Intent, editable: boolean): RouteStep {
  if (intent.verdict === 'too-thin') {
    // An addition beside a page this path cannot edit still drafts, and `intent.removes` is the
    // one thing that stops it: a request that expands AND cuts is a modification, and no wiki
    // this path holds carries the lines it would cut.
    return editable || !intent.removes
      ? { kind: 'draft', direction: 'add', material: 'existing-pages' }
      : { kind: 'not-editable' }
  }
  if (intent.verdict === 'too-long') {
    return editable ? { kind: 'report-then-draft', direction: 'remove' } : { kind: 'not-editable' }
  }
  return { kind: 'return-pages' }
}
