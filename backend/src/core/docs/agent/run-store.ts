import { randomUUID } from 'node:crypto'
import type { AnswerCitation } from '../../kb/answer/answer.types'
import type { DocAgentCallerKind } from './agent-shapes'
import type { DocVerdict } from './intent'
import type { PendingQuestion } from './pending-question'
import type { RamificationsReport } from './ramifications'

// One request of the documentation agent, from the moment it is admitted until it ends. It exists
// because two use-cases ask for the same thing in different words, and neither can be served inside
// one HTTP call:
//
//   * `UC-KNOW-10`: "the draft carries an identity that survives between the two calls / And the
//     second call authorizes the write by that identity". The first call returns a draft and writes
//     nothing, so something has to hold what the second call names.
//   * `UC-DOCAG-3`: "Given the question of the agent about the system / When the user names one
//     system / Then the agent continues the work on the named system". The answer resumes the SAME
//     request, so a question is a pause in a run and not the end of one.
//
// Shaped after `draft-store.ts`, deliberately and down to the details: every method is async even
// though nothing here awaits, "with the same port shape the Postgres one will take", every read
// answers a copy so a caller cannot edit what the store holds, and the writes refuse a run nobody
// opened while the reads answer for one. A port that went async later would change every call site.
//
// The Postgres one now exists (`pg-run-store.ts`) and is bound wherever there is a database, so the
// identity of `UC-KNOW-10` survives a restart between the two calls it has to hold together.
//
// **The store records and judges nothing.** Whether a caller kind is admitted is `admission.ts`'s,
// who opens a chain is `chainOpenerFor`'s, and a blank prompt is refused at the boundary before a
// run exists at all. This file holds facts so that one rule can live in one place, which is the
// reason `draft-store.ts` gives for recording `openedBy` and judging nothing with it.

// A run nobody opened, or one that has already ended. Named rather than folded into a generic error
// for the reason `UnknownChainError` is: it separates a caller's typo from a run whose life the
// sweep ended, and those two send a caller to two different next steps.
export class UnknownRunError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnknownRunError'
  }
}

// The one refusal of this port, as a factory rather than as an inline throw, for the reason
// `draft-store.ts` states beside its own: there are two implementations behind this token now, and
// the sentence IS the rule rather than a label on it, so a second wording of it would be a second
// answer to why a caller was refused.
export const unknownRun = (run: string): UnknownRunError =>
  new UnknownRunError(
    `No run "${run}" is open. It is not opened here either: a run invented by a second call would ` +
      'carry an identity nobody asked for and a chain nobody opened.',
  )

// What the answer lane answered on this run, kept because the lane ends every answer with an offer
// to document it (`DOCUMENT_THE_ANSWER_OFFER`). The TEXT AND THE CITATIONS TOGETHER, because a
// draft written from the text alone is a page with nothing under it: the citations are what the
// answer is grounded in, and the author has to be able to cite them back.
export interface HeldAnswer {
  // The handle the follow-up names to take the offer up (`answerIdOf`), which is what makes an
  // acceptance an acceptance rather than "any second text on this run". It is the report id's twin:
  // it names the answer the person read, so a run that answers again does not hand an old "yes" to
  // the new answer.
  id: string
  answer: string
  citations: AnswerCitation[]
  // The draft this answer has ALREADY produced, recorded by `DocAgentService.documentAnswer` once
  // the draft is in the run's hands. Absent means the offer has not been taken up yet.
  //
  // It is what makes one answer documented once. MEASURED: the identical acceptance sent twice
  // answered `drafted` twice, after 192 and 263 seconds, in two chains, with two different file
  // names ('zugferd.md' and 'zugferd-e-rechnung.md') and two different code-path records. The
  // second call replaced the first draft and `recordDraft` disposed the chain it replaced, so an
  // authorization the person was about to give named a draft that no longer existed, and no field
  // anywhere said so. A call that takes three to four minutes is retried by an ordinary client
  // timeout, so that is the normal failure mode and not an exotic one.
  //
  // ON THE HELD ANSWER and not beside `RunRecord.draft`, because the question it answers is about
  // the ANSWER: has THIS answer been documented. It also travels where the answer travels;
  // `PostgresRunStore.holdDraft` writes the draft pointer field by field, so a key added there
  // would be dropped by that store without a word, while `holdAnswer` merges this object whole.
  documented?: DocumentedDraft
}

