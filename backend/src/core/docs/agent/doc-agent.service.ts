import { Inject, Injectable, Logger } from '@nestjs/common'
import { parseFrontMatter } from '../../kb/front-matter'
import { KbReadService } from '../../kb/kb-read.service'
import { GENERAL_WIKI } from '../../kb/write/layer'
import {
  comparableWikis,
  wikiDocumentId,
  WRITE_CORPUS,
  type WriteCorpusPort,
} from '../../kb/write/write-corpus'
import { WriteGateService } from '../../kb/write/write-gate.service'
import type { AuthorizeOutcome } from '../../kb/write/write-shapes'
import {
  admittedTextGeneration,
  type TextGenerator,
} from '../../../runtime/agt/admitted-text-generation'
import { IN_PROCESS_AGENTS } from '../../../runtime/agt/in-process-agents'
import { ABANDON_NOTICES, type AbandonNoticePort } from './abandon-notice'
import { admitRequest, chainOpenerFor } from './admission'
import type {
  AdmittedCaller,
  DocAgentCaller,
  DocAgentOutcome,
  DocAgentRequest,
} from './agent-shapes'
import { ambiguityOf } from './ambiguity'
import { AnswerLane, namesNothingToDocument } from './answer'
import { CODE_ANALYSIS, type CodeAnalysisPort } from './code-analysis.port'
import { coverageOf } from './coverage'
import { DocAgentDrafting } from './doc-agent.draft'
import {
  ForeignRunError,
  NAMES_NOTHING,
  NO_SUCH_ANSWER,
  NoDraftOnRunError,
  NoDraftYetError,
  NoPendingQuestionError,
  REFUSAL_DETAIL,
  UNRELATED_RUN,
  UnrelatedRunError,
} from './doc-agent.errors'
import {
  isAuthored,
  mergePages,
  pagesOfDraft,
  recordedCodePaths,
  systemsKnownTo,
  type CodeNotes,
  type DraftPlan,
  type Looked,
} from './doc-agent.helpers'
import { DocAgentLanes } from './doc-agent.lanes'
import { DOC_AGENT_OPTIONS, targetWikiOf, type DocAgentOptions } from './doc-agent.options'
import { DocAgentQa } from './doc-agent.qa'
import { sweepRuns, type SweepOutcome } from './draft-lifecycle'
import { judgeRequest, type GuidelineAsk } from './guideline-gate'
import { readFeedback, readIntent, type FeedbackDirection, type Intent } from './intent'
import { INTENT_SYSTEM, renderIntent } from './intent-prompt'
import { pagesOf, type AgentPage } from './pages'
import { pendingQuestionOf } from './pending-question'
import { readRelevance, UNREADABLE_RELEVANCE_DETAIL, UnreadableRelevanceError } from './relevance'
import { RELEVANCE_SYSTEM, renderRelevance } from './relevance-prompt'
import { FURTHER_CHANGES } from './route'
import { RUN_STORE, UnknownRunError, type RunRecord, type RunStorePort } from './run-store'
import { readSystems, renderSystems, SYSTEMS_SYSTEM } from './topic-prompt'
import { topicQueryOf } from './topic-query'
import { NodeWorkspaceFiles, type WorkspaceFilesPort } from './workspace-files'

// The documentation agent's impure half (`WP-40.5`). It sequences the decisions and owns none of
// them: every judgement below is a call to a pure function with a fixture of its own, every draft
// goes through `WriteGateService`, every run lives in `RUN_STORE`, and every file is written
// through a `WorkspaceFilesPort`.
//
// Three things it deliberately does NOT do, and each of them is a thing that already has exactly
// one owner:
//
//   * **It never calls `DocReviewPort`.** The review runs inside `WriteGateService.draft`, on the
//     draft that call produced. A second reader here would produce a second verdict about one
//     draft, and `decideWrite` reads the stored one.
//   * **It never counts a round.** The feedback budget of `UC-KNOW-30` is spent by
//     `WriteGateService.draft` and by nothing else. A counter here would be the double count that
//     file already records as a fixed defect, arriving from a new direction.
//   * **It mints no grant and writes no wiki.** `authorize` and `dispose` below are one call each
//     for that reason.

// The wiki this agent works in. `DocAgentRequest` names none, on purpose: where a piece of text
// belongs is `placeOf`'s answer out of the existing structure and the layer table (`UC-KNOW-2`),
// so a caller-chosen wiki would be the caller picking the layer. The general wiki is the one name
// every deployment answers to and the default `readKbWriteConfig` itself falls back to; a topic
// whose only location is a project wiki is reported and never drafted, because `DocLocation.page`
// is absent for it.
// The wiki is the DEPLOYMENT's, not the caller's: it arrives on `DocAgentOptions.wiki` and defaults
// to the general one, so a workbench pointed at a project's wiki drafts that project's L2 and L3
// pages while a caller still cannot pick a layer by naming a wiki. One wiki per service instance,
// read inside the class as `this.options.wiki` and `this.workingWikis`.

@Injectable()
export class DocAgentService {
  // NO MAP OF CHAIN ROOTS HERE, and that absence is the state this service deliberately does not
  // keep. The workspace root is `WriteGateService`'s: it holds the clone, `openChain` puts it in
  // its own map before handing it back, and `rootOf` answers for exactly the chains that map holds.
  // A copy here would answer the same thing twice and diverge the first time the two parted
  // company, which is what a chain outliving one call is: the gate forgets a workspace BEFORE it
  // awaits the teardown, so a teardown that throws left the copy pointing at a tree that is being
  // removed, and `author` read the copy first and authored into it.

  // The model call the guideline gate makes, bound once. The gate takes it as a parameter so its
  // own fixtures can hand it a spy; here it is the one text generator this service was given.
  private readonly logger = new Logger(DocAgentService.name)
  private readonly ask: GuidelineAsk
  // The flows this service sequences, each in a sibling file and built below over this service's
  // own fields: plain classes and not providers, so the DI graph is this constructor's alone.
  private readonly drafting: DocAgentDrafting
  private readonly qa: DocAgentQa
  private readonly lanes: DocAgentLanes

