// The write path's shape file (WP-39.6). Same role `kb-shape.ts` plays for the read path: this is
// the shape every consumer codes against, and it holds types only, no logic. Two later packages
// build against it (`WP-40.5`'s documentation agent and `WP-40.6`'s doc-review agent), so it is one
// file rather than a shape per module: importing one thing is what keeps the three halves of one
// seam from drifting, and it is also what keeps `draft.ts` and `checks/` from importing each other.
//
// The prose version, with the corpus references and the decisions behind each choice, is the design
// record for this seam. The corpus itself is
// `specs/pipeline/know-knowledge-and-context-architecture.md`.

// ---------------------------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------------------------

// The layers a wiki page can belong to. The machinery layer carries no number and is not in this
// union on purpose: it lives in `agentkit` and no wiki write reaches it (`docs/knowledge-layers.md`).
export type Layer = 'L1' | 'L2' | 'L3' | 'L5'

// Every layer, as a runtime list, because a configured layer name has to be validated against
// something: a value that is a `Layer` to the compiler and none of them at runtime would put a whole
// guideline tree in a layer no check answers for. The union is derived from this array rather than
// the other way round, so there is one place to change when a layer is added.
export const LAYERS = ['L1', 'L2', 'L3', 'L5'] as const satisfies readonly Layer[]

// The layers whose change is forced to a human confirmation, from `UC-KNOW-12`: "Every change to L1,
// L2 or L3 is forced, because these are rules and not facts". L5 is deliberately absent: "An
// addition to L5 stays the call of the caller".
export const RULE_LAYERS = ['L1', 'L2', 'L3'] as const

// The layers that owe a code-path record, from `UC-KNOW-22`: "Every write path to L2, L3 and L5 owes
// that record". L1 is absent because the corpus names three layers and stops there, which is a
// reading of a list rather than an inference (plan decision 5).
export const RECORD_OWING_LAYERS = ['L2', 'L3', 'L5'] as const

// ---------------------------------------------------------------------------------------------
// The draft: a git diff in a server-held workspace
// ---------------------------------------------------------------------------------------------

// A rename arrives as a removal plus an addition rather than a fourth kind. The classifier has to
// force a removal anyway, and a rename removes the old page, so a separate kind would only give the
// classifier a case in which it must not forget to force.
export type FileChangeKind = 'added' | 'modified' | 'removed'

// One file of a diff, as far as the class decision needs it. Line COUNTS rather than the lines
// themselves: what `classifyDraft` asks is "does this draft remove anything", and the removed text
// is what the ramifications report of `UC-KNOW-29` shows a person, which is not this package's.
export interface DiffFile {
  path: string
  kind: FileChangeKind
  addedLines: number
  removedLines: number
}

// A page as the draft leaves it. The mechanical checks read this rather than the patch: a check
// wants the page it is judging, not the delta that produced it, and the workspace can hand over the
// resulting file deterministically because it is the tree the patch was taken from.
//
// Only added and modified paths appear here. A removed page has no content left to check, and the
// class decision has already forced it.
export interface DraftPage {
  path: string
  content: string
}

// What the workspace hands over: everything a draft is made of, before it has an identity.
export interface WorkspaceMaterial {
  wiki: string
  // The commit the patch was taken against, read at the same moment as the patch. A diff means
  // nothing without what it applies to, which is why the base is in the draft id's hash and why the
  // writer compares it against the remote head.
  //
  // NOT the same field as `WriteWorkspace.base` below, and the difference only shows in the one case
  // that matters: `WriteWorkspace.base` is the commit the clone stands at and never changes, while
  // this one follows the workspace's HEAD. They part company after the agent merges an upstream
  // change (plan 5.1 point 3), which is what makes the merged draft a draft with a NEW base and
  // therefore a new id, exactly as the plan describes.
  base: string
  // The unified diff against `base`. This is the draft, and it is what gets applied mechanically.
  patch: string
  pages: DraftPage[]
}