// The draft one accepted answer produced, and the parts of the answer that handed it over which
// live nowhere else.
//
// WHY THE NOTES ARE HERE. The pair `(chain, id)` is enough to read the draft back out of the draft
// store, but `notes` and `repairNotes` are written by the authoring round onto the outcome it was
// handed once (`DocAgentService.recordDraft`), and the store holds neither. A retry that returned
// the draft without them would answer the same call with less than the first call did, which is
// exactly what idempotence is not. They are short string lists; the draft itself is not copied.
export interface DocumentedDraft {
  chain: string
  id: string
  // What the agent said beside the change it wrote, and what the harness's repair rounds said.
  notes?: string[]
  repairNotes?: string[]
  // Why the two gates contradicted each other about this draft, when they did
  // (`HARNESS_CONTRADICTION`). It is the one recorded value that changes what the replayed outcome
  // MEANS rather than what it carries: without it a deadlocked draft would come back as an ordinary
  // one, and the person would be invited to authorize a draft the mechanical checks still flag.
  // `capped` needs no field beside it: the draft itself carries that flag (`Draft.capped`).
  deadlock?: string
}

export interface RunRecord {
  run: string
  // Which of the two lanes this request arrived on. Kept because it is what tells a later reader a
  // notice sitting in a person's inbox from one sitting in `mcp-service`'s, and because the lane is
  // what decided the two names below.
  caller: DocAgentCallerKind
  // The party the run answers to, and the inbox an abandon notice lands in (`abandon-notice.ts`).
  // On the page lane that is the authenticated person. On the session lane it is the frozen MCP
  // principal, which is not a person: that limit belongs to the lane and is recorded rather than
  // papered over.
  requestedBy: string
  // The party recorded as the chain's opener, from `chainOpenerFor(caller)`. It is a SECOND field
  // and not the same one, because the two lanes separate them on purpose: on the page lane the
  // service actor opens so that the requesting person is free to confirm, while on the session lane
  // the caller's own username opens because a caller cannot be a second party to itself.
  //
  // The sweep disposes under this name and no other. `WriteGateService.dispose` is opener-only
  // (`write-gate.service.ts`'s `requireOpener`), so a sweep that used the requester's name would
  // quietly leave every page-lane chain standing.
  openedBy: string
  wiki: string
  // What the person asked for, recorded once per run. It is what `ChainRecord.userPrompt` is taken
  // from, and its presence is the only signal the doc-review agent has for telling the documentation
  // agent from Station 6 (`draft-store.ts`'s `userPrompt`).
  userPrompt: string
  // What the user said about the documentation that ALREADY EXISTS, as the request carried it
  // (`UC-DOCAG-9`). Recorded for the same reason `system` is, one line further down: the answer to
  // the agent's question resumes THIS request, so everything the request carried and the agent has
  // not yet consumed has to still be here. It is the one field `routeRequest` reads to tell a
  // request to shorten a page from a request to have it read back, and the agent never grades the
  // documentation itself, so a resumed run that had lost it would be routed by a model's reading of
  // words the user had already judged.
  //
  // Absent is a real value and means the user gave no verdict, which `readIntent` and `routeRequest`
  // both answer as `none`. It is held rather than asked for again, for the reason the field below
  // is held: the question the agent asked was about the system, so nothing about the verdict can
  // have changed while it waited, and a front end that had to send it again is a front end that can
  // forget to.
  verdict?: DocVerdict
  // The information the user handed over with the first call, held for the life of the pause.
  //
  // It used to be RE-OFFERED and not remembered, on the argument that a run record holds a prompt
  // and no attachment. The developer overruled that on 2026-09-17, and the reason is the one the
  // field beside it already carried: `routeRequest` reads the presence of this text as the switch
  // between drafting from what the person supplied and sending the request into the code analysis,
  // so a front end that forgot to send it again moved the resumed run onto another lane. The
  // question the agent asked was about the SYSTEM, and nothing about the material can have changed
  // by answering it.
  //
  // The answer call may still carry its own, and then that one wins: the person can have more
  // material by the time they answer, and the newer text is the one they mean
  // (`DocAgentService.answerQuestion`).
  supplied?: string
  // The identity of `UC-KNOW-10`: the PAIR, never the id alone, because `DraftStorePort` has no
  // get-by-id on purpose and a confirmation naming an id alone could reach a draft in another chain.
  //
  // One field for both halves rather than a chain field beside a draft field, because a chain is
  // opened and drafted inside one call: the first call returns a draft, so between two calls a run
  // either holds the pair or holds no chain at all. Two fields would invite a third state no
  // use-case describes and the sweep would have to guess what it means.
  draft?: { chain: string; id: string }
  // The open question of `UC-DOCAG-3`, as the sentence the person reads, while one is open. Cleared
  // by `resume`.
  question?: string
  // The system the answer named, kept after the question is gone. `UC-DOCAG-3` continues the work
  // "on the named system", so the resumed run has to carry what was named; a run that only cleared
  // the question would route on the ambiguous prompt a second time and ask again.
  system?: string
  // The same open question in the structured form `pending-question.ts` owns, recorded beside the
  // sentence and cleared with it. The store holds it and reads nothing out of it: which question is
  // asked and how an answer is read are that module's, and duplicating either here would be a second
  // answer to one question.
  pending?: PendingQuestion
  // The removal report of `UC-DOCAG-5`, held between the call that emits it and the call that
  // acknowledges it, so `removalStep` judges an acknowledgement against the report this run actually
  // produced rather than against one a caller hands back.
  report?: RamificationsReport
  // The answer of `UC-DOCAG-7`, held between the call that gave it and the call that takes up its
  // offer. It is the report field one lane over: the answered outcome ends with "say so and I will
  // prepare a draft", and a later call that names this run is that "say so", so the material of the
  // draft has to be the answer this run actually gave.
  //
  // MEASURED twice before it was held. With nothing on the run, the follow-up was read as a request
  // of its own: on the same run one request was read from two texts and produced a page asserting
  // the topic is undocumented, and on a fresh run the agent authored a page about the confirmation
  // sentence. A run that holds no answer refuses the follow-up now rather than drafting something
  // else (`DocAgentService.requireOneRequest`). Once the offer HAS been taken up, the draft it
  // produced is recorded on the answer itself (`HeldAnswer.documented`), so the same acceptance
  // sent twice hands back the same draft instead of authoring a second one.
  answered?: HeldAnswer
  // When the person asked, for a person to read.
  createdAt: string
  // How long the run has been quiet, for `expiredRuns` to subtract from a clock handed in.
  // Milliseconds rather than the ISO string `createdAt` carries, and the two are the same instant
  // rendered twice: expiry is arithmetic, and arithmetic over a parsed string is a place where one
  // malformed value decides a disposal.
  touchedAtMs: number
}

