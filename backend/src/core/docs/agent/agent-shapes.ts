import type { AnswerCitation } from '../../kb/answer/answer.types'
import type { SearchResult } from '../../kb/kb-shape'
import type { Layer, WriteRefusal } from '../../kb/write/write-shapes'
import type { DeviationFinding } from './deviation'
import type { DraftView } from './draft-view'
import type { DocVerdict } from './intent'
import type { AgentPage } from './pages'
import type { RamificationsReport } from './ramifications'

// The documentation agent's shape file (`WP-40.5`). It plays the role `write-shapes.ts` plays for
// the write path and `kb-shape.ts` plays for the read path, with one narrowing: it declares ONLY
// what no module of this package owns.
//
// So the caller, the admission verdict, the request and the outcome live here, and nothing else
// does. `Coverage` belongs to `coverage.ts`, `Intent` and `DocVerdict` to `intent.ts`, `RouteStep`
// to `route.ts`, `AgentPage` to `pages.ts`, `DocLocation` to `locations.ts`,
// `RamificationsReport` to `ramifications.ts`, `DraftView` to `draft-view.ts`, `DeviationFinding`
// to `deviation.ts`, `RunRecord` to `run-store.ts` and `DEFAULT_RUN_TTL_MS` to
// `draft-lifecycle.ts`. A type declared both here and in its module compiles twice and meets only
// at the seam, which is the exact failure a shared shape file is supposed to prevent.
//
// The prose version, with the corpus references and the decision behind every choice, is
// `docs/superpowers/specs/2026-09-11-documentation-agent-design.md`. The corpus itself is
// `specs/pipeline/docag-documentation-agent.md` plus `UC-KNOW-2`, `UC-KNOW-3`, `UC-KNOW-8`,
// `UC-KNOW-10` and `UC-KNOW-11` in `specs/pipeline/know-knowledge-and-context-architecture.md`.
//
// `DocAgentRequest` and `DocAgentOutcome` at the bottom were written after the modules they name,
// because they reference `DocVerdict`, `AgentPage`, `RamificationsReport`, `DraftView` and
// `DeviationFinding`. They belong in THIS file and in no other: an outcome declared beside the
// front end that returns it is an outcome the other front end can answer differently.

// ---------------------------------------------------------------------------------------------
// The declared callers (`UC-DOCAG-1`)
// ---------------------------------------------------------------------------------------------

// Every declared kind as a runtime list, for the reason `write-shapes.ts` gives for `LAYERS`: a
// value that is a caller kind to the compiler and none of them at runtime is exactly what arrives
// over HTTP, and it has to be validated against something.
export const DOC_AGENT_CALLER_KINDS = ['page', 'session', 'pipeline-agent'] as const

export type DocAgentCallerKind = (typeof DOC_AGENT_CALLER_KINDS)[number]

// Who is asking. A CLOSED three-member kind, and the refused population is a MEMBER rather than the
// absence of one: `UC-DOCAG-1` names three callers and admits two, so the thing that gets refused
// has a name in the type and the refusal has something to match on.
//
// `username` sits on all three because two later facts need it. The chain opener is derived from it
// (`chainOpenerFor`), and the end of a run is reported to a person (`UC-KNOW-10`'s third scenario).
// On the page lane it is the authenticated HTTP identity; on the session lane it is the frozen MCP
// principal (`mcp-service`), which is the corpus's own shape rather than a gap: `UC-KNOW-10` says
// the workbench interface returns a draft and never a write, and a person authorizes it afterwards
// over the authenticated route.
//
// It is DECLARED, not authenticated, and the code cannot say so itself. Both MCP routes are
// unauthenticated (`gateway/mcp/mcp.controller.ts`), an attempt id is a label and not a credential,
// and a pipeline agent that simply posts to `/api/mcp` presents as a session and is admitted. So
// the refusal is a statement about a declared caller, never a security boundary. Closing that is a
// permission question in the gateway, which this package does not own.
export type DocAgentCaller =
  | { kind: 'page'; username: string }
  | { kind: 'session'; username: string }
  | { kind: 'pipeline-agent'; username: string }