// A draft. Its id is the content hash over `(wiki, base, patch)`, so a confirmation given on one
// diff can never authorize another: a changed diff is not a draft whose hash mismatches, it is a
// DIFFERENT draft, and the confirmation simply does not name it (plan 5.1 point 2).
//
// Two chains can legitimately produce a byte-identical draft (two people fixing the same typo), and
// those are not the same draft: they carry different round counts, reviews and confirmations. So a
// draft is addressed as `(chain, id)` and the id alone is never a store key (plan 5.1 point 2).
export interface Draft {
  // The chain of drafts descending from one request. The feedback counter lives on it, because a
  // round CREATES a new draft and a per-draft counter would sit at one forever (plan decision 4).
  chain: string
  id: string
  wiki: string
  base: string
  patch: string
  files: DiffFile[]
  pages: DraftPage[]
  // Feedback rounds spent on the chain so far, counted at submission. Whose feedback it was does not
  // matter: the corpus puts caller feedback in the same slot as user feedback (`UC-KNOW-11`), so one
  // counter serves both front ends and a session cannot spend the budget and hand a fresh one to the
  // person.
  rounds: number
  // Doc-review attempts spent on THIS draft, 0, 1 or 2.
  //
  // Settled with the developer on 2026-09-10, and it reverses what the plan said: the review runs
  // when the draft is PRODUCED, not when it is authorized, so a caller is shown a draft that has
  // already been read. `UC-KNOW-11`'s second scenario is literally that ("When the agent returns the
  // new draft / Then the doc-review agent runs again"), and the plan had assigned the trigger to
  // `WP-40.5` while leaving this package's own call at authorize, which meant nobody ran it before
  // the person looked. So this package now holds the counter the plan gave to `WP-40.6`.
  //
  // Zero means the reviewer was never asked, and there are two reasons for that. A mechanical check
  // already found something — "a check that code can run never goes to an agent" — and `review` is
  // then absent as well. Or the harness settled the draft itself under `UC-DOCGL-3`, in which case a
  // verdict IS present and nobody was asked for it.
  reviewRounds: number
  // What the doc-review agent said about this draft, absent only in the `reviewRounds: 0` case above.
  //
  // Stored rather than asked again at authorize, and that is sound because of the draft id: it is
  // the content hash, so a draft can never change, and a verdict about it cannot go stale in
  // content. What CAN change underneath it is the reviewer's own rules, and the window is the
  // minutes between drafting and authorizing.
  review?: ReviewVerdict
  class: DraftClass
  checks: MechanicalFinding[]
  // The flag of `UC-KNOW-30`: "the draft carries the flag that it reached the cap". It travels with
  // the draft rather than only with the response, because the draft is what waits for the user.
  capped: boolean
  createdAt: string
}

// ---------------------------------------------------------------------------------------------
// The class decision (`UC-KNOW-12`)
// ---------------------------------------------------------------------------------------------

// Why a draft is forced. A list, because a diff carries several files and an agent free in a
// workspace can touch a page nobody asked about: every path in the diff is classified, not one
// nominated page (plan 5.1 point 5).
//
// `removes` says WHICH of the two shapes a removal takes, and it is a field on the one kind rather
// than a second kind for a reason that outlives this package: `kind` is what `WP-40.5` and
// `WP-40.6` switch on at this seam, so a field is additive for a consumer that reads only `kind`
// and `path`, while a second kind would silently stop matching in every such switch. What it buys
// is a true sentence: a draft that deletes one line out of a page that survives forces on
// `removedLines !== 0` (`forced-class.ts`), and rendered without this field it read as "it removes
// X", which is what a DELETED page reads as. That is the commoner of the two by far, and a person
// confirming a page that disappears decides something else than a person confirming an edit.
export type ForcedReason =
  | { kind: 'removal'; path: string; removes: 'page' | 'text' }
  | { kind: 'rule-layer'; path: string; layer: Layer }

export type DraftClass = { kind: 'free' } | { kind: 'forced'; reasons: ForcedReason[] }

// ---------------------------------------------------------------------------------------------
// The mechanical checks (D3)
// ---------------------------------------------------------------------------------------------

// The three above are the write path's own integrity checks. The five below are the documentation
// guidelines a machine can settle: "Any guideline that can be automatically checked MUST be checked
// by the harness, not by the review Agent." They are grouped as the corpus groups them — one member
// per assertion in `UC-DOCGL-4`'s first scenario, plus `UC-DOCGL-5`'s term check — so every check
// has one sentence of acceptance text to answer to.
export type MechanicalCheck =
  | 'code-path-record'
  | 'copy-state'
  | 'literal-duplicate'
  | 'document-shape'
  | 'ste-sentence'
  | 'ste-voice'
  | 'banned-words'
  | 'term-variants'

