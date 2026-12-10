import { randomUUID } from 'node:crypto'
import { DEFAULT_FEEDBACK_CAP, type Draft, type TicketMaterial } from './write-shapes'

// The store that holds a chain of drafts and counts the feedback rounds on it (WP-39.6, D1).
//
// The in-memory implementation was the first one, "with the same port shape the Postgres one will
// take" (plan task S3), which is why every method is async even though this one has nothing to
// await. `KbStore` states the same convention for the read path: "Every method is async, the
// in-memory implementation resolves immediately, a Postgres one awaits a round trip"
// (`kb-store.ts:5-9`). A port that went async later would change every call site.
//
// **The Postgres one now exists** (`pg-draft-store.ts`), and the module binds it wherever there is
// a database, so a draft survives a restart of the process that produced it. Two implementations
// behind one token is why the refusals below are factories rather than inline throws: each of those
// sentences is the rule, and a second wording of it would be a second answer.
//
// Two properties are the reason this file exists, and both are security properties rather than
// bookkeeping:
//
//   * **The key is the pair `(chain, id)`.** The id is a content hash, so two chains can
//     legitimately hold a byte-identical draft: two people fixing the same typo, or feedback that
//     undoes itself and lands back on an earlier state (plan 5.1 point 2). Those share an id and are
//     not the same draft, because they carry different round counts, reviews and confirmations.
//     There is therefore deliberately NO get-by-id method: a confirmation names a chain and an id,
//     and an id alone would let a confirmation given in one chain reach a draft in another.
//   * **The feedback counter lives on the CHAIN.** A round creates a new draft, so a per-draft
//     counter would sit at one forever and never reach the cap (plan decision 4). The chain is also
//     what binds a series of drafts to one wiki (plan 5.1 point 4).
//
// Every write path refuses a chain nobody opened. A read answers instead, because a read hands out
// nothing and authorizes nothing, while a write on an invented chain would come with a fresh
// feedback budget, which is the cap defeated by a typo. `close` is the one write that answers rather
// than refuses, and for the same reason the reads do: it only ever REMOVES, so an invented id is
// given no budget by it (see the method for why it has to be idempotent).

// A chain nobody opened. Named so a route can tell it from a draft that simply is not there: the
// first is a caller naming something that does not exist, the second is an expired or spent draft.
export class UnknownChainError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnknownChainError'
  }
}

// The chain's binding to one wiki is broken, seen from either end: a chain that names no wiki, or a
// draft for a wiki other than the one the chain was opened for. One error for both because it is one
// rule, plan 5.1 point 4: "A chain is bound to one wiki", since one workspace is one clone and two
// pushes are not atomic.
export class ChainWikiError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ChainWikiError'
  }
}

// A chain opened with a prompt that says nothing. Its own error, next to `ChainWikiError`, because
// it is the same kind of fact: an input the store cannot record without breaking an invariant every
// later step reads.
//
// The PRESENCE of `userPrompt` is the caller signal (`write-shapes.ts`'s `DocReviewRequest`), so an
// empty string is not a prompt-free chain. It presents as the documentation agent while saying
// nothing, and it trips the removals-only auto-approval of `UC-DOCGL-3`, which is the one path where
// no reviewer reads the draft at all. So a blank prompt would take the least-read of the two routes,
// and it would do it silently.
export class ChainPromptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ChainPromptError'
  }
}

// A chain opened FOR somebody whose name is blank. Its own error, beside `ChainPromptError`, and it
// is refused rather than normalized away for a reason that is the whole of the rule it serves: a
// recorded requester is what binds the confirmation to the person who asked for the draft
// (`ChainRecord.requestedBy`), and an absent one falls back to the older, weaker rule that any
// second party may confirm. A blank name is nobody, so recording it would turn that security rule
// OFF silently, on the one input that looks like it turned it on.
export class ChainRequesterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ChainRequesterError'
  }
}

// The cap was reached in a chain that holds no draft. The capped outcome carries the draft that goes
// to the user (`UC-KNOW-30`), and answering with anything at all here would be the store authoring
// one.
export class ChainHasNoDraftError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ChainHasNoDraftError'
  }
}

// Two chains under one id. Unreachable with `randomUUID`, and refused rather than trusted because
// the consequence is not a lost record: accepting it would merge two chains into one budget and one
// draft history, which is the pair key above defeated by an id clash.
export class ChainIdCollisionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ChainIdCollisionError'
  }
}

