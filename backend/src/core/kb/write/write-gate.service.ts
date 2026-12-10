import { Inject, Injectable } from '@nestjs/common'
import { AuditStore } from '../../audit/audit.store'
import { runReportOnlyChecks } from './checks/run-checks'
import { DOC_REVIEW } from './doc-review.port'
import {
  DRAFT_STORE,
  UnknownChainError,
  type ChainRecord,
  type DraftStorePort,
} from './draft-store'
// The one thing this service takes from the git adapter rather than from a port, and it is a type
// the seam has nowhere to put yet: `WriteWorkspace.refresh` answers `{ head }` (`write-shapes.ts`),
// so a conflict travels as a named throw. `instanceof` rather than a check on `err.name`, because a
// name comparison is a second spelling of one class and drifts silently. Its proper home is
// `workspace.port.ts` or the seam itself; see the report on this fix.
import {
  DraftBaseUnreachableError,
  WorkspaceConflictError,
  WorkspaceDirectoryMissingError,
} from './git-workspace.errors'
import type { LayerRule } from './layer'
import { WIKI_WRITER } from './wiki-writer.port'
import { WRITE_WORKSPACE } from './workspace.port'
import { WRITE_CORPUS, type WriteCorpusPort } from './write-corpus'
import {
  type AuthorizeOutcome,
  type ConfirmOutcome,
  type DocReviewPort,
  type Draft,
  type DraftOutcome,
  type FeedbackOutcome,
  type TicketMaterial,
  type WikiWriterPort,
  type WriteWorkspace,
  type WriteWorkspacePort,
} from './write-shapes'
import {
  decideAuthorization,
  requireChainParty,
  requireOpener,
  requireRequester,
} from './write-gate.authorize'
import { draftFrom } from './write-gate.draft'
import {
  UnknownDraftError,
  WorkspaceGoneError,
  type OpenedChain,
  type RefreshOutcome,
} from './write-gate.errors'
import { draftedPages } from './write-gate.helpers'

// D4's impure half (WP-39.6): the service that runs the draft chain. It holds the workspace,
// assembles the draft, counts the rounds, asks the reviewer, decides with `decideWrite`, mints the
// grant, audits the verdict and hands the confirmed write to the writer port.
//
// **WHERE THE REVIEW HAPPENS, since it is the one thing about this file the plan got wrong.** The
// doc-review agent is asked inside `draft`, on the draft that call just produced, and NOT inside
// `authorize`. Settled with the developer on 2026-09-10: a caller is shown a draft that has
// already been read, and a refused review comes back as that draft plus the verdict rather than as
// an error. `authorize` then reads the stored verdict and refuses on it, so the gate is unchanged
// in what it lets through and changed only in when the judgement was made. The reasoning in full
// sits at the two places that do the work, `draft` below and `reviewDraft`
// (`write-gate.review.ts`).
//
// The division of labour is the one `harness/agent-register/admission.ts` establishes and it is
// copied rather than reinvented: a PURE decision function plus a thin service that audits the
// verdict and returns it. `decideWrite` is that pure function (`write-gate.ts`), so every
// combination of cap, findings, review, confirmation, base and grant is exercised without a port in
// sight; what lives here is only the I/O the decision needs and the record it leaves behind.
//
// Two things this service deliberately does NOT do, both of them for the same reason: a second
// answer to a question that already has one is not a second safeguard, it is a disagreement waiting
// to happen.
//
//   * It does not pass `remoteHead` to the gate. The writer compares the base against the remote
//     head immediately before it pushes, as a compare-and-swap under the grant (plan 5.1 point 3),
//     so a fetch here would answer the same question earlier and therefore staler: a head read at
//     authorize can move before the confirm call, and the refusal it produced would be about a wiki
//     that has changed again. The gate reads an absent `remoteHead` as "not read" rather than as
//     "matches" (`write-gate.ts`'s `WriteGateInput.remoteHead`), so nothing is assumed by leaving
//     it out.
//   * `confirm` does not re-run the gate. The grant IS the gate verdict, minted by the authorize
//     call that ran it and verified inside the writer (`write-shapes.ts`'s
//     `WikiWriteRequest.grant`).
//
// **A CHAIN SERVES ONE CALL AT A TIME, and nothing in this file enforces that.** It is a constraint
// on the caller, written down here because it is invisible from the outside: `draft` reads the
// chain, reads `latest`, spends a round and puts a draft, and those steps are four awaits rather
// than one operation, so two concurrent `draft` calls on ONE chain interleave. Both then find no
// draft yet and both take the free first one, spending no round between them; both take their diff
// out of the SAME clone, which is one directory per chain and which `material()` writes in (it runs
// `git add --intent-to-add` over the whole tree there, `git-workspace.ts`), so each reads a tree
// the other is changing. There is deliberately no lock: one would serialise this process only,
// while the workspaces are a map in this process to begin with (see `WorkspaceGoneError`), so the
// guarantee would stop holding the moment a second instance existed and would read as a promise
// the deployment does not keep. Routing a chain's calls back to
// the instance that holds its clone is `WP-40.5`'s lifecycle question, and it is the same question
// this would be half an answer to. What holds today is the shape of the use-case: a chain is one
// authoring agent's workspace, addressed by the party that opened it (`requireOwnChain`), and that
// party issues one call at a time.
//
// Auditing, and the reasoning matters as much as the row: `authorize` and `confirm` append exactly
// ONE audit row each, the way `AdmissionService.admit` does, because those two are the calls that
// decide about a write. Opening a chain, drafting and giving feedback append none: they authorize
// nothing, and a row for each would make a log that is read as "what was authorized" answer "how
// many drafts were started" instead. The route layer wraps these calls in
// `GovernanceService.govern` for the bounded-write allow-list, and the two records are deliberate
// rather than duplicated: `govern` answers "was this HTTP caller allowed to make this call", this
// row answers "what did the gate decide about this draft". Neither can be derived from the other.