  constructor(
    // By type and not by token: `WriteGateService` is a class, and the module that PROVIDES it is
    // `KbWriteModule` (`core/kb/write/kb-write.module.ts`). Importing the class is a core-to-core
    // import; the provider arrives through the app module of `src/doc-agent-api/`.
    private readonly gate: WriteGateService,
    @Inject(WRITE_CORPUS) private readonly corpus: WriteCorpusPort,
    private readonly read: KbReadService,
    // The answer lane, which is where `ANSWER_GENERATOR` is injected. The service never touches the
    // generator itself: the lane holds nothing that can write, and that is asserted about the lane.
    private readonly answers: AnswerLane,
    // UC-OPS-11: every model call of this agent goes through the admission for its register row
    // (`say` below is the one place they are made). A refusal throws the "model unavailable"
    // exception, the same as a model that is not there.
    @Inject(admittedTextGeneration(IN_PROCESS_AGENTS.documentation))
    private readonly textgen: TextGenerator,
    @Inject(CODE_ANALYSIS) private readonly code: CodeAnalysisPort,
    @Inject(RUN_STORE) private readonly runs: RunStorePort,
    @Inject(ABANDON_NOTICES) private readonly abandoned: AbandonNoticePort,
    // By CLASS token, so no second token is minted for one implementation. The field's type is the
    // PORT, so a test hands in a recorder and this service has no path to `node:fs` at all.
    @Inject(NodeWorkspaceFiles) private readonly files: WorkspaceFilesPort,
    @Inject(DOC_AGENT_OPTIONS) private readonly options: DocAgentOptions,
  ) {
    // Every model call of this agent carries the same budget, including the gate's: it is a
    // ceiling and not a wait, so a small call pays nothing for a number a page-sized one needs.
    this.ask = (system, userText) => this.say(system, userText)
    const wikis = (): string[] => this.workingWikis
    const draft = (run: RunRecord, input: DocAgentRequest, plan: DraftPlan) =>
      this.drafting.draft(run, input, plan)
    this.drafting = new DocAgentDrafting(
      this.gate,
      this.corpus,
      this.runs,
      this.files,
      this.logger,
      this.ask,
      wikis,
    )
    this.qa = new DocAgentQa(
      this.answers,
      this.read,
      this.runs,
      this.gate,
      this.ask,
      () => this.wikiPages(),
      draft,
    )
    this.lanes = new DocAgentLanes(
      this.corpus,
      this.runs,
      this.logger,
      this.ask,
      wikis,
      (topic, pages, system) => this.codeNotes(topic, pages, system),
      (run, prompt) => this.qa.answerFor(run, prompt),
      draft,
    )
  }

  // The wiki this instance works in, plus the general one beside it: the pair comparableWikis
  // answers, and the pair every corpus read of this service uses.
  private get workingWikis(): string[] {
    // The declared project wikis ride along, so a run opened against one finds its own pages in the
    // corpus as well as the general wiki's. The run's wiki still comes first, per `comparableWikis`.
    const projects = Object.values(this.options.projectWikis ?? {})
    return [...new Set([...comparableWikis(this.options.wiki, GENERAL_WIKI), ...projects])]
  }