// The refusals as factories rather than as inline throws, because there are now TWO implementations
// of this port and each of these sentences is the RULE rather than a label on it: a second wording
// would be a second answer to why a caller was refused, and the two would part company the first
// time one of them was corrected. The classes stay exported for the `instanceof` a caller does.
export const chainWikiMissing = (): ChainWikiError =>
  new ChainWikiError(
    'A chain is bound to one wiki, so a chain that names none is refused. The binding is what ' +
      'every later draft of the chain is checked against.',
  )

export const chainPromptBlank = (): ChainPromptError =>
  new ChainPromptError(
    'A chain opened with a prompt records that prompt, and a blank one records nothing while ' +
      'still presenting as the documentation agent. Open the chain without a prompt instead.',
  )

export const chainRequesterBlank = (): ChainRequesterError =>
  new ChainRequesterError(
    'A chain opened for a person records that person, and a blank name records nobody while ' +
      'reading as though a requester had been recorded. Open the chain without a requester ' +
      'instead, and the two-party rule stands as it did.',
  )

export const chainWikiMismatch = (chain: string, bound: string, written: string): ChainWikiError =>
  new ChainWikiError(
    `The chain "${chain}" is bound to the wiki "${bound}" and this draft writes "${written}". ` +
      'A change across two wikis is two chains and two confirmations, because two pushes are not ' +
      'atomic.',
  )

export const unknownChain = (chain: string): UnknownChainError =>
  new UnknownChainError(
    `No chain "${chain}" was opened. It is not opened here either: an invented chain would come ` +
      'with a fresh feedback budget.',
  )

export const chainIdCollision = (chain: string): ChainIdCollisionError =>
  new ChainIdCollisionError(
    `The chain id "${chain}" is already in use. Two chains under one id would share one feedback ` +
      'budget and one draft history.',
  )

export const chainHasNoDraft = (chain: string, cap: number): ChainHasNoDraftError =>
  new ChainHasNoDraftError(
    `The chain "${chain}" reached its cap of ${cap} and holds no draft, so there is no draft to ` +
      'flag and hand to the user.',
  )

// What both implementations check BEFORE a chain id is minted, so a refused open leaves nothing
// behind under a name nobody will ever see. On this file rather than in each store for the reason
// the factories above are: one rule, one place.
export function assertOpenable(
  wiki: string,
  userPrompt: string | undefined,
  requestedBy?: string,
): void {
  if (wiki.trim() === '') {
    throw chainWikiMissing()
  }
  if (userPrompt?.trim() === '') {
    throw chainPromptBlank()
  }
  if (requestedBy?.trim() === '') {
    throw chainRequesterBlank()
  }
}