export interface WriteGateOptions {
  // Absent means this deployment cannot mint grants, so it cannot authorize a write. It is optional
  // rather than required for exactly that reason: a deployment with no wiki secret is a real state
  // (D6 binds the writer only when its secret resolves), and it has to produce a named refusal
  // instead of a service that cannot be constructed.
  grantSecret?: string
  grantTtlMs?: number
  layerRules?: readonly LayerRule[]
  // How THIS DEPLOYMENT addresses the general wiki, which is the second wiki every draft's corpus is
  // read from (`write-corpus.ts:comparableWikis`). Absent falls back to `GENERAL_WIKI`, and the
  // fallback is a bare wiki NAME while a deployment addresses a wiki by its path with namespace
  // (`git-workspace.ts` builds `<baseUrl>/<wiki>.wiki.git`), so a deployment whose general wiki is
  // not literally called `general-wiki` has to set `KB_WRITE_GENERAL_WIKI`; until it does, the
  // cross-wiki read finds nothing at all. An option rather than a read of the constant for exactly
  // that reason: comparing the constant against a namespaced runtime wiki would read an EMPTY corpus
  // and look like a working feature.
  //
  // The event backstop is handed the SAME value from the same place (`kb-write.module.ts`), because a
  // corpus this gate reads and the backstop does not is a page this gate refuses and the backstop
  // clears.
  generalWiki?: string
  // The directories this deployment reads code out of (`CODE_SEARCH_ROOTS`).
  //
  // **It no longer reaches a check that can refuse anything, and that is the whole of what changed
  // on 2026-09-17.** The repository half of the code-path record was a gate finding for one
  // afternoon; a page recording the repository its SOURCE names was refused, the repair round
  // rewrote the record to a repository this deployment happens to hold, and a true record became a
  // false one. The developer ruled that it warns rather than refuses, so the judgement moved into
  // `runReportOnlyChecks` and `runMechanicalChecks` is no longer given an estate at all.
  //
  // What this field is read by is `authorize`, which puts the remark into the audit row a person
  // reads before the write goes through. That reader exists because the only other one, the event
  // backstop, reaches nobody in this deployment: its trigger is the wiki webhook, and an unset
  // `KB_WIKI_WEBHOOK_SECRET` refuses every delivery at the door
  // (`kb-api/kb-events.controller.ts`). A remark nobody ever sees is not a milder refusal, it is an
  // absent check.
  //
  // Optional, and absent means the same as empty for the reason the check states: a deployment
  // that knows no repository knows nothing about the ones a page records, so it reports none of
  // them rather than all of them.
  codeRoots?: readonly string[]
  // The repository names an operator has looked at and accepted as genuinely foreign. The SAME list
  // the event backstop gets, from one place (`kb-write.module.ts`), so a page an operator has silenced
  // is silent in both reports rather than in one of them. The rule it turns into is written down at
  // `checks/run-checks.ts`'s `excusedRepositories`.
  excusedRepositories?: readonly string[]
  now?: () => number
}

export const WRITE_GATE_OPTIONS = Symbol('WRITE_GATE_OPTIONS')

// The errors and outcome shapes moved to `write-gate.errors.ts`; they stay importable from here,
// where every caller has always taken them from.
export { ForeignChainError, UnknownDraftError, WorkspaceGoneError } from './write-gate.errors'
export type { RefreshOutcome } from './write-gate.errors'

const ACTION_AUTHORIZE = 'kb.write.authorize'
const ACTION_CONFIRM = 'kb.write.confirm'

@Injectable()
export class WriteGateService {
  private readonly held = new Map<string, WriteWorkspace>()

  // The feedback rounds of a chain, in the order they were given, for the reviewer's request
  // (`write-shapes.ts`'s `DocReviewRequest.feedback`).
  //
  // Held in THIS PROCESS beside the workspaces rather than on the chain record, and the lifetime is
  // deliberately the same one: a draft can only be produced on the instance that holds the chain's
  // clone (`requireWorkspace`), the review runs while that draft is produced, and nothing else ever
  // reads these lines. So a map that dies with the process still outlives every call that could use
  // it, exactly as the workspace map does. Recording them in the store instead would put a method
  // on `DraftStorePort` that both implementations owe an answer to, for a fact no other caller
  // reads; the prompt the chain was opened with is on the record because the CALLER SIGNAL has to
  // survive a restart, and a signal is not what these are.
  private readonly feedbackRounds = new Map<string, string[]>()

  // The workspace builds of `reopen` in flight, per chain, so a second call waits for the first.
  private readonly reopening = new Map<string, Promise<void>>()

  // `@Inject` on five of the seven is not decoration: `DraftStorePort`, `WriteWorkspacePort`,
  // `DocReviewPort`, `WikiWriterPort` and `WriteCorpusPort` are interfaces, so the metadata Nest
  // emits for those parameters is `Object` and without the token the container has nothing to
  // resolve (the reason `admission.ts:50-54` gives for its own register token). `AuditStore` is a
  // class and resolves by type.
  constructor(
    @Inject(DRAFT_STORE) private readonly drafts: DraftStorePort,
    @Inject(WRITE_WORKSPACE) private readonly workspaces: WriteWorkspacePort,
    @Inject(DOC_REVIEW) private readonly review: DocReviewPort,
    @Inject(WIKI_WRITER) private readonly writer: WikiWriterPort,
    @Inject(WRITE_CORPUS) private readonly corpus: WriteCorpusPort,
    private readonly audit: AuditStore,
    @Inject(WRITE_GATE_OPTIONS) private readonly options: WriteGateOptions,
  ) {}