  // One request, from its caller to whatever that request turns out to be.
  async request(input: DocAgentRequest): Promise<DocAgentOutcome> {
    // FIRST, and it returns before a run record exists. `UC-DOCAG-1` says the refused call "starts
    // no run of the documentation agent" and "produces no draft", so a record written here and
    // removed later would be the scenario failed and then repaired. `admitRequest` and not `admit`:
    // the blank prompt is judged at the same boundary as the caller.
    const admission = admitRequest(input.caller, input.prompt)
    if (admission.kind === 'refused') {
      return {
        kind: 'refused-caller',
        reason: admission.reason,
        detail: REFUSAL_DETAIL[admission.reason],
      }
    }
    const caller = admission.caller

    // ONE REQUEST IS READ FROM ONE TEXT, and this is where that text is settled, before anything
    // reads either of the two. A call that continues a run carries a prompt of its own beside the
    // one the run was opened for, and every step below picks one of them: the intent, the search
    // and `topicOf` take the call's, while the chain, the analysis and the change-set prompt take
    // the run's. With both texts in play one request was two.
    //
    // TWO SHAPES CARRY TWO TEXTS LEGITIMATELY, and in both of them the run's text is the request:
    // the acknowledging second call of a removal, where the person is acknowledging a report about
    // the request they made, and the call that takes up the offer of an answered run, where they
    // are accepting a draft of the answer they were given. In both the second text is an answer and
    // not a new subject. Every other resumed call is refused below.
    const resumed = await this.resumedRun(input, caller)

    // THE SECOND SHAPE WHERE TWO TEXTS ARE LEGITIMATE, and it is the same shape as the removal's:
    // the run holds what this call is about, so the call's own words are an answer and not a new
    // subject. Here the run holds the ANSWER the person asked to have documented, and the offer
    // that ends every answered outcome is what they are taking up.
    //
    // THE ACCEPTANCE IS NAMED AND NEVER INFERRED, and this branch used to infer it from the shape
    // of the call alone: any follow-up naming a run whose `answered` was set went to
    // `documentAnswer`, which reads only the run and drops `input.prompt` unread. So a second
    // question, a correction ("no, document X instead"), a retry and a removal on that run all
    // silently drafted the OLD answer, with a chain, a full wiki clone and minutes of model time
    // behind it, and nothing in the outcome said the person's words had not been read. The held
    // answer is never cleared, so it happened again on every further call. `requireOneRequest`, the
    // guard that exists against exactly one request being read from two texts, was skipped for it.
    //
    // Now the person names the answer (`acknowledgedAnswer`), as the second call of a removal names
    // the report, and a second text that names nothing is refused below rather than drafted.
    //
    // Before `requireOneRequest`, because that refusal is what a run holding nothing owes a
    // follow-up and this call named something the run does hold. Before the intent reading as well,
    // so no model call is spent reading a confirmation sentence as though it were the request.
    if (input.acknowledgedAnswer !== undefined) {
      const held = resumed?.answered
      // A MISMATCH IS REFUSED AND NOT RE-ANSWERED, which is where this parts company with
      // `removalStep`'s reading of a mismatched report id. There the honest answer is the first
      // call again, because a report can be rendered again; here there is nothing to send again,
      // and treating the "yes" as a fresh request is the measured defect itself, a page authored
      // about the confirmation sentence. The refusal names neither the run nor its owner, for
      // `requireRequester`'s reason: a run id is a handle and never a permission.
      if (resumed === undefined || held?.id !== input.acknowledgedAnswer) {
        throw new UnrelatedRunError(NO_SUCH_ANSWER)
      }
      return this.qa.documentAnswer(resumed, held, input)
    }

    this.requireOneRequest(resumed, input)
    const effective: DocAgentRequest =
      resumed === undefined ? input : { ...input, prompt: resumed.userPrompt }

    // A REQUEST THAT IS NOTHING BUT A YES NEVER BECOMES A PAGE, and this is where that is settled:
    // after the two shapes that legitimately carry a confirmation (the acknowledged report above
    // and the acknowledged answer above it), and before the intent reading, so not one model call
    // is spent on it, no run is opened and no chain exists.
    //
    // THE OTHER DOOR OF THE SAME DEFECT. The offer invited a plain "say so", and a person who did
    // exactly that, without the run id, walked past `requireOneRequest`: it returns at once when no
    // run is named, so the confirmation travelled on as an ordinary addition request. MEASURED
    // twice against the running deployment, and the two runs ended differently, which is the point:
    // 628 seconds and a reviewer-approved 9670 character page about the confirmation sentence in
    // the campaign, 170 seconds and an `unavailable` whose detail was the authoring model saying
    // "the topic given is the conversational fragment ... not a subject" on 2026-09-18. The page is
    // one dice roll of the same call.
    //
    // `namesNothingToDocument` IS NOT A MODEL and deliberately not the intent reading, which is
    // already a model call and has no member for "this names nothing": the subject of a request is
    // decided by `topicQueryOf` in this repository, and what is missing here is that subject.
    //
    // It judges `effective.prompt`, which is the RUN's text on a resumed call: a run is opened for a
    // request that named something, so a confirmation sent on one is judged as what the run is
    // about rather than as the words of the reply.
    if (namesNothingToDocument(effective.prompt)) {
      return { kind: 'names-nothing', detail: NAMES_NOTHING }
    }

    const intent = await this.intentOf(effective)
    const run = resumed ?? (await this.openRunFor(effective, caller))

    // THE QUESTION LANE SPENDS NOTHING BELOW, so it leaves here rather than travelling through the
    // gate and the search to be answered at the far end. `routeRequest`'s first row answers a
    // question before it reads the coverage, the gate judges what a request CHANGES and a question
    // changes nothing, and `AnswerLane.answer` searches for its own material out of the prompt. So
    // every hit `look` returned on this lane was ranked, paid for with the relevance model call and
    // then dropped unread. Read out of this file rather than timed, beside the measurement that the
    // gate's own ordering comes from: the retrieval ranks and cuts with no threshold under it, so a
    // question with hits always paid for the relevance call as well.
    //
    // The run is opened above and the answer carries its id, exactly as `proceed` answers it: the
    // offer to document the answer is what a later call continues, and it continues a run.
    if (intent.kind === 'question') return this.qa.answerFor(run, effective.prompt)

    // THE GATE BEFORE THE SEARCH, and the two are in this order rather than the other one because
    // `judgeRequest` reads `{text, direction, moment}` and nothing else: no page the knowledge base
    // returns can change its verdict. Searching first spent a hybrid search and, whenever it came
    // back with hits, the relevance model call of `look` on a request that was about to be refused
    // anyway, and hits are effectively guaranteed since the retrieval ranks and cuts with no
    // threshold under it. MEASURED against the running deployment: four refused requests, each of
    // them paying for a search and a model call whose answer was then discarded.
    //
    // The run is opened above and not here, because `refused-guideline` names one: the refusal is
    // still an outcome of a request this agent accepted, and the run is what a front end addresses
    // it by. Nothing else of the request has been spent at that point.
    //
    // The guideline gate runs on the REQUEST and before anything is drafted (`UC-DOCAG-4`,
    // `UC-KNOW-11`). A removal short-circuits to allowed inside the function, so the asymmetry is
    // one function with two branches rather than a branch here.
    //
    // ANYTHING THAT ADDS IS JUDGED AS AN ADDITION, and `removes` does not get a say. A request can
    // do both: `intent-prompt.ts` tells the model so and `readIntent` accepts the answer, so the
    // mixed request is reachable. Reading the direction off `removes` sent such a request into the
    // short-circuit, where the gate allows it with no model call, and its addition half then
    // reached a draft that nothing had weighed against the guidelines. The override of
    // `UC-DOCAG-4` runs in ONE direction: the removal half rides free either way, and the free
    // half must never carry the judged half past the gate with it.
    const verdict = await judgeRequest(
      { text: effective.prompt, direction: intent.adds ? 'add' : 'remove', moment: 'request' },
      this.ask,
    )
    if (verdict.kind === 'refused') {
      return { kind: 'refused-guideline', runId: run.run, detail: verdict.detail }
    }

    // THE SEARCH, and it is here rather than higher up because everything above decides without it
    // and the step below cannot: `systemsKnownTo(looked.pages)` reads the pages it returns.
    const looked = await this.look(effective.prompt, caller.username)

    // `UC-DOCAG-3`. The model LISTS the systems and `ambiguityOf` is the only thing that turns a
    // list into a next step, so nothing here picks. The question holds no chain, so nothing is
    // opened and nothing is spent while it waits.
    //
    // THREE SOURCES for the known systems, because the pages a search returned are not the whole of
    // what this deployment can document. The wiki's own pages carry a code-path record and are read
    // here without a search (`wikiPages`), so a request whose search found nothing can still be
    // recognised as ambiguous; the searched pages come first, since they are the ones about this
    // topic. It costs one corpus read per change request, which is the read `author` and `removal`
    // already make on the same lanes.
    //
    // The third source is the deployment's own: the repositories of `CODE_SEARCH_ROOTS`, by name on
    // `DocAgentOptions.codeRepositories`. Without it the ask-back was unreachable in practice
    // rather than in principle, and that is the difference between this list and the two above: the
    // ingested corpus declares no code path on any page (`kb-shape.ts`), so on a deployment whose
    // wiki carries no record either, `known` was empty, `readSystems` dropped every name the model
    // listed and `ambiguityOf` answered `unconstrained` on every request there was. The
    // repositories this deployment is pointed at are systems it can document whether or not
    // anything has been written about them yet, which is exactly the case where a person is worth
    // asking.
    const known = systemsKnownTo(
      [...looked.pages, ...(await this.wikiPages())],
      this.options.codeRepositories ?? [],
    )
    const candidates = readSystems(
      await this.say(SYSTEMS_SYSTEM, renderSystems({ prompt: effective.prompt, known })),
      known,
    )
    const ambiguity = ambiguityOf(candidates, effective.system)
    if (ambiguity.kind === 'ambiguous') {
      // The question and the candidates an answer is checked against are rendered once, by
      // `pendingQuestionOf`, and the store holds that one value. Two renderings would let the
      // words the user reads and the list their answer is matched against come apart.
      const pending = pendingQuestionOf(ambiguity.candidates)
      await this.runs.awaitAnswer(run.run, pending)
      return { kind: 'question', runId: run.run, question: pending.question }
    }
    // The system this request turns out to be about. `settled` and never `effective.system`: the
    // canonical spelling is the candidate's, so everything downstream compares a name that came
    // from the same place (`ambiguity.ts`). `unconstrained` leaves it absent, which is the member
    // that never carries a system, and it is what narrows the work in `proceed`.
    const settled = ambiguity.kind === 'settled' ? ambiguity.system : undefined

    return this.lanes.proceed(run, effective, intent, looked, settled)
  }