// One finding. It deliberately carries NO canonical choice: `UC-KNOW-28` says the agent decides
// which of two copies is canonical and "the harness picks no canonical copy", so there is no field
// here for the harness to fill in.
export interface MechanicalFinding {
  check: MechanicalCheck
  page: string
  detail: string
}

// A page that landed in the store without a verifiable grant. This is an EVENT finding only: it can
// only be seen on what landed, never inside the chain, which is the whole point of `UC-KNOW-22`
// ("the second run is the only one that sees a bypass").
export interface BypassFinding {
  check: 'bypass'
  page: string
  detail: string
}

export type EventFinding = MechanicalFinding | BypassFinding

// What a check reads about the pages that are already there: the duplicate check needs the other
// layers, and nothing else does. Kept as material rather than a store handle so every check stays a
// pure function and the one store read happens in the service that assembles this.
export interface CorpusPage {
  wiki: string
  path: string
  layer: Layer
  content: string
  // Set on a `gitlab:` document that ingestion read from the repository of `wiki`'s project
  // (`UC-KNOW-21`). It is never set on a wiki page. Such a document is the canonical copy of its
  // text in every layer. So the duplicate check also compares a drafted page against it in one
  // layer. The rule: "the wiki carries no second hand-written copy". `path` is the repository
  // path without `.md`, as the document id carries it.
  ingested?: true
}

// ---------------------------------------------------------------------------------------------
// The gate (D4)
// ---------------------------------------------------------------------------------------------

// Why a confirmation the caller offered did not count, which is the one fact that tells the four
// situations behind `needs-human-confirmation` apart. Without it the same sentence answered all
// four, and a single-account operator reading it had no way to learn which one they were in:
//
//   * `none`: no confirmation was sent with the call at all.
//   * `not-the-caller`: `confirmedBy` names somebody other than the authenticated caller, and
//     nobody confirms on anybody else's behalf.
//   * `the-opener`: the confirmation came from the party that opened the chain, which is the
//     two-party rule of `UC-KNOW-29` read backwards.
//   * `agent-run`: the caller is a principal acting THROUGH an agent run, and a run is not a
//     person reading the draft.
//
// It is what the caller OFFERED and never a verdict about a person: the gate decides, this only
// says what it was given.
export type ConfirmationOffer = 'none' | 'not-the-caller' | 'the-opener' | 'agent-run'

// Why a write does not happen. There is no `diff-changed` kind: a changed diff hashes to a different
// draft id, so a confirmation naming the old id fails as `no-grant` rather than as a check somebody
// could forget to write (plan 5.1 point 2).
//
// The three optional fields below are all the same kind of thing and are all additive on purpose:
// a refusal has to name the thing its reader changes, and each of the three is a fact only ONE of
// a kind's producers holds. A consumer that reads only the fields that were there before keeps
// working, which is what `WP-40.5` and `WP-40.6` build against.
export type WriteRefusal =
  // `offered` is the cause, set by whoever established it (the service, at the one place that
  // weighs a confirmation). Absent means the producer did not establish one, never a fifth cause.
  | { kind: 'needs-human-confirmation'; reasons: ForcedReason[]; offered?: ConfirmationOffer }
  // `of` is how many findings the draft carries in total, while `check` and `detail` name the ONE
  // the gate stopped at. Without it the reader cannot tell whether the fix in front of them ends
  // the refusal or is the first of five.
  | { kind: 'mechanical-check'; check: MechanicalCheck; detail: string; of?: number }
  | { kind: 'review-refused'; detail: string }
  | { kind: 'cap-reached'; rounds: number }
  | { kind: 'stale-base'; base: string; head: string }
  | { kind: 'no-grant' }
  // `missing` says which of the two producers this came from, because they are missing two
  // different settings and therefore send their reader to two different places: the writer has no
  // write channel bound (`wiki-writer.port.ts`), and the service cannot mint a grant because
  // `KB_WRITE_GRANT_SECRET` is unset (`write-gate.service.ts`).
  | { kind: 'writer-unavailable'; missing?: 'write-channel' | 'grant-secret' }
  // The patch did not apply to the base it names, even though the base still matches the remote
  // head. That is not a stale base and not a missing grant, it is a patch that cannot be trusted,
  // and it gets its own kind so nobody has to decide which of the other two to misreport it as.
  // Only the writer produces it, like `writer-unavailable`.
  | { kind: 'patch-refused'; detail: string }