  // Opens the chain and the workspace it works in.
  //
  // **Recorded deviation.** Plan section 5.2 lists four routes and no route that opens a chain, but
  // the workspace model of section 5.1 needs one: the draft is a diff against a recorded base, so
  // the agent has to have a workspace before there is anything to diff. Adding the call is the
  // smaller deviation; the alternative would be a first `draft` call that opens a workspace as a
  // side effect, and then the chain's identity would be created by the call that is supposed to be
  // addressed to it.
  //
  // The store goes FIRST because the chain id is the workspace's name (plan 5.1: "the chain
  // identity is the workspace"), and a name cannot be minted by the thing it names. If the open
  // then fails, the chain stays in the store with no workspace, which fails closed rather than
  // leaking: `draft` refuses it by name, and no draft, round or grant can come out of it.
  async openChain(input: {
    wiki: string
    actor: string
    // The text of the request this chain descends from. It travels here rather than onto a draft
    // because a chain descends from ONE request: a per-draft prompt would allow a chain whose first
    // draft comes from the documentation agent and whose second comes from Station 6, which is not a
    // situation any use-case describes (`write-shapes.ts`'s `DocReviewRequest.userPrompt`).
    userPrompt?: string
    // The party this chain is opened FOR, when the caller is opening it on somebody's behalf. Only
    // that party may then authorize or confirm the drafts of this chain (`requireRequester`).
    //
    // Optional, and absent is the ordinary case rather than an oversight: a caller that opens a
    // chain for itself names nobody, and the two-party rule of `UC-KNOW-29` then stands exactly as
    // it did. Passing the CALLER'S OWN name here is the same thing as passing nothing, because
    // nobody can be their own second party, and `requireRequester` says so rather than leaving it to
    // each caller to remember (`draft-store.ts`'s `ChainRecord.requestedBy`).
    requestedBy?: string
    // Station 6's input set, the reviewer's oracle for every removal of this chain's drafts
    // (`UC-S6-7`). Recorded on the chain and handed to the reviewer of every draft of it
    // (`reviewOf`), for the reason the prompt is: a chain descends from one request.
    ticket?: TicketMaterial
    // The paths of this chain's drafts that are imports from another store (`UC-KNOW-31`), recorded
    // on the chain and handed to the copy-state check on every draft of it, so the FIRST import of a
    // page that declares nothing is refused rather than read as an original.
    imports?: readonly string[]
  }): Promise<OpenedChain> {
    const record = await this.drafts.openChain(
      input.wiki,
      input.actor,
      input.userPrompt,
      input.requestedBy,
      input.ticket,
      input.imports,
    )
    const workspace = await this.workspaces.open(input.wiki, record.chain)
    this.held.set(record.chain, workspace)
    // Both the root and the base come off the workspace that was just opened, so the caller works in
    // the directory that chain's clone actually is and diffs against the commit it actually stands
    // at. Two chains are two workspaces and therefore two directories, which is what keeps one
    // chain's agent out of the tree another chain's draft was taken from.
    return { chain: record.chain, root: workspace.root, base: workspace.base }
  }

  // The directory of the clone this process holds for a chain, or `undefined` when it holds none.
  //
  // It exists because the workspace is THIS service's to know and an authoring agent's to work in:
  // `openChain` hands the root back once, so an agent that resumes a chain it did not open itself
  // has no way to ask where its own tree is, and it ends up keeping a second map of a fact this one
  // already holds. Two maps of one fact answer differently the first time they part company, which
  // is exactly what a chain that outlives one call is.
  //
  // `undefined` rather than a raise, unlike `requireWorkspace` below: the caller asking is the one
  // that knows what a chain this process is not holding means to it, and the two callers name it
  // differently (`WorkspaceGoneError` here, `NoDraftYetError` in the documentation agent). Read-only
  // and hands out nothing but the path, which `write-shapes.ts`'s `WriteWorkspace.root` already
  // calls safe to hand out: the clone under it holds no credential and no way to push.
  rootOf(chain: string): string | undefined {
    return this.held.get(chain)?.root
  }

  // The stored draft, for an authoring agent that is about to revise it. `rootOf` above answers
  // where the tree is; this answers what is in the draft taken from it, which is a different
  // question and the one a round of feedback needs.
  //
  // It exists because the material an agent revises is the DRAFT and not the corpus. The corpus is
  // the wiki as it stood before the chain was opened, so it holds the pre-draft version of a
  // modified page and nothing at all for an added one; an agent handed the corpus is asked to
  // revise text it has never seen, which is what the documentation agent was doing on its feedback
  // lane. Read-only, and it hands out what the caller was already shown through `DraftView`.
  //
  // `undefined` rather than a raise, for `rootOf`'s reason: what a missing draft means belongs to
  // the caller, and the two callers here name it differently.
  async draftOf(chain: string, id: string): Promise<Draft | undefined> {
    return this.drafts.get(chain, id)
  }

  // The chain's record, for a reader that has to know who opened a chain before it shows a draft of
  // it: station 6's held drafts are shown to a person, and only for chains station 6 opened
  // (`core/docs/station6/held-drafts.ts`). Read-only, and `undefined` for a chain nobody opened,
  // for `draftOf`'s reason.
  async chainOf(chain: string): Promise<ChainRecord | undefined> {
    return this.drafts.chain(chain)
  }

  // The chains one party opened before a cut-off, for the retention of held station 6 chains
  // (`core/docs/station6/held-drafts.ts`). Read-only: ending them is `dispose`'s.
  async chainsOpenedBefore(openedBy: string, before: string): Promise<ChainRecord[]> {
    return this.drafts.chainsOpenedBefore(openedBy, before)
  }

  // The configured feedback cap of `UC-KNOW-30`, for a caller that has to tell a person how many
  // rounds are LEFT.
  //
  // It exists because the count and its bound were reachable from two different places: a draft
  // carries `rounds`, so every answer can say what the chain has spent, while the cap left this
  // service only on the `capped` outcome, which is the one answer nobody needs the number in any
  // more. So "you have N rounds left" could not be stated at all until the budget was gone, and the
  // one way to state it was to guess `DEFAULT_FEEDBACK_CAP`, which is the invention `write-gate.ts`
  // refuses in its own cap refusal.
  //
  // A READ of the store's number rather than a second copy of it, and that is the whole point: the
  // cap is configured once (`kb-write.module.ts` reads `KB_WRITE_FEEDBACK_CAP` and hands it to the
  // store), and a caller reading the environment itself would be a second answer to the question
  // the store settles when it stops the rounds. Read-only, so nothing here can move the bound the
  // store enforces.
  get feedbackCap(): number {
    return this.drafts.cap
  }