  // The answer of the user resumes the SAME run, which is the scenario's own word. It never
  // re-enters `request()`: a second entry would open a second run, and the first would then be
  // ended by the sweep under a user who had answered.
  //
  // `supplied` IS HELD ON THE RUN and no longer asked for again. This comment used to argue the
  // opposite, that a run record holds a prompt and no attachment, so a front end that handed over
  // material hands it over again; the developer overruled it on 2026-09-17 and the argument that
  // decided it is in the run record's own field. `routeRequest` reads the presence of this text as
  // the switch between drafting from what the person supplied and sending the request into the
  // code analysis, so re-offering made a front end that forgot to send it again move the resumed
  // run onto another lane, silently and after the person had already handed the material over.
  //
  // THE ANSWER CALL STILL WINS when it carries one: the person can have more material by the time
  // they answer, and the newer text is the one they mean.
  //
  // `needsCodeAnalysis` IS still re-offered, and that is now a difference rather than a pair. It is
  // not material, it is a request to spend an analysis on this round, and the round it asks about
  // is the one the front end is making. A run record does not hold it, so a request that asked for
  // the code to be read says so again with the answer.
  async answerQuestion(input: {
    run: string
    actor: string
    answer: string
    supplied?: string
    needsCodeAnalysis?: boolean
  }): Promise<DocAgentOutcome> {
    const held = await this.requireRun(input.run)
    this.requireRequester(held, input.actor)
    if (held.pending === undefined) {
      throw new NoPendingQuestionError(
        'This run is not waiting on a question, so there is nothing for an answer to resume.',
      )
    }

    // An answer naming none of the candidates leaves the request ambiguous, and the same question
    // goes back. `ambiguityOf` owns that rule; this branch only renders it.
    const ambiguity = ambiguityOf(held.pending.candidates, input.answer)
    if (ambiguity.kind !== 'settled') {
      return { kind: 'question', runId: held.run, question: held.pending.question }
    }

    // `resume` is the store's transition: it clears the question and the pending candidates and
    // records the system the answer named, on the SAME run.
    const run = await this.runs.resume(held.run, ambiguity.system)
    // The material this resumed request carries, settled once. `resume` MERGES rather than
    // replacing, so the record still holds what the first call supplied; the answer call's own text
    // wins over it because the person can have more material by now.
    const supplied = input.supplied ?? run.supplied
    // THE SAME REQUEST, rebuilt out of the run it paused in. Everything the first call carried and
    // the agent has not yet consumed travels with it, because "the agent continues the work" is
    // about the work the question interrupted and not about a new request that happens to share a
    // prompt. The verdict is the field that decides which lane that work takes (`UC-DOCAG-9`), and
    // dropping it routed the resumed request on a model's reading of words the user had already
    // judged: a page they had called too long came back read aloud to them instead of reaching the
    // removal report they were owed.
    const request: DocAgentRequest = {
      caller: { kind: run.caller, username: run.requestedBy } as DocAgentCaller,
      prompt: run.userPrompt,
      system: ambiguity.system,
      ...(run.verdict === undefined ? {} : { verdict: run.verdict }),
      // THE MATERIAL SURVIVES THE PAUSE, and the answer call's own wins over it. Both halves are
      // one line: the run holds what the first call handed over, and a `supplied` on this call is
      // newer material from the same person about the same request.
      ...(supplied === undefined ? {} : { supplied }),
      ...(input.needsCodeAnalysis === undefined
        ? {}
        : { needsCodeAnalysis: input.needsCodeAnalysis }),
    }
    const intent = await this.intentOf(request)
    // THE SETTLED SYSTEM TRAVELS INTO THE WORK, as the last argument. The second look still searches
    // the prompt the user typed, because the answer named a system and did not restate the request;
    // what the system does is narrow what that search produced, in `proceed`. Recording it on the
    // run and rebuilding the work without it was the whole of "the agent continues on the named
    // system" being bookkeeping: the same pages, the same topic and the same fall-back analysis as
    // before the question.
    return this.lanes.proceed(
      run,
      request,
      intent,
      await this.look(run.userPrompt, run.requestedBy),
      ambiguity.system,
    )
  }