export interface ChainRecord {
  chain: string
  wiki: string
  // The party that opened the chain, which over the workbench interface is the CALLER. It is here
  // because `UC-KNOW-29` distinguishes two situations: on the page of the documentation agent "the
  // caller is that person, so the review and the confirmation are one reading", while "over the
  // workbench interface the caller and the deciding person are two parties, which is the case the
  // forced classes exist for" (know-knowledge-and-context-architecture.md:833-835). Without the
  // opener on the record, nothing downstream can tell those two situations apart, so a caller could
  // assert its own human confirmation and the forced class of `UC-KNOW-12` would be decorative.
  //
  // The store RECORDS it and judges nothing: whether a given confirmation is a second party is the
  // gate's decision (`write-gate.service.ts`), and the store holding one fact rather than a rule is
  // what keeps the rule in one place.
  openedBy: string
  // The party the chain was opened FOR, when it was opened on somebody's behalf. Absent when the
  // caller opened it for itself, which is every chain opened over `POST /api/kb/write/chains` and
  // every session-lane chain of the documentation agent.
  //
  // It exists because `openedBy` alone cannot answer who may confirm, and a live run showed what
  // that costs. MEASURED on 2026-09-17 against the running deployment: a second authenticated
  // person received a valid single-use grant for a draft somebody else had asked for, because a
  // page-lane chain is opened under a constant service actor and the write lane asked only "not the
  // opener", which every human but one satisfies. The developer ruled on 2026-09-18 that only the
  // person who commissioned a draft may confirm it.
  //
  // The store RECORDS it and judges nothing, exactly as it does with `openedBy`: whether a given
  // caller may authorize is the gate's decision (`write-gate.service.ts`'s `requireRequester`). It
  // has to be a stored fact rather than a map in the process that opened the chain, because a
  // redeploy between the draft and its authorization is the ordinary case and a rule that a restart
  // switches off is not a rule.
  //
  // Why the ABSENT case keeps the older rule rather than refusing everybody: on the session lane
  // the caller opens under its own name, so the requester and the opener are one party, and nobody
  // can be their own second party (`UC-KNOW-29`). Recording a requester there would let the agent
  // confirm its own draft, which is the forced confirmation of `UC-KNOW-12` becoming decoration.
  // So a chain that names no requester is confirmed by any second party, as it always was.
  requestedBy?: string
  // The request this chain descends from, when a person made one. Its PRESENCE is what tells the
  // doc-review agent which of the two callers it is serving, so it is recorded once per chain and
  // never per draft.
  //
  // Written by `WriteGateService.openChain`, which takes it from the caller that has one: the
  // documentation agent of `WP-40.5` opens a chain per request and passes the request's own text.
  // Absent means Station 6, which runs on a completed ticket with no user in the loop.
  userPrompt?: string
  // The input set Station 6 drafted from, recorded once per chain for the reason the prompt is: the
  // reviewer of every draft of the chain is handed it as the oracle for removals
  // (`write-shapes.ts`'s `DocReviewRequest.ticket`), and those drafts arrive in later calls. Absent
  // for the documentation agent, whose oracle is the prompt. A stored fact rather than a map in the
  // process, because a held draft outlives the process that drafted it.
  ticket?: TicketMaterial
  // The paths of this chain's drafts the opener declared to be imports from another store
  // (`UC-KNOW-31`). Only the caller knows that a page is an import: at its first import the page has
  // declared nothing yet. The copy-state check reads it on every draft of the chain, so a first import
  // that declares neither a state nor an origin is refused rather than read as an original. Stored
  // with the chain for the reason `requestedBy` is: a rebuilt workspace must not drop the fact.
  imports?: string[]
  rounds: number
  capped: boolean
  createdAt: string
}

// What one submitted piece of feedback costs. `spent` carries the NEW count, so a caller reports the
// round it just used rather than the one before it; `capped` carries the flagged draft, because at
// the cap "the draft goes to the user / And the draft carries the flag that it reached the cap"
// (know-knowledge-and-context-architecture.md:857-874).
export type SpendOutcome =
  | { kind: 'spent'; rounds: number }
  | { kind: 'capped'; rounds: number; cap: number; draft: Draft }

// The seam two later packages build against (`WP-40.5`'s lifecycle, `WP-40.6`'s review loop), which
// is why it carries what a caller NEEDS and nothing more: a method on the port is a promise every
// implementation of it has to keep, and one nobody calls is a promise nobody asked for. The chain's
// full history is such a method: `drafts` stays on `InMemoryDraftStore`, where the tests that
// assert the production order use it, and it is deliberately NOT part of the port until something
// outside a test needs it. Adding it back is a one-line change; a Postgres implementation that had
// to answer it from day one is not.
export interface DraftStorePort {
  // `userPrompt` is the request this chain descends from, when a person made one. Optional, because
  // Station 6 opens chains with no user in the loop and the absence is what says so.
  //
  // `requestedBy` is the party the chain is opened FOR, and it is the last parameter rather than a
  // field of a new options object so that every existing caller keeps compiling and keeps its
  // meaning: a caller that opens a chain for itself passes none, which is the state the two-party
  // rule was written for (`ChainRecord.requestedBy`).
  //
  // `ticket` is Station 6's input set (`ChainRecord.ticket`), last for the same reason.
  openChain(
    wiki: string,
    openedBy: string,
    userPrompt?: string,
    requestedBy?: string,
    ticket?: TicketMaterial,
    imports?: readonly string[],
  ): Promise<ChainRecord>
  chain(chain: string): Promise<ChainRecord | undefined>
  // Every chain `openedBy` opened before `before` (an ISO instant), oldest first. The retention of
  // held station 6 chains reads it: a chain held for a person ends after a configured time.
  chainsOpenedBefore(openedBy: string, before: string): Promise<ChainRecord[]>
  put(draft: Draft): Promise<void>
  // Addressed by the PAIR. There is no `get(id)`, on purpose: see the note at the top of this file.
  get(chain: string, id: string): Promise<Draft | undefined>
  latest(chain: string): Promise<Draft | undefined>
  spendRound(chain: string): Promise<SpendOutcome>
  // Ends the chain: the record and every draft of it. On the port rather than only on the
  // implementation because it is the store half of a lifecycle the gate runs (`WriteGateService`'s
  // `dispose`), and a lifecycle that only one implementation can complete is not one.
  close(chain: string): Promise<void>
  readonly cap: number
}