export type WriteDecision = { kind: 'allowed' } | { kind: 'refused'; refusal: WriteRefusal }

// ---------------------------------------------------------------------------------------------
// The per-write grant (D5) and the receipt it leaves behind (decision 3)
// ---------------------------------------------------------------------------------------------

// The payload of the signed capability. Shaped after `harness/artifact/attempt-token.ts`: the
// signature carries its own payload, so no table is created. It names ONE draft in ONE chain, it
// expires in minutes, and it is verified inside the writer.
//
// It is never written anywhere a reader of the wiki can see it. What lands in the commit message is
// the receipt below, which is a different signature and useless as a credential.
export interface WriteGrantPayload {
  chain: string
  draftId: string
  purpose: 'wiki-write'
  // Absolute millisecond timestamp.
  exp: number
}

// ---------------------------------------------------------------------------------------------
// The ports this package owns and the two later packages implement
// ---------------------------------------------------------------------------------------------

// What the reviewer said, and whether it read.
//
// `outage` means the reviewer produced NO READING of this draft. The call timed out, it threw, or
// this deployment has no model bound. The refusal stands either way, because an unread draft is
// not an approved one. But the two are different facts about different things. A refusal is about
// the DRAFT and an outage is about this deployment. Only one of them is worth another round of
// authoring.
//
// MEASURED on 2026-09-16: a review killed by the answer lane's 90s timeout came back as a plain
// refusal. The documentation agent's repair loop handed it to the next authoring prompt. The
// prompt said: "The doc-review agent read your last draft and refused it, for these reasons". That
// sent the model rewriting a page nobody had objected to.
//
// A FIELD on the refused kind rather than a third kind. It is the same additive choice
// `ForcedReason.removes` and `WriteRefusal.offered` are made with. `kind` is what every consumer
// switches on. A field is invisible to a reader that only knows the two kinds. A third kind would
// silently stop matching `review.kind === 'refused'` in `write-gate.ts`, in the draft view and in
// the agent's repair loop. Those readings are what keep an unread draft from being written. So the
// safe shape is the one that leaves them true and adds the fact beside them.
//
// `true` rather than `boolean`: absent IS the answer for a reading. An `outage: false` would be a
// second way to say the same thing.
export type ReviewVerdict =
  | { kind: 'approved' }
  | { kind: 'refused'; detail: string; outage?: true }

// Station 6's oracle. The guidelines list exactly what the harness gives it: "ticket details, the
// agreed specs, MR comments, the implementation Agent's final summary, commit hashes and their
// repositories. That is its oracle for judging whether a removal matches what actually changed in
// the code." A removal is judged against this, never against the guidelines alone, which is why the
// field travels rather than being summarized into a sentence.
export interface TicketMaterial {
  ref: string
  details: string
  agreedSpecs: string[]
  mergeRequestComments: string[]
  implementationSummary: string
  commits: { hash: string; repository: string }[]
  // WP-40.17 and UC-CLAR-7. These are the level 1 rulings of this work order.
  // The work order keeps them as decision records (`decision-record.repo.ts`).
  // Station 6 reads them as an input. A ruling becomes knowledge only through station 6.
  // `source` names the cited source and line (`decisionRecordForStation6`).
  // Absent means none. No required part of the input set depends on it.
  decisionRecords?: { question: string; ruling: string; source: string }[]
  // The code the work order shipped, as the diff of its merged merge request. Station 6 judges
  // pages against it. Its reviewer uses it to tell an intentional removal from an incidental one.
  // So both get the same text. It is absent when the merge request could not be read. The
  // prompts then say so.
  shippedDiff?: ShippedDiff
  // The parts the harness could not read. The run went on without them, and the prompts say so.
  unread?: string[]
}

export interface ShippedDiff {
  // The merged merge request the diff is of, as `repository!iid`.
  mergeRequest: string
  // The unified diff, file by file, cut at the size budget.
  diff: string
  // Present when the diff was cut. It names the cut. Without it, a reader of a cut diff takes
  // every file past the cut as unchanged.
  truncation?: string
}