  // One round of feedback on one draft, addressed by the PAIR: two chains can hold a byte-identical
  // draft, and an id alone would spend one chain's round on the other's draft.
  async feedback(input: {
    caller: DocAgentCaller | undefined
    chain: string
    id: string
    prompt: string
    // What this round does to the documentation, when the caller said. It is the caller's own
    // statement and never a reading of their words: this lane has no intent call, so the only other
    // way to it is a model round on every piece of feedback, and the front end that showed them the
    // draft already knows which button they pressed. Absent reads as `add` (`readFeedback`).
    direction?: FeedbackDirection
    needsCodeAnalysis?: boolean
  }): Promise<DocAgentOutcome> {
    const admission = admitRequest(input.caller, input.prompt)
    if (admission.kind === 'refused') {
      return {
        kind: 'refused-caller',
        reason: admission.reason,
        detail: REFUSAL_DETAIL[admission.reason],
      }
    }
    const run = await this.runOfDraft(input.chain, input.id)
    this.requireRequester(run, admission.caller.username)

    // THE DIRECTION COMES FROM THE CALLER, and this line used to hand `readFeedback` a value it had
    // derived from the code-analysis flag: both of its branches ended at `add`, so the direction was
    // a constant wearing an expression. Two things then went wrong for a removal, and both were
    // measured on the running deployment. The gate judged it as an addition, which costs the model
    // call `guideline-gate.ts` states a removal does not owe and puts an addition verdict in front
    // of a request the guidelines have nothing to say about; and `renderChangeSet` printed "Add to
    // the documentation." above the person's own removal sentence.
    const feedback = readFeedback({
      text: input.prompt,
      direction: input.direction,
      needsCodeAnalysis: input.needsCodeAnalysis,
    })
    // BEFORE the gate spends a round, so a refused piece of feedback costs nothing of
    // `UC-KNOW-30`'s budget (`UC-KNOW-11`, first scenario).
    const verdict = await judgeRequest(
      { text: feedback.text, direction: feedback.direction, moment: 'feedback' },
      this.ask,
    )
    if (verdict.kind === 'refused') {
      return { kind: 'refused-guideline', runId: run.run, detail: verdict.detail }
    }

    // NO SEARCH ON THIS LANE, and that is `UC-DOCAG-6`'s own shape rather than a saving: feedback
    // resumes a run that already holds a chain, a workspace and a draft, so the material is in hand
    // and a second trip to the knowledge base would answer a question nobody asked, with the
    // ranked hits of the ORIGINAL prompt, which is not what the user just said.
    //
    // THE MATERIAL IS THE DRAFT, and it used to be the write corpus. The corpus is the wiki as it
    // stood before the chain was opened: it holds the pre-draft version of a modified page and
    // NOTHING AT ALL for an added one. So a user who gave feedback on a page the agent had just
    // written was answered by a model that could not see that page, and "the agent implements the
    // feedback" (`UC-DOCAG-6`) came out as a rewrite from nothing. MEASURED: such a round ran past
    // a five-minute budget and failed the request, because the model was authoring a whole document
    // rather than revising one.
    //
    // BOTH, and the draft first. The draft is what the feedback is about; the corpus is every other
    // page of the wiki, and a round of feedback reaches for those as soon as it says anything about
    // the rest of the knowledge base. MEASURED, with the draft alone: asked to remove two pages the
    // corpus holds, the model answered "I could not read the two placeholder files (they aren't on
    // disk here), so I'll base the removals on their standard placeholder content" and invented the
    // lines it was removing. A page the agent may delete is a page it has to be shown.
    //
    // The draft's version wins where both hold a path, because that is the text the user is looking
    // at and the corpus copy is the same page one draft ago.
    const held = await this.gate.draftOf(input.chain, input.id)
    const pages = mergePages(held === undefined ? [] : pagesOfDraft(held), await this.wikiPages())
    // The topic of a revision is the FEEDBACK and not the request the run started from. "The agent
    // analyzes the code again" is about what the user just asked for, so an analysis sent under
    // `run.userPrompt` would re-run the first look and report the same notes, which reads as a
    // second analysis and is not one.
    // The SCOPE, though, is still the system the run settled on: a second analysis about a system
    // the person did not choose is the defect `UC-DOCAG-3` exists against, arriving one lane later.
    // `run.system` is absent for every run that never asked, and the scope is then what it was.
    const notes = feedback.needsCodeAnalysis
      ? await this.codeNotes(feedback.text, pages, run.system)
      : undefined
    if (notes !== undefined && notes.kind !== 'analyzed') {
      // The three refusals answer differently here, and none of them spends a round: the draft in
      // hand is untouched and the person can send feedback on it again. `unavailable` is this
      // deployment being unable to read code at all; `model-gave-up` is the reading having been
      // attempted and the model not delivering; `not-in-code` is the reading having happened and
      // the repositories not holding what the feedback asks for, which is the same thing the
      // request lane answers as `not-found`. Writing the revision anyway would be the defect of
      // `code-analysis.port.ts` arriving one lane later: a page written out of an absence.
      return notes.kind === 'not-in-code'
        ? { kind: 'not-found', runId: run.run, detail: notes.detail, followUp: FURTHER_CHANGES }
        : { kind: notes.kind, runId: run.run, detail: notes.detail }
    }

    // ONE PLAN, BOUND ONCE, and it used to be the same object literal typed out twice: once for the
    // authoring call below and once for the repair loop under it. Two copies of a seven-field value
    // is one copy gaining the eighth field on its own, and the repair round would then author
    // against a plan the first round did not have. The lanes are the same round of work, so they
    // read the same value.
    const plan: DraftPlan = {
      topic: feedback.text,
      direction: feedback.direction,
      material: 'existing-pages',
      pages,
      // The draft's own pages, named so the prompt does not present the text of an earlier round as
      // documentation the wiki stores. `mergePages` put them in `pages` above and nothing in an
      // `AgentPage` says which producer it came from, so the paths have to travel beside them.
      ...(held === undefined ? {} : { drafted: held.pages.map((page) => page.path) }),
      ...(notes === undefined ? {} : { notes: notes.notes }),
      // The system the run settled on, for the scope reason above: a revision authored without it
      // is the request lane's defect arriving one round later.
      ...(run.system === undefined ? {} : { system: run.system }),
    }
    const revision = await this.drafting.author(run, input.chain, plan)
    if (!isAuthored(revision)) {
      return revision
    }

    // The round is spent inside the gate, and this call counts nothing of its own. A revision the
    // mechanical checks flag goes back to the agent exactly as a first draft does: a revision is a
    // draft, it is refused at the same place, and the repair costs no round of `UC-KNOW-30` for the
    // same reason.
    return this.drafting.recordDraft(
      run,
      input.chain,
      await this.drafting.repaired(
        run,
        input.chain,
        plan,
        undefined,
        await this.gate.feedback({
          chain: input.chain,
          id: input.id,
          actor: run.openedBy,
          // THE WORDS OF THIS ROUND, so the reviewer of the revision judges it against what was
          // just asked for. Without them the review reads `ChainRecord.userPrompt` alone, which is
          // written once when the chain is opened and by no later path, so a removal the person
          // asked for in this round is read as a removal nobody asked for: `review-prompt.ts` makes
          // the request load-bearing for every removal it judges. The gate holds the rounds beside
          // the workspace and renders them as their own block, and the opening prompt stays what it
          // was, because one chain still descends from one request.
          text: feedback.text,
        }),
        revision.notes,
      ),
      // The draft this feedback was given on, so the answer can say what THIS ROUND changed. The
      // base diff cannot: it is taken against the wiki as it stood before the chain was opened,
      // so a round that cuts two paragraphs out of a page the chain added reports no removal at
      // all. That is correct about the wiki and useless to the person checking that their own
      // feedback was carried out. MEASURED against the running deployment.
      held,
    )
  }