  // Takes the workspace material as it stands and turns it into the next draft of the chain.
  //
  // Only the party that opened the chain may do this: the draft is taken out of THAT party's
  // workspace, and a stranger drafting from it would put its own diff into a chain somebody else is
  // about to have confirmed (`requireOwnChain`).
  //
  // **It spends a round for every draft after the first, and that is the one counter.** The hole it
  // closes: the cap of `UC-KNOW-30` used to be spent only by `feedback`, so the same caller could
  // revise a chain without limit by calling this route again instead. The corpus hands the count to
  // the harness precisely so that neither the agent nor the caller decides when to stop
  // (know-knowledge-and-context-architecture.md:857-858), and a counter a caller walks around by
  // choosing another route is the caller's counter, not the harness's.
  //
  // A round is "one submitted piece of feedback that produces a new draft" (plan decision 4), which
  // is why the FIRST draft of a chain is free and every later one costs: there is nothing to revise
  // until a draft exists, and from then on a new draft IS the revision, whichever route asked for
  // it. The store is what says whether a draft exists, rather than the round count: a chain can hold
  // a draft at zero rounds, which is exactly the state after the free one.
  //
  // `feedback` no longer counts anything of its own and delegates here (see it below). That is what
  // keeps the count SINGLE: two callers of one counter cannot double count, while a `feedback` that
  // spent a round and then called a `draft` that spends another would charge two rounds for one
  // revision and halve the configured cap.
  async draft(input: { chain: string; actor: string }): Promise<DraftOutcome> {
    // A DIRECT draft call replaces whatever the chain holds, and when what it holds is a draft this
    // gate would not write, the replacement is free. `feedback` below asks for the opposite,
    // because a round of feedback is a PERSON's round: see `cost`.
    return this.produceDraft(input, { cost: 'redraft' })
  }

  private async produceDraft(
    input: { chain: string; actor: string },
    // What this draft costs the chain, which is the one thing the store cannot tell from its own
    // state: it sees a second draft and not the reason there is one.
    //
    //   * `feedback`: a person spoke, so the round is theirs whatever the last verdict was. That is
    //     the budget of `UC-KNOW-30` and they used one of it by speaking.
    //   * `redraft`: the harness authoring again. Free when it is authoring against what it itself
    //     said, a mechanical finding or a refused review, because nobody was shown that draft and
    //     nobody could have written it; otherwise it is a revision like any other and costs a round.
    //   * `none`: nobody asked for this draft at all. The one caller is `refresh`, where the wiki
    //     moved under the chain: charging the requester's budget for somebody else's commit would
    //     end their request for a reason that has nothing to do with their request.
    options: { cost: 'feedback' | 'redraft' | 'none' },
  ): Promise<DraftOutcome> {
    const record = await this.requireOwnChain(input.chain, input.actor)
    // Resolved BEFORE the round is spent, and that order is the same rule the ownership check above
    // follows: a call that cannot produce a draft must not cost one of the chain's rounds. A gone
    // workspace raises here, so a caller whose chain was disposed spends nothing knocking on it.
    const workspace = this.requireWorkspace(input.chain)

    // A chain that is ALREADY flagged is answered here, before the workspace is read, and that is
    // the one place where reading the material first would cost something rather than save it.
    // The order below exists to protect a round from a tree that cannot be assembled; a flagged
    // chain has no round left to protect, so all the assembly could still do is make the draft
    // that waits for the user depend on whatever the agent left in the tree afterwards. An agent
    // that reverted its own edits after the cap would then turn "the flagged draft waits for the
    // user" (`UC-KNOW-30`'s second scenario) into a refusal of the material, and the person sent
    // to that draft would never reach it.
    //
    // `spendRound` is what answers the flag rather than a reader of its own: on a chain whose
    // rounds are already spent it takes nothing, re-flags the same draft and reports the
    // configured cap, so the cap keeps exactly one answer and it stays the store's
    // (`draft-store.ts`'s `spendRound`).
    if (record.capped) {
      const flagged = await this.drafts.spendRound(record.chain)
      if (flagged.kind === 'capped') {
        return { kind: 'capped', draft: flagged.draft, cap: flagged.cap }
      }
    }

    // The rest of the draft (material, checks, round and review) is `write-gate.draft.ts`'s.
    return draftFrom(
      {
        drafts: this.drafts,
        corpus: this.corpus,
        review: this.review,
        feedbackRounds: this.feedbackRounds,
        layerRules: this.options.layerRules,
        generalWiki: this.options.generalWiki,
        now: () => this.now(),
      },
      record,
      workspace,
      options.cost,
    )
  }

  // One round of feedback. It counts NOTHING itself: it establishes what only this call knows, that
  // the caller owns the chain and that the draft the feedback is about exists, and then asks `draft`
  // for the next draft, which is where the one round is spent.
  //
  // That delegation is the fix for a double count rather than tidiness. While both calls spent a
  // round of their own, one round of feedback cost two, and a configured cap of ten ended the
  // request after five revisions; and while only THIS call spent one, a caller could revise without
  // limit by asking for a draft instead. One counter, one place that spends it.
  //
  // The delegation is also what makes the revised draft a REVIEWED one, and that is `UC-KNOW-11`'s
  // second scenario rather than a side effect: "Given a draft that the agent changed after
  // feedback / When the agent returns the new draft / Then the doc-review agent runs again". The
  // review lives in `draft` (see it above), so this call inherits it, and the doc-review counter
  // starts again from zero because it belongs to the draft while the feedback count belongs to the
  // chain.
  //
  // The two outcomes map straight across, because `DraftOutcome` and `FeedbackOutcome` differ in one
  // word: a produced draft is a `revised` one when feedback asked for it (`write-shapes.ts`).
  async feedback(input: {
    chain: string
    id: string
    actor: string
    // The words of the feedback, when the caller has them. They are not used to author anything:
    // the agent works in the workspace and this seam never sees the tree. They travel so that the
    // REVIEWER of the resulting draft is told what was asked for, since its judgement of every
    // removal is made against the request (`write-shapes.ts`'s `DocReviewRequest.feedback`).
    //
    // Optional because the route and the documentation agent are two callers and only one of them
    // holds the text; absent leaves the reviewer exactly as well informed as it was before, which
    // is the honest fallback rather than a sentence invented here.
    text?: string
  }): Promise<FeedbackOutcome> {
    // FIRST, before the draft is resolved and long before a round is spent: is this call from the
    // party that opened the chain. A round is the budget of `UC-KNOW-30`, held by the harness
    // precisely so that a request ends in a decision
    // (`know-knowledge-and-context-architecture.md:857-859`), so a stranger spending rounds could
    // drive another party's chain to `capped` and end its revisions for it. That is a denial of
    // service rather than a wrong write, which is exactly why it needs a check of its own: no
    // refusal further down would have stopped it.
    await this.requireOwnChain(input.chain, input.actor)

    // The draft the feedback was given ON has to exist before a round is spent for it. A round is
    // the budget of `UC-KNOW-30`, and spending one against an id nobody produced would let a caller
    // burn a chain's budget by guessing, which is the cap defeated from the other end than the
    // invented chain the store refuses.
    await this.requireDraft(input.chain, input.id)

    // Recorded AFTER both checks above and before the draft is produced, so the review of that
    // draft reads it. The order is what keeps it honest in the same way the round count is: a
    // stranger holding a chain id gets nothing into the request another party's reviewer then
    // judges against, and neither does a caller naming a draft nobody produced.
    //
    // A blank text records nothing. The PRESENCE of a round is what the reviewer reads as "the user
    // asked for this", so an empty one would claim an ask nobody made, which is the reasoning
    // `draft-store.ts`'s `chainPromptBlank` applies to the opening prompt.
    if (input.text !== undefined && input.text.trim() !== '') {
      const spoken = this.feedbackRounds.get(input.chain) ?? []
      spoken.push(input.text)
      this.feedbackRounds.set(input.chain, spoken)
    }

    // The SAME workspace, which is what plan 5.1 means by feedback continuing in the workspace: the
    // agent has already changed the tree again, so the next draft is the diff that tree now yields.
    const outcome = await this.produceDraft(
      { chain: input.chain, actor: input.actor },
      // A person spoke, so the round is theirs and is spent whatever the last verdict was.
      { cost: 'feedback' },
    )
    // No new draft at the cap, deliberately: "Then the harness ends the rounds / And the draft goes
    // to the user / And the draft carries the flag that it reached the cap"
    // (know-knowledge-and-context-architecture.md:857-874).
    return outcome.kind === 'capped' ? outcome : { kind: 'revised', draft: outcome.draft }
  }