// The callers admission lets through. `chainOpenerFor` takes THIS rather than `DocAgentCaller`, so
// the opener question cannot be asked about a caller that was refused: a pipeline agent has no
// chain, therefore no opener, and that is a fact the compiler holds rather than a branch somebody
// has to remember to write.
export type AdmittedCaller = Extract<DocAgentCaller, { kind: 'page' | 'session' }>

// Why a request did not start. Three causes and not one, because they send their reader to three
// different places: a pipeline agent has to stop calling, an absent or unrecognized kind is a front
// end that never declared itself, and a blank prompt is a request with nothing in it.
export type AdmissionRefusal = 'pipeline-agent' | 'undeclared-caller' | 'blank-prompt'

// The verdict of the boundary. `admitted` carries the NARROWED caller, so the one thing the service
// does next (open a chain under an opener) is typed by the same value that admitted it.
export type Admission =
  | { kind: 'admitted'; caller: AdmittedCaller }
  | { kind: 'refused'; reason: AdmissionRefusal }

// ---------------------------------------------------------------------------------------------
// What one call takes in
// ---------------------------------------------------------------------------------------------

export interface DocAgentRequest {
  // `undefined` is an undeclared caller and is refused. The field is required and its value is
  // optional on purpose: `POST /api/gateway/invoke` builds a context with no front end in it, so
  // the absent case is a real one that admission has to answer rather than a shape nobody can
  // construct.
  caller: DocAgentCaller | undefined
  // The user's own words. It becomes `ChainRecord.userPrompt`, which today has a reader and no
  // writer: `autoApprove` reads it to tell a human request from Station 6, and the review prompt
  // renders it. A BLANK one is refused at the boundary, because an empty string presents as the
  // documentation agent AND trips the removals-only auto-approval, which is the one path where no
  // reviewer reads the draft at all.
  prompt: string
  // The project this request documents, when it is about one. It selects the project's wiki from
  // `DocAgentOptions.projectWikis`; absent means the general wiki. A project with no declared wiki
  // is refused (`UnknownProjectWikiError`). Read on the call that OPENS a run: the run records the
  // wiki it was opened against, so a later call on that run cannot move it.
  project?: string
  // The user's verdict on the documentation that already exists (`UC-DOCAG-9`). Read by
  // `readIntent`, which treats an absent value as `none`.
  verdict?: DocVerdict
  // The information the user supplied themselves, when they did. It decides one row of the routing
  // table: an addition about an undocumented topic reaches the code analysis only when the user
  // supplied nothing (`UC-DOCAG-2`'s third scenario).
  //
  // BECAUSE it decides a row, the run HOLDS it for the life of a pause (`RunRecord.supplied`). A
  // front end that had to send it again with the answer to the agent's question is a front end that
  // can forget to, and forgetting moved the resumed request onto the other lane rather than losing
  // an attachment. The answer call may carry its own and then that one wins, because the person can
  // have more material by then.
  supplied?: string
  // `UC-DOCAG-3`, second scenario: the system the user named when the agent asked.
  system?: string
  // The caller asking for the code to be read for this request, which is the same field the
  // feedback lane already takes (`readFeedback`). It is the caller's own statement and never a
  // reading of their words, for the reason the feedback lane gives: the front end that showed them
  // the pages knows which button they pressed, and the alternative is a model round per request.
  //
  // IT REACHES ONE ROW, the documented plus too-thin one. That row reads the code only where the
  // pages RECORD where the topic lives, because nothing recorded means an analysis over every
  // configured root for a request that already holds its material; this flag is the person asking
  // for that read anyway, which is the one thing that makes it worth its minutes. The other rows
  // decide for themselves and ignore it: `analyze-code` reads the code in any case, and a lane with
  // no code to read has nothing to do with the flag.
  //
  // Absent is the behaviour every caller had before the field existed, and `undefined` is not
  // `false`: nothing downstream reads it as a refusal to analyse.
  needsCodeAnalysis?: boolean
  // The id of the ramifications report the user acknowledged. Until a removal names one, there is
  // no chain to reach.
  acknowledgedReport?: string
  // The id of the ANSWER the user asked to have documented, which is how the offer of an answered
  // run is taken up (`UC-DOCAG-7`, `AnsweredOutcome.answerId`).
  //
  // A FIELD OF ITS OWN, exactly as the acknowledgement beside it is, and for the defect that made
  // it necessary. Taking the offer up used to be "name the run and write anything at all": every
  // follow-up on a run holding an answer was read as "document that answer", `input.prompt` was
  // dropped unread, and a second question, a correction, a retry and a removal on that run all
  // silently drafted the OLD answer, chain, clone, minutes of model time and all. The run's held
  // answer is never cleared, so it repeated for as long as the run lived. An acceptance nobody can
  // tell from a new request is not an acceptance, so it is stated rather than inferred.
  //
  // THE ID AND NOT A FLAG, for `RamificationsReport.id`'s own reason: it names WHAT THE PERSON SAW.
  // A run can answer again (a resumed run re-reads its prompt), and a "yes" meant for the answer
  // they read must not draft the one that replaced it. A value naming another answer is refused
  // rather than drafted.
  acknowledgedAnswer?: string
  // The run this call continues. Absent opens a new one, which is what a first request does.
  //
  // TWO CALLS CONTINUE A RUN, and both of them are a person answering something the run already
  // holds, by naming the thing they are answering. The second call of a removal acknowledges the
  // report below; a call that takes up the offer of an answered run names the answer above, and the
  // draft is then written from that answer rather than from the words of the confirmation
  // (`DocAgentService.documentAnswer`). A run that holds neither, and a second text that names
  // neither, is refused rather than read as one of the two.
  //
  // It is what makes the two-call removal of `UC-DOCAG-5` reachable at all. The first call answers
  // `ramifications` with a `runId`, and the second call names THAT run beside the report id it
  // acknowledges, so `removalStep` compares the acknowledgement against the report the person
  // actually read. Without it every call opened a fresh run, the stored report was never read back,
  // and the acknowledgement could only match when the model happened to repeat itself word for
  // word: a removal never reached a draft, and every first call left a run the sweep then reported
  // as abandoned.
  //
  // A run the caller does not own, or one that has ended, is not resumed. The request then opens a
  // new run and answers with the report again, which is the same fail-closed direction the rest of
  // this package takes: no draft is produced out of an acknowledgement nothing can verify.
  run?: string
}