  // The gate decision and, when it passes, the grant. The CALLER travels as the actor and is never
  // replaced by the run's opener: the deciding person of `UC-KNOW-29` is not the opener, and the
  // gate weighs the confirmation against both.
  //
  // A run-addressed write, so it asks `requireRequester` FIRST, exactly as `answerQuestion` and
  // `dispose` do, and this was the one of the four that did not. MEASURED against the running
  // backend: a second authenticated person naming another party's run id was handed the single-use
  // grant, and the route defaults `confirmedBy` to the caller, so the audit row named them as the
  // deciding person for a draft they had never seen. A run id is a handle and never a permission.
  //
  // BEFORE the draft check, and that order is the 404-over-403 rule rather than tidiness: a foreign
  // caller who reaches the draft check is answered by ITS sentence, which says the run is real and
  // whether it is holding a draft. Now they are answered the way they are on answer and on cancel.
  //
  // This narrows who may CALL. Who may CONFIRM is narrowed one layer down and was the same measured
  // hole seen from the other door: the write path's own `authorize` and `confirm` used to admit any
  // authenticated caller, so closing it here alone would have been a property of one route rather
  // than of the draft. Since the developer's ruling of 2026-09-18 the chain records the person it
  // was opened for and the gate refuses everyone else, on both doors. `confirmedBy` still travels
  // from the route untouched.
  async authorize(input: {
    run: string
    actor: string
    confirmedBy?: string
    viaAgent?: boolean
  }): Promise<Extract<AuthorizeOutcome, { kind: 'authorized' }> | DocAgentOutcome> {
    const run = await this.requireRun(input.run)
    this.requireRequester(run, input.actor)
    if (run.draft === undefined) {
      // NOT the 404 family, and this is the one line where that matters: `requireRequester` has
      // already passed, so the run is here and is this caller's, and a 404 would tell them their
      // run is gone while the very next call on it still works.
      throw new NoDraftOnRunError(
        'This run has produced no draft yet, so there is nothing to authorize. The run is still ' +
          'yours and still open: the draft arrives as the outcome of the request, or of the answer ' +
          'that resumes it, and authorizing it is this same call again.',
      )
    }
    const held = run.draft
    // THE WIKI IS BROUGHT IN FIRST, and this call answers the draft that comes out of it rather than
    // a grant when it moved. See `broughtForward`: it is where ruling 3 is carried out, and this is
    // the call it belongs to.
    const moved = await this.drafting.broughtForward(run, held.chain)
    if (moved !== undefined) {
      return moved
    }
    const outcome = await this.gate.authorize({
      chain: held.chain,
      id: held.id,
      actor: input.actor,
      confirmedBy: input.confirmedBy,
      viaAgent: input.viaAgent ?? false,
    })
    // The refusal is rendered as the agent's own outcome, so a front end reads one union. The
    // refusal itself is carried through untouched: which of the four causes it is, is the gate's
    // answer and not a sentence this service writes.
    return outcome.kind === 'authorized'
      ? outcome
      : { kind: 'write-refused', runId: run.run, refusal: outcome.refusal }
  }

  // Ends a run and the chain it holds. Idempotent for an unknown run, like the gate's own
  // `dispose`, because a caller that cannot know whether it already ran must not be punished for
  // asking twice.
  async dispose(input: { run: string; actor: string }): Promise<void> {
    const run = await this.runs.run(input.run)
    if (!run) {
      return
    }
    this.requireRequester(run, input.actor)
    if (run.draft) {
      await this.gate.dispose({ chain: run.draft.chain, actor: run.openedBy })
    }
    await this.runs.close(run.run)
  }

  // One expiry for two questions: a request waiting on an unanswered question and a draft nobody
  // authorizes (`UC-DOCAG-3`'s open question and `UC-KNOW-10`'s third scenario). The loop is
  // `sweepRuns`, which owns the order (dispose, report, close) and reports what it could not end;
  // re-implementing it here would be a second answer to which of the two waits ended.
  //
  // NOTHING IN THIS PACKAGE CALLS IT ON A SCHEDULE. This method is the seam a scheduled job calls,
  // and the schedule itself belongs to the package that owns the hooks (`WP-40.7`). Until then a
  // run ends when someone cancels it or when an operator triggers a sweep, and the spec below is
  // what proves the sweep itself works.
  //
  // THE OPERATOR'S TRIGGER IS `POST /docs-agent/sweep`, and naming it here is the point: this
  // paragraph named that second way for as long as the method existed while no caller of it
  // existed at all, so the only true half was "when someone cancels it". A `DOC_AGENT_RUN_TTL_MS`
  // nothing applies, a clone per abandoned run that nothing frees and an abandon inbox that can
  // only answer `[]` all followed from that one missing caller. The route is Admin-only, because a
  // sweep ends the runs of everyone on the instance rather than the caller's own.
  async sweep(nowMs = this.options.now()): Promise<SweepOutcome> {
    return sweepRuns({
      runs: this.runs,
      chains: this.gate,
      notices: this.abandoned,
      now: () => nowMs,
      ttlMs: this.options.runTtlMs,
    })
  }

  // One model call of this agent, with this agent's budget on it. Every ask goes through here so
  // there is one place the budget is applied rather than six that have to remember it.
  private say(system: string, userText: string): Promise<string> {
    return this.textgen.generate(system, userText, {
      purpose: 'textgen:docs-agent',
      budget: { totalMs: this.options.modelTimeoutMs, idleMs: this.options.modelIdleMs },
    })
  }

  // ---------------------------------------------------------------------------------------------
  // The readings
  // ---------------------------------------------------------------------------------------------