  // Runs the gate over one draft and, if it passes, mints the grant for that one write.
  //
  // **Only the party the chain was opened FOR may call it**, when the chain records one
  // (`requireRequester`). That check is the whole of the 2026-09-18 ruling and it has to live at the
  // door rather than inside the confirmation: a FREE draft asks for no confirmation at all
  // (`decideWrite` step 4 runs only on a forced class), so a stranger authorizing one never reaches
  // `judgeConfirmation` and would walk out with a valid single-use grant. That is what a live run
  // measured on 2026-09-17, and it is not four eyes, it is a stranger writing.
  async authorize(input: {
    chain: string
    id: string
    actor: string
    confirmedBy?: string
    // Is this caller a principal acting THROUGH an agent run (`Identity.via`, set at the route). It
    // is a FIELD here and not a second copy of `Identity`, so this seam takes the one fact it
    // judges rather than a whole principal it would then be tempted to re-authenticate. Absent
    // reads as "not an agent run", which is the only reading that keeps every existing caller
    // honest: nothing in this repository sets `via` yet, so a required field would be answered
    // `false` by hand everywhere and would say nothing.
    viaAgent?: boolean
  }): Promise<AuthorizeOutcome> {
    const record = await this.requireChain(input.chain)
    // BEFORE the draft is resolved, so a caller this chain is not open for learns nothing about
    // whether it holds a draft: both answers are the same 404 with the same sentence. On a chain
    // that records no requester this passes everybody, which is the two-party rule unchanged.
    requireRequester(record, input.actor)
    const draft = await this.requireDraftOf(record, input.id)
    // The AUTHENTICATED caller travels into the decision next to the name it claims confirmed the
    // draft, because the confirmation is only worth something if those two are the same party: see
    // `judgeConfirmation`. Open to any authenticated caller of a chain opened for nobody in
    // particular, unlike `draft` and `feedback` (`requireOwnChain`).
    const outcome = await decideAuthorization(
      {
        grantSecret: this.options.grantSecret,
        grantTtlMs: this.options.grantTtlMs,
        now: () => this.now(),
      },
      record,
      draft,
      {
        actor: input.actor,
        confirmedBy: input.confirmedBy,
        viaAgent: input.viaAgent ?? false,
      },
    )
    this.record(ACTION_AUTHORIZE, input.actor, draft, {
      ok: outcome.kind === 'authorized',
      detail: {
        ...(outcome.kind === 'authorized'
          ? { decision: 'allowed' }
          : { decision: 'refused', refusal: outcome.refusal.kind }),
        ...this.repositoryRemarks(draft),
      },
    })
    return outcome
  }

  // The report-only findings about this draft, as a fragment of the audit detail: `{}` when there
  // are none, so an ordinary row is byte-for-byte the row it was.
  //
  // **What it is for.** The repository half of the code-path record refuses nothing since the
  // developer's ruling (`WriteGateOptions.codeRoots`), and until now its only reader was the event
  // backstop, which this deployment never runs: the wiki webhook is its one trigger and
  // `KB_WIKI_WEBHOOK_SECRET` is unset, so every delivery is refused at the door. The remark was
  // therefore produced by a check nobody could read. This row is where a person meets the draft
  // anyway, so it is where the remark goes.
  //
  // **It changes NO decision, and it must not.** `decideAuthorization` has already run and the
  // outcome is fixed above; nothing here is consulted, and the findings never reach `Draft.checks`,
  // which is the one list the gate refuses on (`checks/run-checks.ts`). A remark that could tip an
  // authorize would be the refusal the ruling removed, wearing another name.
  //
  // It names the repositories rather than counting them, because the count is not actionable and the
  // name is: the fix, when there is one, is almost always a repository this deployment holds spelled
  // another way. That is admissible under this file's rule for an audit detail (see `record`): a
  // repository name is what the page DECLARES about itself in its front matter, not the page's prose.
  //
  // The proper home is the draft a person actually looks at (`docs/agent/draft-view.ts`), which
  // would need a `remarks` field on `Draft`; both files were outside this fix. See the report.
  private repositoryRemarks(draft: Draft): Record<string, unknown> {
    const remarks = runReportOnlyChecks({
      drafted: draftedPages(draft, this.options.layerRules),
      codeRoots: this.options.codeRoots,
      excusedRepositories: this.options.excusedRepositories,
    })
    return remarks.length === 0 ? {} : { remarks: remarks.map((finding) => finding.detail) }
  }