// What the harness hands the reviewer. A request rather than a draft alone, because the draft
// carries no prompt, no ticket and no caller identity, and all three are things only the caller
// knows.
export interface DocReviewRequest {
  draft: Draft
  // **The presence of this field IS the caller signal**, and there is deliberately no separate
  // flag: the documentation agent always has a prompt and Station 6 never does. Whether a given
  // removal is COVERED by the prompt is a reading task, so the reviewer answers it and the harness
  // does not try to.
  //
  // It is recorded on the chain rather than on the draft (`ChainRecord.userPrompt`): a chain
  // descends from one request, and a per-draft prompt would allow one chain whose first draft comes
  // from the documentation agent and whose second comes from Station 6, which is not a situation
  // any use-case describes.
  userPrompt?: string
  // The feedback rounds the chain has spent since, in the order they were given, and absent until
  // there is one.
  //
  // It exists because the reviewer judges the draft IN FRONT OF IT. So it has to be told the
  // request as it now stands. `review-prompt.ts`'s lane 6 makes the prompt load-bearing for every
  // removal ("covered by the user prompt: always allowed"). The opening sentence used to be all
  // the reviewer saw. So a removal asked for in round two read as one nobody had asked for.
  //
  // **It does not move `userPrompt` onto the draft.** The argument above stands untouched. A chain
  // still descends from ONE request. The presence of `userPrompt` is still the caller signal, and
  // Station 6 still has neither field. What arrives here is that same request being refined. So it
  // travels BESIDE the opening text instead of replacing it. A reviewer shown one merged block
  // could no longer tell the original ask from what was added to it. A replaced `userPrompt` would
  // lose the first ask entirely on the round that did not repeat it.
  feedback?: string[]
  // Absent for the documentation agent, whose oracle is the prompt.
  ticket?: TicketMaterial
  // The L1 and L3 pages of the corpus the gate read, minus the pages this draft changes.
  // Read-only context: it is never counted as a changed file.
  // The reviewer uses it to see a rule that a changed page restates, and asks for a link.
  // Absent when the corpus holds none. See `lowerLayerPages` in `write-corpus.ts`.
  lowerLayers?: readonly CorpusPage[]
}

// `WP-40.6`. Bound here to an implementation that refuses BY NAME when nothing provides it, the way
// `UnavailableConfigWriter` does (`harness/config-model/config-write.port.ts:41`): a deployment
// without the reviewer gets a refusal rather than a mock that pretends to succeed. That single
// choice is what keeps this package from silently becoming a gate that passes everything.
export interface DocReviewPort {
  review(request: DocReviewRequest): Promise<ReviewVerdict>
}

// The workspace a chain works in. Fetch-only: a clone plus a remote plus a token in reach of the
// agent is a bypass of this entire package, so the push happens server-side in the writer under the
// grant, and the agent never has a path to `origin` (plan 5.1 point 1).
export interface WriteWorkspace {
  readonly chain: string
  readonly wiki: string
  readonly base: string
  // The directory the agent may change whatever it needs in. It is on the seam rather than derived
  // from a configured root plus the chain id, because the derivation would be a second answer to
  // where the workspace is, and the two would disagree the first time the implementation nests or
  // renames a directory. The clone under it holds no credential and no way to push (point 1 above),
  // which is what makes handing the path out safe at all.
  readonly root: string
  // The draft material as the workspace stands right now. Called again after feedback, which is why
  // the same workspace produces successive drafts.
  material(): Promise<WorkspaceMaterial>
  // Bring the upstream change into the workspace so the agent can merge it, and report the head it
  // fetched. This exists because of the two halves of plan 5.1 point 3: a moved wiki fails closed,
  // and the merge is the agent's to do. The agent holds no credential (point 1), so only the server
  // can fetch, which is why fetching is a method on the workspace rather than something its holder
  // does. It fetches and nothing else: no merge, no checkout, no reset, because a server-side merge
  // would be the harness authoring a draft.
  refresh(): Promise<{ head: string }>
  // Explicit rather than a timer: `UC-KNOW-10` ends the life of a draft nobody authorizes, and
  // `WP-40.5` owns when that happens. This package owns the fact that it can be done at all.
  dispose(): Promise<void>
}