  // The model reads the request, and the caller's own verdict wins over that reading when they gave
  // one: `UC-DOCAG-2`'s separator is what the USER said about the existing documentation, so a
  // front end that asked them outright is the better source than a model reading their words.
  private async intentOf(input: DocAgentRequest): Promise<Intent> {
    const read = readIntent(await this.say(INTENT_SYSTEM, renderIntent(input.prompt)))
    return input.verdict === undefined ? read : { ...read, verdict: input.verdict }
  }

  // The knowledge base answers before the code (`UC-DOCAG-2`). `coverageOf` is pure over the
  // result, and its third member is the reason it is not a boolean: an empty hit list is an honest
  // "not documented" only when nothing was degraded.
  //
  // IT ANSWERS HALF THE QUESTION, and `relevance.ts` answers the other half. A search that returned
  // hits has returned its top N with no threshold anywhere beneath it, so the count says the search
  // found something and never that the something is the topic. Reading the count as the use-case's
  // "the knowledge base already documents that topic" ended a request about a cake recipe with four
  // pages about database variants. So a search WITH hits is judged, and only then is the coverage
  // settled; a search with none is settled already and spends no call.
  //
  // THE SEARCH GETS A QUERY AND NOT THE REQUEST. `topicQueryOf` cuts a multi-sentence request down
  // to its subject, and that file carries the measurement: the request verbatim returned five
  // unrelated documents where the subject in twenty-one characters returned the page in every slot,
  // so this lane was deciding coverage by the length of what the person typed. The RELEVANCE round
  // below still sees the request itself, because what the person wants is in their own words and
  // only the retrieval needed shortening.
  private async look(prompt: string, username: string): Promise<Looked> {
    const result = await this.read.searchKb(topicQueryOf(prompt), username)
    const coverage = coverageOf(result)
    const pages = await pagesOf(result.hits, this.read, username, this.workingWikis)
    if (coverage !== 'documented') return { result, coverage, pages, summary: '' }

    try {
      const relevance = readRelevance(
        await this.say(RELEVANCE_SYSTEM, renderRelevance(prompt, pages)),
        pages,
      )
      // The pages NARROW to the ones that were kept. Everything downstream reads them as the
      // documentation of this topic: `topicOf` takes its words from them, a draft is diffed against
      // them, and the code analysis takes its code-path records off their front matter. Carrying the
      // discarded ones along would put the pile back one field further down.
      return {
        result,
        coverage: relevance.pages.length > 0 ? 'documented' : 'not-documented',
        pages: relevance.pages,
        summary: relevance.summary,
      }
    } catch (err) {
      if (!(err instanceof UnreadableRelevanceError)) throw err
      // `cannot-look` is the honest reading and not a borrowed row: the check could not tell
      // whether the topic is documented, which is the same thing a degraded search cannot tell. It
      // carries its own sentence, because the two causes send their reader to different places, and
      // since 2026-09-18 it carries the KIND that sentence belongs to as well: a relevance answer
      // nobody could read is the model not delivering, and reporting it as this deployment being
      // unable to look sent a person after an installation with nothing wrong with it.
      return {
        result,
        coverage: 'cannot-look',
        pages: [],
        summary: '',
        detail: UNREADABLE_RELEVANCE_DETAIL,
        cannotLook: 'model-gave-up',
      }
    }
  }

  // The pages of the wikis this instance works in, as the corpus holds them. It is the knowledge
  // base's answer for a lane that must not ask it: the corpus is the wiki a chain's clone is taken
  // from, so these are the same pages a draft is diffed against, read without a search and without
  // a ranking.
  //
  // `url` is empty because a corpus page has none: the field is on `AgentPage` for the hits the
  // knowledge base answers with, and nothing this lane reaches reads it. Inventing a link would be
  // worse than leaving it blank, because a wrong one is a link somebody follows.
  private async wikiPages(): Promise<AgentPage[]> {
    const corpus = await this.corpus.pages(this.workingWikis)
    return corpus.map((page) => ({
      documentId: wikiDocumentId(page.wiki, page.path),
      title: page.path,
      url: '',
      content: page.content,
      // PARSED here, and that is not a second reading of the record: a corpus page is the page file
      // as the wiki holds it (the store's own copy is re-rendered from `KbDocument.facts` by
      // `corpusPageOfDocument`), so its declaration is in its text and nowhere else. Every reader
      // still asks `AgentPage.facts`, which is the point of filling it at the two producers.
      facts: parseFrontMatter(page.content).facts,
      target: { wiki: page.wiki, path: page.path },
    }))
  }

  // One code analysis for the TWO lanes that ask for one, and neither of them decides here whether
  // to ask. `proceed` reaches it on the row of `UC-DOCAG-2`'s third scenario, where the knowledge
  // base holds nothing and the user supplied nothing; `feedback` reaches it when the caller said
  // their feedback needs the code read again (`UC-DOCAG-6`, `readFeedback`). So this method takes
  // both of its inputs and reads no state: the TOPIC is the original request on the first lane and
  // the words of the feedback on the second, and the PAGES are the search hits on the first and the
  // write corpus on the second.
  //
  // The code paths come off the front matter of whichever pages were handed in, which is where this
  // repository records which repository holds a topic. An empty list is an ordinary answer and not a
  // failure, and `repositoriesOf` inside the port decides what it means: with no repository named,
  // every configured root is read, and the port says so through `fellBack`.
  //
  // OFF `AgentPage.facts` rather than out of `page.content`: on the search lane that content is the
  // ingested body, whose front-matter block the ingest removed before it chunked, so this read
  // found a code path for no page of any corpus and every analysis of that lane took the fall-back.
  private async codeNotes(
    topic: string,
    pages: AgentPage[],
    // The system the request settled on, when one did. It narrows the scope; `codePathsFor` is the
    // rule.
    system?: string,
  ): Promise<CodeNotes> {
    const analyzed = await this.code.analyze({
      topic,
      codePaths: recordedCodePaths(pages, system),
    })
    // The two refusals travel as they are: each is a sentence for the person who asked, and this
    // method's only job on them is to drop the roots nothing here reports.
    return analyzed.kind === 'analyzed' ? { kind: 'analyzed', notes: analyzed.notes } : analyzed
  }