  // Hands the authorized draft and its grant to the writer, and answers what the writer answers.
  //
  // It does NOT re-decide. The grant is the verdict of the authorize call that ran the gate, the
  // writer verifies it so a call without one fails there and not only at the route
  // (`write-shapes.ts`'s `WikiWriteRequest.grant`), and deciding again here would be two answers
  // to one question: this call has a different reviewer verdict and a different clock available to
  // it than the one that was actually authorized, and the second answer would silently outrank the
  // recorded one.
  //
  // **It does ask the same question about the CALLER that `authorize` does**, and that is not a
  // second answer to the gate's question: it is the same door, and a rule that held on one of two
  // doors would be a property of a route rather than of the system, which is exactly the defect this
  // check was written for. What it closes concretely: a grant travels in an HTTP response, in a
  // front end's state and in an agent's transcript, so a grant that leaks is a write by whoever
  // picked it up. Binding the confirm to the party the chain was opened for makes the capability
  // worth nothing in anybody else's hands.
  async confirm(input: {
    chain: string
    id: string
    actor: string
    grant: string
  }): Promise<ConfirmOutcome> {
    const record = await this.requireChain(input.chain)
    requireRequester(record, input.actor)
    const draft = await this.requireDraftOf(record, input.id)
    const outcome = await this.writer.write({ draft, grant: input.grant })
    this.record(ACTION_CONFIRM, input.actor, draft, {
      ok: outcome.kind === 'written',
      detail:
        outcome.kind === 'written'
          ? { decision: 'written' }
          : { decision: 'refused', refusal: outcome.refusal.kind },
    })
    return outcome
  }

  // Brings the wiki as it now stands into the chain's workspace and produces the draft that comes
  // out of it. This is the way forward from the `stale-base` refusal `confirm` above answers with.
  //
  // **What it is for.** A commit that lands in the wiki while a chain is open makes the chain's base
  // stale, and the writer then refuses the confirm as a compare-and-swap against the head (plan 5.1
  // point 3). Until 2026-09-17 there was nothing after that refusal: the only fetch in the package
  // had no production caller, so a live run lost a whole drafting session to a commit that touched
  // none of the drafted pages. The developer ruled the recovery in (ruling 3 of the doc-agent
  // campaign): refresh the clone, re-apply, review the result AGAIN, and treat it as a new draft
  // that needs an authorization of its own.
  //
  // **The last clause is the security property, and it falls out of the shapes rather than out of a
  // check here.** A draft id is the content hash over `(wiki, base, patch)` (`write-shapes.ts`'s
  // `Draft`) and the refreshed workspace hands over material with the fetched commit as its base
  // (`git-workspace.ts`'s `refresh` and `material`). So the refreshed draft has an id no grant of
  // this chain names, a grant names one draft in one chain (`WriteGrantPayload`), and the writer
  // verifies it against the draft it is handed: the earlier authorization cannot reach the new draft
  // by any route, and nothing had to remember to revoke it. The earlier draft stays in the store and
  // stays unwritable, because the writer's own compare-and-swap refuses it for exactly the reason
  // this call exists.
  //
  // **Who may do this: a party OF THIS CHAIN, which is the opener or the party it was opened FOR.**
  // Not "any authenticated caller", for the reason the opener-only rule was written with: a refresh
  // moves the tree every later draft of this chain is taken from, so a stranger holding a chain id
  // could move another party's workspace out from under the draft they are having confirmed.
  //
  // The requester HAD to be added to it, and that is this call's own defect rather than a widening
  // for convenience. A chain the documentation agent opens is opened under a constant service actor
  // (`chainOpenerFor`), so an opener-only rule leaves the recovery reachable by nothing a person can
  // authenticate as: the one route that could offer it would answer 404 to every human, on exactly
  // the lane ruling 3 was given for. The party it was opened for is not a stranger to it either.
  // They are the only party that may authorize and confirm its drafts since the ruling of 2026-09-18
  // (`requireRequester`), they are the one holding the `stale-base` refusal that sends them here, and
  // the work in the tree is the work they asked for.
  //
  // Both and not one: the opener stays admitted because the agent acts as it in-process (it opened
  // the chain, it drafts and revises in it), and a chain that records no requester has nobody else,
  // which is every chain the write path's own `POST chains` opens.
  //
  // It spends NO round of `UC-KNOW-30`: nobody asked for this draft, and the budget is the
  // requester's for asking (see `produceDraft`'s `cost`). It appends no audit row either, for the
  // reason `draft` and `feedback` append none (see the head of this file): it authorizes nothing,
  // and a row here would make a log that answers "what was authorized" answer "whose base moved".
  async refresh(input: { chain: string; actor: string }): Promise<RefreshOutcome> {
    const record = await this.requireChain(input.chain)
    requireChainParty(record, input.actor)
    const workspace = this.requireWorkspace(input.chain)
    // Read BEFORE the workspace moves, because what decides whether a new draft is owed is whether
    // the draft the caller holds was taken against the commit the wiki is on now.
    const latest = await this.drafts.latest(input.chain)

    let head: string
    try {
      head = (await workspace.refresh()).head
    } catch (err) {
      // A conflict is not a failure of this call: the workspace moved, the work is in it, and what
      // is left is the judgement the ruling gives to the agent. It comes back as an OUTCOME for the
      // same reason a refusal does, so a caller renders it instead of handling an exception; every
      // other error is somebody else's (an unreachable wiki, a broken clone) and travels on.
      if (err instanceof WorkspaceConflictError) {
        // The KINDS travel with the paths, untouched. What each page carries is the adapter's
        // reading of the re-apply and not something this service could work out afterwards: a
        // `restored` and a `held-back` page look untouched on disk, so a caller that had only the
        // paths would have to open them and would find nothing to settle.
        return { kind: 'conflicted', head: err.head, paths: err.paths, collisions: err.collisions }
      }
      // The directory is gone while this process still holds the workspace: the reaper removes a
      // clone nobody touched for two days, and a held draft waits longer than that. The workspace is
      // let go of, so it answers as gone and `reopen` can build it again.
      if (err instanceof WorkspaceDirectoryMissingError) {
        this.held.delete(input.chain)
        throw new WorkspaceGoneError(
          `The workspace directory of chain "${input.chain}" was removed from disk, so there is no ` +
            'tree to take a draft from.',
        )
      }
      throw err
    }

    // Nothing this chain holds is stale, so nothing is produced. TWO states, and the answer is the
    // same because the caller's next step is: with a draft on the chain, one assembled here would be
    // the same draft under the same id and the call would read as though something had moved; with
    // no draft on the chain there is nothing to re-apply, and producing one would draft out of a
    // workspace nobody has asked about yet, spending nothing and returning a draft the caller never
    // requested. The workspace HAS been moved in the second case, which is what `current` says about
    // itself rather than what it is often read as (see `RefreshOutcome`).
    if (latest === undefined || latest.base === head) {
      return { kind: 'current', head }
    }

    // The draft is produced UNDER THE CHAIN'S OPENER and not under this caller, and that is not a
    // way around the ownership rule: it was answered at the door one screen above, where it can
    // still refuse before anything moves. `produceDraft` asks the narrower question (`requireOwnChain`)
    // because its other two callers are the opener's own calls, and handing this caller through would
    // refuse the requester HERE, with the workspace already fetched and re-applied and the chain left
    // holding a draft nobody was given. The draft belongs to the chain either way: nothing about it
    // is taken from the caller, and no round is spent on it.
    const outcome = await this.produceDraft(
      { chain: input.chain, actor: record.openedBy },
      { cost: 'none' },
    )
    return outcome.kind === 'capped' ? outcome : { kind: 'refreshed', head, draft: outcome.draft }
  }