// What a caller needs and nothing more, which is the rule `DraftStorePort` states for itself: a
// method on a port is a promise every implementation has to keep, and one nobody calls is a promise
// nobody asked for.
export interface RunStorePort {
  openRun(input: {
    caller: DocAgentCallerKind
    requestedBy: string
    openedBy: string
    wiki: string
    userPrompt: string
    verdict?: DocVerdict
    supplied?: string
  }): Promise<RunRecord>
  run(run: string): Promise<RunRecord | undefined>
  awaitAnswer(run: string, pending: PendingQuestion): Promise<RunRecord>
  resume(run: string, system?: string): Promise<RunRecord>
  holdDraft(run: string, draft: { chain: string; id: string }): Promise<RunRecord>
  holdReport(run: string, report: RamificationsReport): Promise<RunRecord>
  holdAnswer(run: string, answered: HeldAnswer): Promise<RunRecord>
  // Every run the store still holds. On the port rather than only on the implementation, unlike
  // `InMemoryDraftStore.drafts`, because the sweep is production code and not a test: a lifecycle
  // only one implementation can complete is not one.
  live(): Promise<RunRecord[]>
  close(run: string): Promise<void>
}

export const RUN_STORE = Symbol('RUN_STORE')

export class InMemoryRunStore implements RunStorePort {
  private readonly runs = new Map<string, RunRecord>()
  private readonly nowMs: () => number
  private readonly newRunId: () => string