  // The run this call CONTINUES, when it continues one.
  //
  // `DocAgentRequest.run` is what makes the two-call removal of `UC-DOCAG-5` reachable at all. The
  // second call names the run the first one opened, so `run.report` is the report the person really
  // read and `removalStep` weighs their acknowledgement against THAT rendering. Opening a fresh run
  // instead re-mints the report over a new model answer, and the acknowledgement then matches
  // only when the model happens to repeat itself word for word: the removal lane never reaches a
  // draft, and every first call leaves a run the sweep afterwards reports as abandoned.
  //
  // It has a SECOND reader now, and the shape is the same one: a call that takes up the offer of an
  // answered run names that run, so `run.answered` is the answer the person really read and
  // `documentAnswer` drafts from THAT material rather than from a fresh reading of their
  // confirmation.
  //
  // Three inputs do NOT resume, and not one of them refuses: a call naming no run, a run this
  // process no longer holds (it ended, or the sweep took it), and a run another party asked for.
  // Each opens a new run and answers with the report again, which is this package's fail-closed
  // direction: no draft is minted out of an acknowledgement nothing can verify. Raising here
  // instead would make a run id decide a caller's fate, and `requireRequester` states that a run id
  // is a handle and never a permission.
  private async resumedRun(
    input: DocAgentRequest,
    caller: AdmittedCaller,
  ): Promise<RunRecord | undefined> {
    const named = input.run === undefined ? undefined : await this.runs.run(input.run)
    return named !== undefined && samePartyAs(named.requestedBy, caller.username)
      ? named
      : undefined
  }

  // The refusal that keeps one request from being read from two texts. It is raised rather than
  // answered as an outcome, and it is the only one of this service's errors that is about the
  // ARGUMENTS of a call rather than about a handle: the run is here and it is the caller's own, it
  // is simply not in the state this call assumes, which is what `doc-agent.controller.ts` answers
  // 409 for.
  //
  // MEASURED against the running deployment, on the offer the answer lane makes ("the agent offers
  // to document the answer", `UC-DOCAG-7`): the person answered "Ja, bitte dokumentiere diese
  // Antwort." and named the run the answer came from. The topic was then read off the confirmation
  // sentence while the chain, the analysis and the change-set prompt were read off the question the
  // run had been opened for, and 5.8 minutes of model time later the draft was a page asserting
  // that the original subject is undocumented. That measurement is what `documentAnswer` answers
  // now: the run holds the answer and its citations, and the follow-up drafts from them.
  //
  // SO WHAT REACHES THIS REFUSAL is a follow-up that NAMES NEITHER of them: no report id and no
  // answer id, while the run was opened for another text. There is no way to tell which of the two
  // texts is the request, and the fail-closed direction is unchanged.
  //
  // A RUN HOLDING AN ANSWER REACHES IT TOO, and that is the change rather than an oversight. Such a
  // run used to leave here unjudged, because the branch above took every follow-up on it as "yes,
  // document that": the second question, the correction and the retry were all drafted as the old
  // answer. Holding something the caller did not name is not a licence to read their words as a
  // reply to it. The refusal names the two shapes that do continue a run, so a caller who meant one
  // of them can see which id they are missing.
  private requireOneRequest(resumed: RunRecord | undefined, input: DocAgentRequest): void {
    if (resumed === undefined || resumed.userPrompt === input.prompt) return
    if (input.acknowledgedReport !== undefined) return
    throw new UnrelatedRunError(UNRELATED_RUN)
  }

  // A new run for a call that continues none.
  private openRunFor(input: DocAgentRequest, caller: AdmittedCaller): Promise<RunRecord> {
    return this.runs.openRun({
      caller: caller.kind,
      requestedBy: caller.username,
      // The two lanes separate the requester from the opener: on the page lane the service opens so
      // that the person is free to confirm, on the session lane the caller opens because nobody is
      // a second party to itself.
      openedBy: chainOpenerFor(caller),
      // PER DRAFT: the project the request names picks the wiki (`targetWikiOf`), where it used to be
      // the deployment's one wiki for every run.
      wiki: targetWikiOf(this.options, input.project),
      userPrompt: input.prompt,
      // Recorded, and so is the material below it. The question the agent asks is about the SYSTEM,
      // so nothing about the user's judgement of the existing documentation has changed by the time
      // the answer arrives; a resumed run that had to be handed it again would route on a model's
      // reading of words the user already judged (`answerQuestion`).
      ...(input.verdict === undefined ? {} : { verdict: input.verdict }),
      // THE MATERIAL THE PERSON HANDED OVER, for the same reason and one the routing table makes
      // sharper: `supplied` decides which lane a resumed request takes, so a front end that did not
      // re-send it moved the work onto the code analysis after the person had already written the
      // text themselves.
      ...(input.supplied === undefined ? {} : { supplied: input.supplied }),
    })
  }

  private async requireRun(run: string): Promise<RunRecord> {
    const held = await this.runs.run(run)
    if (!held) {
      throw new UnknownRunError(
        `No run "${run}" is held here. It ended, it expired, or this process is not the one that ` +
          'started it.',
      )
    }
    return held
  }

  // The run a draft belongs to, found by the PAIR the front ends address a draft with. The store
  // answers by run id, so the pair is resolved over the live runs: the pair is the identity of
  // `UC-KNOW-10`, and an id alone would let one chain's feedback reach another chain's draft.
  private async runOfDraft(chain: string, id: string): Promise<RunRecord> {
    const found = (await this.runs.live()).find(
      (run) => run.draft?.chain === chain && run.draft.id === id,
    )
    if (!found) {
      throw new NoDraftYetError(
        'No run here holds that draft, so there is nothing for feedback to be about. A draft is ' +
          'addressed by its chain and its id together.',
      )
    }
    return found
  }

  private requireRequester(run: RunRecord, actor: string): void {
    if (!samePartyAs(run.requestedBy, actor)) {
      throw new ForeignRunError(
        'A run belongs to the party that asked for it, and this call is not from that party. The ' +
          'refusal names neither party: a run id is a handle, not a permission.',
      )
    }
  }
}

// Whether two names are the same party. One function for the two places that ask, because they are
// two halves of one rule: `requireRequester` raises when they differ and `runFor` declines to resume
// when they differ, and a second spelling of the comparison would let a run be resumed for somebody
// the very next call refuses to serve.
function samePartyAs(one: string, other: string): boolean {
  return one.trim().toLowerCase() === other.trim().toLowerCase()
}