export interface WriteWorkspacePort {
  open(wiki: string, chain: string): Promise<WriteWorkspace>
  // Rebuilds the workspace of a chain this process holds none for, after a restart. The tree
  // stands on the stored draft's `base` with its `patch` applied. That is the tree the draft came
  // from. The method is optional. A port without it answers that the workspace is gone.
  reopen?(wiki: string, chain: string, at: { base: string; patch: string }): Promise<WriteWorkspace>
}

export interface WikiWriteRequest {
  draft: Draft
  // The signed grant, verified inside the writer so a call without one fails there and not only at
  // the route.
  grant: string
}

// A union rather than a throw: a refusal is an outcome the caller renders, and the same shape the
// gate produces. `UnavailableWikiWriter` returns `writer-unavailable` here.
export type WikiWriteOutcome =
  | { kind: 'written'; commit: string; grantId: string }
  | { kind: 'refused'; refusal: WriteRefusal }

export interface WikiWriterPort {
  write(request: WikiWriteRequest): Promise<WikiWriteOutcome>
}

// The caches `UC-KNOW-22` has a wiki event invalidate: "the harness re-indexes the search and
// invalidates the injection and guideline caches". Neither cache exists yet, both belong to
// `WP-39.7`, and this is a port rather than an implementation for exactly that reason: the event
// receiver can be shown to invalidate them without a cache being there to pretend about, which is
// what the plan asks for in section 6.
export interface KnowledgeCachePort {
  // The memory pages a session start injects verbatim (L1 and L2).
  invalidateInjection(wiki: string, page: string): Promise<void>
  // The guideline layer a session fetches on demand (L3).
  invalidateGuidelines(wiki: string, page: string): Promise<void>
}

// ---------------------------------------------------------------------------------------------
// The route-level outcomes (D9)
// ---------------------------------------------------------------------------------------------

// What a request for the next draft answers. It is a union rather than a `Draft` because the round
// budget of `UC-KNOW-30` is spent by every draft after the first, not only by the ones a caller
// labels as feedback: "the harness holds the draft and counts the rounds, so the cap belongs to the
// harness and not to the agent" (`:857-858`), and a counter a caller can walk around by choosing
// another route is the agent's, not the harness's.
export type DraftOutcome =
  | { kind: 'drafted'; draft: Draft }
  | { kind: 'capped'; draft: Draft; cap: number }

export type FeedbackOutcome =
  | { kind: 'revised'; draft: Draft }
  // `UC-KNOW-30`: at the cap the harness ends the rounds, the draft goes to the user with the flag,
  // and no new draft is produced. The draft in here is the capped one and `draft.capped` is true.
  | { kind: 'capped'; draft: Draft; cap: number }

export type AuthorizeOutcome =
  | { kind: 'authorized'; grant: string; expiresAt: number }
  | { kind: 'refused'; refusal: WriteRefusal }

export type ConfirmOutcome =
  | { kind: 'written'; commit: string; grantId: string }
  | { kind: 'refused'; refusal: WriteRefusal }

// ---------------------------------------------------------------------------------------------
// The page event (D7)
// ---------------------------------------------------------------------------------------------

export type WikiPageEventKind = 'create' | 'update' | 'delete'

// What the wiki platform reports. The message is what carries the receipt, so a delivery without one
// is exactly the bypass the event check exists to see.
export interface WikiPageEvent {
  wiki: string
  page: string
  kind: WikiPageEventKind
  commit?: string
  message?: string
}

// ---------------------------------------------------------------------------------------------
// The two numbers of decision 4, in one place
// ---------------------------------------------------------------------------------------------

// `UC-KNOW-30` says "the configured cap" and names no number. Ten, via `KB_WRITE_FEEDBACK_CAP`, set
// deliberately high: how long to keep giving feedback is the requester's judgement, and the use-case
// does not allow NO cap because it makes the harness hold the count precisely so that neither the
// agent nor the caller decides when to stop. A draft that has taken ten rounds has a problem an
// eleventh round will not fix.
export const DEFAULT_FEEDBACK_CAP = 10

// The doc-review loop's own cap, which resets on every new draft. `WP-40.6` owns the counter; the
// number is recorded here because both caps reach the same exit and two different numbers read as
// one number to everybody looking at the flag (plan decision 4).
export const DOC_REVIEW_ROUND_CAP = 2

// How long a grant is good for. Minutes, because the confirm call follows the authorize call
// immediately; the window exists for the round trip, not for a person to think in.
export const WRITE_GRANT_TTL_MS = 300_000