// ---------------------------------------------------------------------------------------------
// What one call answers
// ---------------------------------------------------------------------------------------------

// The topic documented in a source this write path cannot edit, in the shape a front end can act
// on. Two outcomes below carry it, because it is one fact read for two different next steps: the
// change that cannot be made here, and the addition that is drafted beside it. One declaration
// rather than two identical inline shapes, so the two cannot drift into two vocabularies for one
// thing.
//
// THE PAGES TRAVEL AS PAGES, and that is the whole reason this is not a sentence. `detail` names
// the source and the page in prose, which is what a caller that only prints text is owed; `pages`
// is the same set as data, so a front end can render the title as a link and the person can open it
// and make the change themselves. That is the point of telling them at all.
export interface DocumentedElsewhere {
  detail: string
  pages: AgentPage[]
}

// What every outcome that hands a draft over carries, declared ONCE for the three of them.
//
// `elsewhere` used to sit on `drafted` alone, and the other two lost the sentence: a chain that hit
// the feedback cap and a chain the two gates deadlocked both hand a real draft to a real person,
// and that draft is just as much an addition beside documentation this write path cannot edit. The
// person reading the capped one was told nothing about what it stands beside. Three inline copies
// of one optional field is how the first two drifted apart, so there is one declaration and the
// three members intersect with it.
//
// It is here rather than on `DraftView`, which is where one fact about one draft belongs:
// `draft-view.ts` is not this change's file to edit. Moving it there is a two-line change, and it
// is the better home, because a front end then reads one object rather than an outcome and a draft.
interface DraftCarrier {
  runId: string
  draft: DraftView
  // Present when the topic is documented in a source this write path cannot edit and the draft is
  // an addition BESIDE that documentation rather than a change to it. It is the other half of the
  // ruling of 2026-09-17: an addition that could sensibly live somewhere else goes there, and a
  // real placement beats a refusal.
  //
  // WITHOUT IT THE DRAFT IS A COPY NOBODY DECLARED. The measured page repeated the foreign one with
  // no link between the two and no word about it in the outcome, so the person could not tell an
  // addition beside an existing page from a page written from nothing. The draft itself now links
  // rather than repeats (`change-set-prompt.ts`), and this is the sentence that says so beside it.
  //
  // A MIXED SET REACHES IT TOO. It is set wherever the material holds a page out of reach, and no
  // longer only where NONE of them is editable: a search that returns one page of this wiki and one
  // of another source was drafted with nothing said about the second, and a removal over such a set
  // ends the topic in one place while it stands in the other.
  elsewhere?: DocumentedElsewhere
}