  // Builds a chain's workspace again when this process holds none for it, from the latest draft the
  // store kept, so `refresh` has a tree to move. The case it exists for is the restart: the chain
  // and its drafts are in the store, the workspace was a directory of the process that went away,
  // and a held draft whose wiki moved could otherwise only be discarded.
  //
  // The rebuilt tree is the one the latest draft was taken from (its base, its patch), and nothing
  // more: whatever the agent had in the old directory past that draft is work no draft names. It
  // spends no round and appends no audit row, for the reasons `refresh` gives about itself.
  //
  // The same door as `refresh`, a party of this chain, because it exists only to make a refresh
  // possible. A chain this process already holds is left alone; a port that cannot rebuild, and a
  // chain with no draft to rebuild from, both answer that the workspace is gone, as before.
  async reopen(input: { chain: string; actor: string }): Promise<void> {
    const record = await this.requireChain(input.chain)
    requireChainParty(record, input.actor)
    if (this.held.has(input.chain)) return
    // One build per chain at a time. A second call while one is in flight waits for it rather than
    // building its own: both would clone into the directory named after the chain, and each build
    // removes what is there first, so two would remove each other's tree.
    const inFlight = this.reopening.get(input.chain)
    if (inFlight) return inFlight
    const build = this.rebuild(record).finally(() => this.reopening.delete(input.chain))
    this.reopening.set(input.chain, build)
    return build
  }

  private async rebuild(record: ChainRecord): Promise<void> {
    const input = { chain: record.chain }
    const gone = (why: string): WorkspaceGoneError =>
      new WorkspaceGoneError(
        `The chain "${input.chain}" has no workspace in this process, and ${why}, so there is no ` +
          'tree to take a draft from.',
      )
    if (this.workspaces.reopen === undefined) {
      throw gone('this deployment cannot rebuild one')
    }
    const latest = await this.drafts.latest(input.chain)
    if (latest === undefined) {
      throw gone('it holds no draft to rebuild one from')
    }
    let workspace: WriteWorkspace
    try {
      workspace = await this.workspaces.reopen(record.wiki, input.chain, {
        base: latest.base,
        patch: latest.patch,
      })
    } catch (err) {
      // The wiki's history no longer has the commit the draft was taken against (a force push), so
      // no tree can be built from it, now or later. Any other failure (a clone that did not reach
      // the wiki) travels on as itself: it may well work on the next attempt.
      if (err instanceof DraftBaseUnreachableError) {
        throw gone('the wiki no longer has the commit its latest draft was taken against')
      }
      throw err
    }
    // `reopen` above lets one build run per chain, so the tree on disk is this one.
    this.held.set(input.chain, workspace)
  }

  // Ends the life of a chain: its workspace and then the chain itself. `UC-KNOW-10` ends the life of
  // a draft nobody authorizes and `WP-40.5` decides when, so this only has to be REACHABLE
  // (`write-shapes.ts`'s `WriteWorkspace.dispose`): there is no timer here and no sweep.
  //
  // **It ends the STORE record too, and that is the half that matters.** The hole this closes: while
  // this call ended only the workspace, the chain record and every draft of it stayed in the store
  // for the life of the process, and neither `authorize` nor `confirm` needs a workspace. So a chain
  // whose life had been ended could still be authorized and its draft still pushed, while
  // `UC-KNOW-10` says "When the harness ends the life of that draft ... And the knowledge base holds
  // no record of the change" (know-knowledge-and-context-architecture.md:276-281). Ending the
  // directory and leaving the authorization is ending the cheaper half. It was also the only
  // unbounded growth in this package: nothing else ever removed a chain.
  //
  // The store goes LAST, after the teardown is awaited. A teardown that throws leaves a directory on
  // this host's disk, and the record is what says that directory belongs to a chain that existed, so
  // losing the record first would leave the leak with nothing naming it. The chain still stops
  // drafting either way, because the workspace is forgotten before the teardown is awaited.
  //
  // Idempotent, and the workspace is forgotten BEFORE the disposal is awaited. The order is the
  // fail-closed one: from the moment somebody asks for the workspace to end, no further draft may
  // come out of it, and a disposal that throws must not leave a chain drafting from a half-torn
  // tree. The error is still raised, so a directory that could not be removed is visible rather
  // than silently leaked.
  //
  // Only the party that opened the chain may end it, and the ORDER of the two lookups here is what
  // that is worth: the record is read and judged before the held workspace is consulted, so a
  // foreign chain answers the same way whether its workspace is still held or was disposed an hour
  // ago. Checking the map first would have made the refusal an oracle for whether somebody is still
  // drafting in it. A chain nobody opened has no workspace to end and answers done, which is what
  // keeps the call idempotent for a caller that cannot know whether it already ran: after a
  // successful end there IS no such chain any more, so the second call takes that same early exit.
  async dispose(input: { chain: string; actor: string }): Promise<void> {
    const record = await this.drafts.chain(input.chain)
    if (!record) {
      return
    }
    requireOpener(record, input.actor)

    // A chain can be known here and hold no workspace: it was disposed already, this process is not
    // the one that opened it, or the clone failed to open after the chain was recorded (`openChain`
    // records the chain first, on purpose). None of those is a reason to leave the record standing,
    // so the teardown is conditional and the close below is not.
    // The feedback rounds go with the chain, unconditionally and before anything can throw: they
    // are what the reviewer of a draft of THIS chain is told the user asked for, and a chain whose
    // life has ended produces no further draft to review.
    this.feedbackRounds.delete(input.chain)

    const workspace = this.held.get(input.chain)
    if (workspace) {
      this.held.delete(input.chain)
      await workspace.dispose()
    }
    await this.drafts.close(input.chain)
  }