export const DRAFT_STORE = Symbol('DRAFT_STORE')

// One chain and everything it holds. `order` keeps the sequence in which the chain's distinct ids
// were PRODUCED, so `drafts` can answer the chain's history and `latest` the draft the chain stands
// at; a second put of one id replaces the draft and moves its id to the end, because one id is one
// draft and a draft produced again is the latest one (see `put`).
interface ChainState {
  record: ChainRecord
  byId: Map<string, Draft>
  order: string[]
}

export class InMemoryDraftStore implements DraftStorePort {
  // From the constructor and never from the environment: `KB_WRITE_FEEDBACK_CAP` is the route
  // layer's to read (plan decision 4). A store that read it itself would answer one cap in a test
  // and another in a deployment, and the number in the flag the user gets would depend on which of
  // the two was right. A cap of zero means no feedback at all, and a nonsensical negative one
  // behaves the same way, which is the safe direction.
  readonly cap: number

  private readonly chains = new Map<string, ChainState>()
  private readonly now: () => string
  private readonly newChainId: () => string

  constructor(opts: { cap?: number; now?: () => string; newChainId?: () => string } = {}) {
    this.cap = opts.cap ?? DEFAULT_FEEDBACK_CAP
    this.now = opts.now ?? (() => new Date().toISOString())
    this.newChainId = opts.newChainId ?? randomUUID
  }

  async openChain(
    wiki: string,
    openedBy: string,
    userPrompt?: string,
    requestedBy?: string,
    ticket?: TicketMaterial,
    imports?: readonly string[],
  ): Promise<ChainRecord> {
    assertOpenable(wiki, userPrompt, requestedBy)
    const chain = this.newChainId()
    if (this.chains.has(chain)) {
      throw chainIdCollision(chain)
    }
    const record: ChainRecord = {
      chain,
      wiki,
      openedBy,
      // The same spread and the same reason as the prompt below: the gate asks whether a requester
      // was recorded at all (`write-gate.service.ts`'s `requireRequester`), so a key holding
      // `undefined` would be a third state that reader does not have.
      ...(requestedBy === undefined ? {} : { requestedBy }),
      // Spread rather than assigned, so a chain with no prompt carries no key at all. `autoApprove`
      // and `review-prompt.ts` both test `userPrompt !== undefined`, and the cases in this file's
      // spec that compare a whole record would gain a field that is not part of what they assert.
      ...(userPrompt === undefined ? {} : { userPrompt }),
      // Copied, so a caller that keeps the object it handed over cannot change the oracle a later
      // review is handed.
      ...(ticket === undefined ? {} : { ticket: structuredClone(ticket) }),
      ...(imports === undefined || imports.length === 0 ? {} : { imports: [...imports] }),
      rounds: 0,
      capped: false,
      createdAt: this.now(),
    }
    this.chains.set(chain, { record, byId: new Map(), order: [] })
    return structuredClone(record)
  }

  async chain(chain: string): Promise<ChainRecord | undefined> {
    const state = this.chains.get(chain)
    return state ? structuredClone(state.record) : undefined
  }

  async chainsOpenedBefore(openedBy: string, before: string): Promise<ChainRecord[]> {
    const cutoff = Date.parse(before)
    return [...this.chains.values()]
      .map((state) => state.record)
      .filter((r) => r.openedBy === openedBy && Date.parse(r.createdAt) < cutoff)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .map((r) => structuredClone(r))
  }

  async put(draft: Draft): Promise<void> {
    const state = this.requireChain(draft.chain)
    if (draft.wiki !== state.record.wiki) {
      throw chainWikiMismatch(draft.chain, state.record.wiki, draft.wiki)
    }
    // A draft that is put again MOVES to the end of the order rather than staying where it was.
    //
    // THE HOLE THIS CLOSES: `order` means the sequence in which drafts were produced, and a round
    // that falls back to earlier content produces that content again, under the id it already had
    // because the id is the content hash. While the entry stayed put, `latest` answered an OLDER
    // draft than the one the chain had just produced, and `spendRound` below flags `order[last]`,
    // so the person waiting at the capped exit was handed a draft that is not the one waiting for
    // them ("the flagged draft waits for the user", `UC-KNOW-30`).
    //
    // The history gains no entry by it: the id is removed from where it was and appended, so one
    // id is still one draft in one place, which is what the cap's own re-put needs.
    const known = state.order.indexOf(draft.id)
    if (known !== -1) {
      state.order.splice(known, 1)
    }
    state.order.push(draft.id)
    // Stored as a copy, so a caller that keeps editing the draft it handed over cannot change what
    // the store answers, and the stored draft keeps matching the content its id was taken from.
    state.byId.set(draft.id, structuredClone(draft))
  }