  // The clock is handed in, never read from the environment, and it is ONE clock: `createdAt` is
  // the same instant rendered for a person. Two clocks would let a record say it was created after
  // it was last touched.
  constructor(opts: { now?: () => number; newRunId?: () => string } = {}) {
    this.nowMs = opts.now ?? (() => Date.now())
    this.newRunId = opts.newRunId ?? randomUUID
  }

  async openRun(input: {
    caller: DocAgentCallerKind
    requestedBy: string
    openedBy: string
    wiki: string
    userPrompt: string
    verdict?: DocVerdict
    supplied?: string
  }): Promise<RunRecord> {
    const at = this.nowMs()
    const record: RunRecord = {
      run: this.newRunId(),
      caller: input.caller,
      requestedBy: input.requestedBy,
      openedBy: input.openedBy,
      wiki: input.wiki,
      userPrompt: input.userPrompt,
      // Omitted rather than stored as `undefined`, so a run whose user gave no verdict holds no key
      // at all: the record is read back over `structuredClone` and compared by callers, and a
      // present-but-undefined field is a third state neither `readIntent` nor `routeRequest` has.
      ...(input.verdict === undefined ? {} : { verdict: input.verdict }),
      // The same shape for the same reason: `routeRequest` reads the PRESENCE of this text, so a
      // key holding `undefined` would be a supplied row taken by a request that supplied nothing.
      ...(input.supplied === undefined ? {} : { supplied: input.supplied }),
      createdAt: new Date(at).toISOString(),
      touchedAtMs: at,
    }
    this.runs.set(record.run, record)
    return { ...record }
  }

  async run(run: string): Promise<RunRecord | undefined> {
    const held = this.runs.get(run)
    return held ? structuredClone(held) : undefined
  }

  // The question text is NOT a second argument. `PendingQuestion` already carries the text the user
  // reads beside the candidates their answer is checked against, so taking them apart here would let
  // a run hold a question whose words and whose candidates came from two different renderings.
  async awaitAnswer(run: string, pending: PendingQuestion): Promise<RunRecord> {
    return this.touched(run, (held) => ({ ...held, question: pending.question, pending }))
  }

  // The answer of the user resumes the run rather than starting one, which is the whole of
  // `UC-DOCAG-3`'s second scenario. What the answer SAYS is the caller's to route; the store records
  // the system it named and that no question is open any more.
  async resume(run: string, system?: string): Promise<RunRecord> {
    return this.touched(run, (held) => {
      const next = { ...held }
      delete next.question
      delete next.pending
      if (system !== undefined) {
        next.system = system
      }
      return next
    })
  }

  async holdDraft(run: string, draft: { chain: string; id: string }): Promise<RunRecord> {
    return this.touched(run, (held) => ({ ...held, draft: { ...draft } }))
  }

  async holdReport(run: string, report: RamificationsReport): Promise<RunRecord> {
    return this.touched(run, (held) => ({ ...held, report: structuredClone(report) }))
  }

  // Cloned on the way in, like the report beside it: the citations are a list the caller still
  // holds a reference to, and a store that kept that reference would let a later reader change the
  // material a draft is grounded in.
  async holdAnswer(run: string, answered: HeldAnswer): Promise<RunRecord> {
    return this.touched(run, (held) => ({ ...held, answered: structuredClone(answered) }))
  }

  async live(): Promise<RunRecord[]> {
    return [...this.runs.values()].map((held) => structuredClone(held))
  }

  // Idempotent, and closing a run nobody opened is not refused, for the reason `close` on the draft
  // store gives: it only ever REMOVES, so an invented id is granted nothing by it, and a sweep that
  // cannot know whether it already ran must not be punished for asking twice.
  async close(run: string): Promise<void> {
    this.runs.delete(run)
  }

  // Every write touches the quiet clock, which is why they share one path. A write that forgot to
  // touch it would leave a run that is being worked on looking abandoned to the sweep.
  private touched(run: string, change: (held: RunRecord) => RunRecord): RunRecord {
    const held = this.runs.get(run)
    if (!held) {
      throw unknownRun(run)
    }
    const next: RunRecord = { ...change(held), touchedAtMs: this.nowMs() }
    this.runs.set(run, next)
    return structuredClone(next)
  }
}