  // Memory follows disk (L-O18, WP-41.28). The workspace reaper deleted this chain's directory, so the
  // held handle now points at nothing: drop it and the feedback rounds at once, and the next call on
  // the chain gets the named `WorkspaceGoneError` (or `reopen`) instead of a draft read out of a
  // missing clone. NOT `dispose`: the directory is already gone, the chain record stays (it is the
  // opener's, and `reopen` can rebuild from it), and nothing here may touch another party's chain.
  // Returns whether this process held anything for the chain; unknown chains are a no-op.
  release(chain: string): boolean {
    this.feedbackRounds.delete(chain)
    return this.held.delete(chain)
  }

  // The chain's record, or the store's own `UnknownChainError`. Reused rather than re-declared: the
  // store already names this fact, and a second error type for it would give a route two things to
  // handle for one situation.
  private async requireChain(chain: string): Promise<ChainRecord> {
    const record = await this.drafts.chain(chain)
    if (!record) {
      throw new UnknownChainError(
        `No chain "${chain}" was opened, so there is nothing to draft, revise or authorize in it. ` +
          'It is not opened here either: an invented chain would come with a fresh feedback budget.',
      )
    }
    return record
  }

  // The chain's record, plus the one fact a caller has to establish before it may act INSIDE the
  // chain: that it is the party that opened it. Both halves in one helper, so a call that resolves a
  // chain cannot forget to ask whose it is.
  //
  // `draft`, `feedback` and `dispose` go through here; `authorize` and `confirm` deliberately do
  // not, and that asymmetry is the use-case rather than a gap. The deciding person of `UC-KNOW-29`
  // is NOT the opener: "over the workbench interface the caller and the deciding person are two
  // parties, which is the case the forced classes exist for"
  // (know-knowledge-and-context-architecture.md:833-835). Restricting `authorize` to the opener
  // would therefore make the two-party rule impossible to satisfy and no forced draft could ever be
  // written at all.
  //
  // Those two go through `requireRequester` instead, which asks the OTHER question: not "did you
  // open this chain" but "is this chain open for you". On a chain opened for nobody in particular
  // it passes everybody, and what holds the call is then what it decides about: a grant is minted
  // only for a confirmation the caller itself gave (`judgeConfirmation`), and a confirm without a
  // valid grant for that exact draft is refused inside the writer.
  private async requireOwnChain(chain: string, actor: string): Promise<ChainRecord> {
    const record = await this.requireChain(chain)
    requireOpener(record, actor)
    return record
  }

  private requireWorkspace(chain: string): WriteWorkspace {
    const workspace = this.held.get(chain)
    if (!workspace) {
      throw new WorkspaceGoneError(
        `The chain "${chain}" has no workspace in this process, so there is no tree to take a ` +
          'draft from. It was disposed, or this process is not the one that opened it.',
      )
    }
    return workspace
  }

  // Addressed by the PAIR, which is the security property of the store: two chains can legitimately
  // hold a byte-identical draft, so an id alone would let a confirmation given in one chain reach
  // the draft of that id in another (plan 5.1 point 2, `draft-store.ts:15-20`). The chain is
  // resolved first so an unknown chain says so instead of reading as an unknown draft.
  private async requireDraft(
    chain: string,
    id: string,
  ): Promise<{ record: ChainRecord; draft: Draft }> {
    const record = await this.requireChain(chain)
    return { record, draft: await this.requireDraftOf(record, id) }
  }

  // The second half of the lookup above, split off so that `authorize` and `confirm` can put the
  // requester check BETWEEN the two halves without reading the chain twice. Nothing else changed:
  // the error, the sentence and the order are the ones this method always had.
  private async requireDraftOf(record: ChainRecord, id: string): Promise<Draft> {
    const draft = await this.drafts.get(record.chain, id)
    if (!draft) {
      throw new UnknownDraftError(
        `The chain "${record.chain}" holds no draft "${id}". A changed diff is a DIFFERENT draft ` +
          'rather than a mismatch, so a confirmation naming the old one simply does not find it.',
      )
    }
    return draft
  }

  // One row per decided call, shaped after `AdmissionService.admit`. What reaches the detail is the
  // discriminating fact and nothing else, which is the rule stated above `detailOf` in
  // `admission.ts:79-81`: never the draft's pages or patch, which would put a wiki page's text into
  // a log read by everyone who can read the log, and never the grant, which would write a
  // credential down after handing it out.
  //
  // The target is `<wiki>/<draft id>`. The id is the content hash over `(wiki, base, patch)`, so it
  // identifies the write without describing it (`write-grant.ts`'s `writeReceipt`).
  //
  // The axis stays the default `connector` one: this seam is handed no runId and no attribution, and
  // an agent-axis row without them would claim an attribution nobody supplied
  // (`audit.store.ts:16-22`).
  private record(
    action: string,
    actor: string,
    draft: Draft,
    verdict: { ok: boolean; detail: Record<string, unknown> },
  ): void {
    this.audit.append({
      actor,
      action,
      target: `${draft.wiki}/${draft.id}`,
      outcome: verdict.ok ? 'ok' : 'denied',
      detail: verdict.detail,
    })
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }
}