  async get(chain: string, id: string): Promise<Draft | undefined> {
    const draft = this.chains.get(chain)?.byId.get(id)
    return draft ? structuredClone(draft) : undefined
  }

  async latest(chain: string): Promise<Draft | undefined> {
    const state = this.chains.get(chain)
    const id = state?.order[state.order.length - 1]
    return id === undefined ? undefined : structuredClone(state?.byId.get(id))
  }

  // The chain's whole history, in the order the drafts were produced. NOT on `DraftStorePort` (see
  // the note there): the specs assert the order through it and nothing in production reads it, so
  // it is a method of this implementation rather than a promise every future one has to keep.
  async drafts(chain: string): Promise<Draft[]> {
    const state = this.chains.get(chain)
    if (!state) {
      return []
    }
    return state.order.map((id) => structuredClone(state.byId.get(id) as Draft))
  }

  // Ends the chain: the record, its drafts and its spent rounds all go.
  //
  // The hole this closes: the gate's `dispose` ended the WORKSPACE and nothing here, so the record
  // and every draft of a disposed chain stayed for the life of the process. Neither `authorize` nor
  // `confirm` needs a workspace, so a chain whose life had been ended could still mint a grant and
  // still push a page, while `UC-KNOW-10` ends the life of the DRAFT: "When the harness ends the life
  // of that draft ... And the knowledge base holds no record of the change"
  // (know-knowledge-and-context-architecture.md:276-281). It is also the only unbounded growth in
  // this package, because nothing else ever removed a chain.
  //
  // Afterwards the chain is gone rather than emptied, so every later call answers the way it does for
  // a chain nobody opened: the reads answer undefined and the writes raise `UnknownChainError`. That
  // is the honest answer, and it is also the safe one, because a chain kept as an empty shell would
  // come with a fresh feedback budget, which is the loophole the counter on the chain exists to close.
  //
  // Idempotent, and closing a chain nobody opened is not refused: WHEN a chain ends is `WP-40.5`'s
  // decision and a caller that cannot know whether it already ran must not be punished for asking
  // twice. It is the one write path that may answer for an unknown chain, and for the reason the
  // reads may: closing REMOVES, so there is nothing an invented id can be granted here.
  async close(chain: string): Promise<void> {
    // One entry per chain holds the record, the drafts and the order together (`ChainState`), so
    // ending the chain is one delete and there is no half-closed state to reason about.
    this.chains.delete(chain)
  }

  // Exactly `cap` rounds are allowed, which is what the corpus asks for: "Given feedback rounds
  // that reach the configured cap / When the caller sends more feedback / Then the harness ends the
  // rounds" (:857-874). So the count rises while it is below the cap, and once it has reached it
  // this answers `capped` WITHOUT counting further: the rounds have ended, and a counter that kept
  // rising past the end would make the number in the flag depend on how often somebody knocked.
  async spendRound(chain: string): Promise<SpendOutcome> {
    const state = this.requireChain(chain)
    if (state.record.rounds < this.cap) {
      state.record.rounds += 1
      return { kind: 'spent', rounds: state.record.rounds }
    }

    // The flag goes on the LATEST draft, because the draft is what waits for the user
    // (`UC-KNOW-30`'s second scenario) and the latest one is the draft they are waiting on. It is
    // re-put under its own id, so the chain's history keeps its order and gains no entry.
    const id = state.order.at(-1)
    if (id === undefined) {
      throw chainHasNoDraft(chain, this.cap)
    }
    state.record.capped = true
    const flagged: Draft = { ...(state.byId.get(id) as Draft), capped: true }
    state.byId.set(id, flagged)
    return {
      kind: 'capped',
      rounds: state.record.rounds,
      cap: this.cap,
      draft: structuredClone(flagged),
    }
  }

  private requireChain(chain: string): ChainState {
    const state = this.chains.get(chain)
    if (!state) {
      throw unknownChain(chain)
    }
    return state
  }
}