export type DocAgentOutcome =
  // Admission. It returns BEFORE a run record exists, which is why this is one of the two members
  // with no `runId`: no chain, no workspace, no draft and no model call.
  | { kind: 'refused-caller'; reason: AdmissionRefusal; detail: string }
  // A request that is nothing but a yes: a short reply naming nothing to document. It returns
  // before a run record exists as well, and for the same reason it carries no `runId`.
  //
  // MEASURED, and it is the agent's own offer being followed to the letter. The answered outcome
  // ended with "say so and I will prepare a draft", so the person said so, without a run and
  // without an acknowledgement. In the second campaign that call spent 628 seconds and handed over
  // a 9670 character wiki page about the confirmation sentence, approved by the doc-review agent,
  // whose own notes say the topic "is a conversational affirmation, not a subject". Re-measured on
  // 2026-09-18 it spent 170 seconds and ended on the empty change set (`nothing-to-write` since the
  // split below, and reported as `unavailable` on the day it was measured), with the authoring
  // model saying the same thing in its own words. Which of the two comes out is a dice roll, and
  // both of them are minutes of model time spent on a sentence that named nothing.
  //
  // ITS OWN MEMBER, and none of the four it could have been folded into says this. `refused-caller`
  // is the admission boundary, which judges WHO may call and reads the prompt only for being blank
  // (`admission.ts`); this call is from an admitted caller and carries text. `not-found` is a
  // reading that happened and found nothing, while nothing was searched here, because there is
  // nothing to search for. `refused-guideline` is a judgement about what a request would document,
  // and there is no request to judge. The three "nothing was written" members are each a step that
  // could not be taken, and every step here was skipped on purpose rather than failing:
  // `nothing-to-write` is the nearest of them and still says the agent read something and concluded
  // there was nothing in it, while nothing here was read at all.
  //
  // `detail` names the two things the reply is missing, which is what makes it actionable: the run
  // the answer was given on and the answer itself (`DocAgentService`'s `NAMES_NOTHING`).
  | { kind: 'names-nothing'; detail: string }
  // `UC-DOCAG-7`, second scenario. The offer is a sentence and not a draft: "the knowledge base
  // stays unchanged / And the agent offers to document the answer". `degraded` is carried through
  // rather than swallowed, so an answer built on an untrustworthy search says so.
  //
  // THE OFFER IS TAKEN UP BY NAMING `runId` AND `answerId` on a later request, and the answer and
  // its citations are held on that run so the draft is written from them. So this outcome is where
  // the material of a possible draft is settled, which is why nothing about the answer has to be
  // sent back.
  | {
      kind: 'answered'
      runId: string
      // The handle of THIS answer, for the follow-up that asks to have it documented
      // (`DocAgentRequest.acknowledgedAnswer`). The run id alone is not one: it names the
      // conversation and says nothing about which of its answers a "yes" is about, and a follow-up
      // that had only to name the run was every follow-up.
      answerId: string
      answer: string
      citations: AnswerCitation[]
      offer: string
      degraded?: NonNullable<SearchResult['degraded']>
    }
  // `UC-DOCAG-2`, first scenario. Whole pages, plus the question about further changes that both of
  // that use-case's returning scenarios owe the user.
  //
  // `summary` leads it, and it is REQUIRED rather than optional. A person who writes to an agent and
  // receives a list of documents has been handed the search back and asked to do the reading
  // themselves, which is what this row used to do. The sentence comes from the same call that
  // decided which of these pages document the topic at all (`relevance.ts`), so it is about the
  // pages below it and not a second opinion about them.
  | { kind: 'documented'; runId: string; summary: string; pages: AgentPage[]; followUp: string }
  | { kind: 'not-found'; runId: string; detail: string; followUp: string }
  // `UC-DOCAG-3`, first scenario. The run id is here because the answer resumes THIS run.
  | { kind: 'question'; runId: string; question: string }
  // `UC-DOCAG-5`. What the FIRST call of a removal returns instead of a draft.
  | { kind: 'ramifications'; runId: string; report: RamificationsReport }
  // The change has to happen in a page this write path cannot edit, so the agent does not make it
  // and names the source and the page instead (`route.ts`'s `not-editable` step). It is the ruling
  // of 2026-09-17 in one member: a change in an uneditable source cannot be made by the agent, and
  // the person is told plainly enough to go and make it themselves.
  //
  // ITS OWN MEMBER, and none of the four refusals beside it says this. `not-found` is a reading
  // that found nothing, and the documentation here EXISTS. `refused-guideline` and
  // `refused-deviation` are judgements about the request and about a draft, and nothing here was
  // judged. `refused-placement` is the layer round trip, an internal mismatch between a piece and a
  // path of a wiki this path does hold. `write-refused` is the gate's own refusal, and the gate was
  // never asked. `unavailable` is the closest and still wrong twice over: it means a step could not
  // be taken, while every step here was taken and answered, and it carries a sentence and no pages,
  // so the one thing a person needs (which page, where) could not be rendered as a link.
  //
  // MEASURED as the two defects it closes. An addition to a topic held in the foreign repository
  // came out as a new wiki page repeating that page almost verbatim, and a removal produced an
  // authoring answer that copied a whole foreign page into the wiki under a path that was a
  // document id.
  | ({ kind: 'not-editable'; runId: string } & DocumentedElsewhere)
  | ({ kind: 'drafted' } & DraftCarrier)
  | ({ kind: 'capped'; cap: number } & DraftCarrier)
  // The wiki moved while this run held a draft, and the work was brought onto the commit it now
  // stands on rather than thrown away (`WriteGateService.refresh`, the developer's ruling 3 of
  // 2026-09-17). `head` is that commit, and the draft is what came out of re-applying the work on
  // top of it, read by the doc-review agent a second time like any other draft.
  //
  // ITS OWN MEMBER, and `drafted` cannot stand in for it, which is the whole argument for adding one
  // rather than reusing the vocabulary. The call that produces this is `authorize`: the person asked
  // for the grant that lets their draft be written, and they are being handed a DRAFT instead. A
  // `drafted` answer says "here is a draft" and leaves the two facts that decide what they do next
  // unsaid, namely that the draft they read is not this one and that whatever they had authorized
  // before names nothing that exists any more (`Draft`'s id is the content hash over
  // `(wiki, base, patch)`, so a new base is a new id). Reading it as `drafted` is how a front end
  // ends up offering "authorize" over a draft nobody has looked at, which is the one thing the
  // ruling says must not happen: "a refreshed draft is a new draft: it has to be authorized again,
  // never carried over on the earlier authorization".
  //
  // `write-refused` carrying `stale-base` is the other candidate and it is the state this replaces:
  // it names the two commits and no draft at all, which is what a person was left with for as long
  // as the recovery had no caller.
  //
  // `detail` is the sentence, next to the draft rather than instead of it, for the reason every
  // other member here carries one: the shape says what happened and the sentence says what it means
  // for the person reading it.
  | ({ kind: 'refreshed'; head: string; detail: string } & DraftCarrier)
  // The two gates of the write path demanding the opposite of each other about one draft: a
  // mechanical check asks for something, the repair writes it, the doc-review agent refuses what
  // the repair wrote, and the check asks for it again. `DocAgentService.repaired` reads that shape
  // out of the rounds it has answered and stops rather than spending the rest of its bound on a
  // circle.
  //
  // ITS OWN MEMBER, because none of the three it could have been folded into says what happened.
  // `drafted` is what it used to answer, and there the only trace was a sentence at the head of
  // `repairNotes` under a draft that looks like any other flagged one, so the person read the
  // findings as work the agent had not finished. `write-refused` is one gate's refusal rendered,
  // and rendering either of these two alone states the half that the other one contradicts.
  // `unavailable` carries no draft and disposes the chain, so it would throw the authored work
  // away to report a disagreement about it.
  //
  // IT NAMES BOTH DEMANDS AND SETTLES NEITHER. `review` is why the reviewer refused the draft that
  // answered the checks, and the checks themselves are on `draft.checks`, structured, in the same
  // payload; which of the two gives way is the person's decision, and this member is what puts it
  // in front of them. The draft travels with it, flagged as it stands, so the work is theirs to
  // send feedback on or to abandon.
  //
  // IT USED TO CARRY A `check` STRING AS WELL, built by joining `page (check): detail` over the
  // very findings `draft.checks` carries beside it. Two renderings of one check is two truths about
  // it the day one of them is edited, and the joined one was the worse of the two: a front end that
  // wanted the page, the check or the detail apart had to take the sentence back to pieces.
  | ({ kind: 'deadlocked'; detail: string; review: string } & DraftCarrier)
  // `UC-DOCAG-4`'s first scenario and `UC-KNOW-11`'s first scenario, which are one gate at two
  // moments.
  | { kind: 'refused-guideline'; runId: string; detail: string }
  // `UC-KNOW-3`. Its OWN member and deliberately not folded into the guideline refusal: a page that
  // deviates without declaring what it overrides and a page the guidelines forbid outright are two
  // different things to read and two different things to fix.
  | { kind: 'refused-deviation'; runId: string; findings: DeviationFinding[] }
  // The `placeOf` / `assertPlacement` round trip: a piece authored as L3 that lands on an L5 path.
  // Without it nothing notices until a forced confirmation fails to appear.
  | { kind: 'refused-placement'; runId: string; path: string; authoredAs: Layer; pathLayer: Layer }
  // A refusal the write gate produced, rendered rather than reinterpreted. `UC-DOCAG-7`'s open
  // question answers per source and writes no compensating change.
  | { kind: 'write-refused'; runId: string; refusal: WriteRefusal }
  // THE THREE MEMBERS BELOW ARE ONE MEMBER SPLIT IN THREE, on 2026-09-18, and the split is the
  // whole point of them. All three say "nothing was written and the knowledge base is unchanged",
  // and that shared half is exactly the half a reader already knew. What they do NOT share is WHO
  // HAS TO ACT, and for as long as one kind carried all of them that line could only be got out of
  // `detail` by reading it, which no dashboard, no alert and no front end does.
  //
  // MEASURED in a live run on 2026-09-18: `unavailable` is declared in `route.ts` as "the knowledge
  // base could not be read", and a model that ran out of its budget, a CLI that died and an agent
  // that answered "there is nothing here to write" were all reported to the person under that
  // sentence. Two thirds of what a person saw as a broken deployment was a deployment in perfect
  // health.
  //
  // The line between them is not where the value was thrown but what it tells its reader to do, so
  // the names are the reader's and never the throw site's. Each carries what the one member
  // carried: the run it ended and the sentence for its own cause.
  //
  // The three causes that send their reader somewhere else still have members of their own and stay
  // out of all three: `not-found` is a reading that happened and found nothing
  // (`code-analysis.port.ts`'s `not-in-code` is its source), `write-refused` is the gate's own
  // refusal rendered rather than reinterpreted, and `not-editable` is the change that has to be
  // made in another source. The last one used to be a cause of the undivided member, and it left
  // with the ruling of 2026-09-17: nothing about it failed, and a person who has to edit a page
  // needs the page, which a `detail` string cannot hand them as a link.
  //
  // THE DEPLOYMENT IS AT FAULT AND AN OPERATOR HAS TO ACT. It keeps the name it had, so the word
  // that already meant "somebody has to go and look at this installation" goes on meaning exactly
  // that and nothing wider.
  //
  // WHAT REACHES IT: the knowledge base could not be searched, so coverage is unsettled
  // (`CANNOT_LOOK`); or the code could not be read because no root is configured, no code analysis
  // is bound, or the workspace call is not available on a root. Every one of them is a binding or a
  // setting, none of them is helped by asking again, and the person who asked cannot fix any of
  // them.
  | { kind: 'unavailable'; runId: string; detail: string }
  // THE MODEL DID NOT DELIVER, and nobody is at fault. Nothing is unbound and nothing is
  // misconfigured: a call that takes minutes ran out of its budget, the CLI died, or the answer
  // that came back could not be used. Asking again is a reasonable thing to do, which is the one
  // line that separates it from the member above, and it is the line a person needs before they
  // decide whether to file a ticket or press the button again.
  //
  // WHAT REACHES IT: the authoring call threw (the budget of `modelTimeoutMs` ran out, the CLI
  // died); the authoring answer stayed unreadable across `askedChangeSet`'s retry; the change set
  // parsed and named a piece the reader turned down; the workspace refused the change the agent
  // asked for, naming a page the clone does not hold, a line the page does not carry or a path
  // leaving the clone; the analysis of a repository threw or came back with notes nobody could use;
  // the relevance answer could not be read; the answer lane's stream ended early or produced no
  // text.
  //
  // IT IS NOT `unavailable` AND IT IS NOT A 500. A model that gave up is the normal weather of a
  // lane whose calls take minutes, and reporting it as either of those tells a person something
  // false about a machine that is working.
  | { kind: 'model-gave-up'; runId: string; detail: string }
  // THE AGENT ANSWERED, AND THE ANSWER IS THAT THERE IS NOTHING TO WRITE. Not a fault at all, in
  // this deployment or in the model: it is an ordinary end of the conversation, and the person
  // reading it is being told what the agent concluded rather than what went wrong.
  //
  // WHAT REACHES IT: a change set that parsed and names no piece, which is the agent saying it
  // found nothing to change and is where its own notes are worth most (a model that asked a
  // question instead of writing pieces lands here with the question in `detail`); and a draft whose
  // wiki moved underneath it where the disagreement could not be settled, either because a settling
  // pass was made and the wiki still disagrees or because the pages it disagrees about are not in
  // the workspace to be shown to anyone.
  //
  // THE SECOND GROUP IS THE BORDERLINE ONE and it is here on purpose. Nothing about it is a fault:
  // a wiki moving under a draft is a thing that happens, the work is in the workspace as it stands,
  // and what comes next is the person's reading rather than an operator's. That is `deadlocked`'s
  // species, and `deadlocked` is answered as an outcome and not as a failure.
  | { kind: 'nothing-to-write'; runId: string; detail: string }
