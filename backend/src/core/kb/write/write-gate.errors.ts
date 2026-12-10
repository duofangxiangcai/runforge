// The errors the write gate (`write-gate.service.ts`) raises by name, and the two outcome shapes of
// its calls that are not the seam's (`write-shapes.ts`). Split out of the service so its draft chain
// reads without them; every class is defined here once and the service re-exports it, so an
// `instanceof` against either path checks the same class.
import type { WorkspaceCollision } from './git-workspace.errors'
import type { Draft } from './write-shapes'

// A draft nobody produced in a chain somebody opened. Its own type, next to the store's
// `UnknownChainError`, because the two are different facts about a caller: one named a chain that
// does not exist, the other named a draft inside a chain that does. A route renders them
// differently and a person fixes them differently.
export class UnknownDraftError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnknownDraftError'
  }
}

// The chain is known and this process holds no workspace for it: it was disposed, or the process
// restarted. Recorded as its own error rather than folded into `UnknownChainError`, because the
// remedy differs: an unknown chain is a caller's typo, a gone workspace is a chain that has to be
// started again.
//
// **The documentation agent raises it too**, on the two places it asks for a chain's root and is
// answered `undefined` (`doc-agent.draft.ts`'s `settle` and `author`). Those used to raise
// `NoDraftYetError`, so the sentence written here travelled as the 404 of "this process cannot
// address what you named" while saying the opposite, that the chain is known and its clone is gone.
// One sentence, one error, one status code.
//
// The limit behind it, stated rather than hidden: the workspaces are held in a MAP IN THIS PROCESS,
// like `write-grant.ts`'s `SingleUseGrants`. A workspace is a directory on this host's disk, so it
// cannot be shared with another instance anyway; what a multi-instance deployment would need is a
// router that sends a chain's calls back to the instance holding its clone, and that is `WP-40.5`'s
// lifecycle question rather than something this map can solve.
export class WorkspaceGoneError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceGoneError'
  }
}

// A caller acting inside a chain another party opened. `draft`, `feedback` and `dispose` raise it,
// because a chain id is a HANDLE and never a permission: it travels in responses, in logs and in an
// agent's own transcript, and while a chain was addressed by its id alone, any authenticated caller
// holding one could take a draft out of somebody else's workspace, spend the feedback budget of
// `UC-KNOW-30` for them, or delete the tree their next diff is taken against. None of those is a
// path to an unconfirmed write, and every one of them is one party acting inside another's work.
//
// The message names NEITHER party, which is the one thing this error has to get right. Echoing the
// recorded opener back answers the only question a stranger holding an id still has, namely whose
// chain it is and therefore whose name to put in a `confirmedBy` field; echoing the caller writes
// that name into every log the refusal reaches. So the sentence carries the rule and no name at all.
//
// **Naming no party turned out not to be enough, and the second run measured it.** The three
// sentences in `write-gate.service.ts` (`requireRequester`, `requireChainParty`, `requireOpener`)
// differ from each other and from `requireChain`'s unknown-chain sentence, and all four went out as
// the body of the 404. So a stranger holding a chain id read off that the chain exists, and WHICH
// relationship to it they lacked, which is the oracle the 404-over-403 choice was made to close.
// The sentences stay exactly as they are, because they are what the audit row and the log need;
// what changed is that `kb-write.controller.ts` no longer puts any of them in the response. The
// body is one constant sentence for the whole family, so the service may keep saying precisely what
// happened.
//
// **`authorize` and `confirm` raise it too since 2026-09-18, on a chain that records a requester**
// (`requireRequester`). They did not before, and that is what the live run found: a chain opened for
// one person could be authorized by any other. The asymmetry that remains is a different one and it
// is still the use-case: those two calls are the REQUESTER's rather than the opener's, because the
// deciding person of `UC-KNOW-29` is not the party that opened the chain.
//
// **`refresh` raises it for a third question**, the union of the two (`requireChainParty`): it is
// open to the opener and to the party the chain was opened for, and closed to everybody else. A
// refresh moves the tree every later draft comes from, so it cannot be open to any authenticated
// caller; and it cannot be the opener's alone either, because the chain a documentation-agent draft
// lives in is opened under a service actor and the person holding the `stale-base` refusal would
// then have no way to act on it.
//
// **Why a chain that is not this caller's is a 404 and never a 403**, which is this error's own
// decision and not the route's to make differently. A 403 says "this exists and is not yours", and
// that hands a stranger holding a chain id the three things the id alone does not tell it: that the
// chain is real, that somebody else holds it, and therefore that there is a name worth guessing for
// the `confirmedBy` field. The routes already answer 404 for a `(chain, id)` the store does not
// hold, so a foreign chain answering the same status puts it in the same class as an id that names
// nothing. The check runs BEFORE the draft is resolved for the same reason: otherwise the two
// answers would differ in their sentence, and a stranger could read off whether the chain is holding
// a draft right now.
export class ForeignChainError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ForeignChainError'
  }
}

// What `openChain` answers: the chain's identity, the directory to work in, and the commit that
// work will be a diff against. All three are needed together, because that is what a draft is under
// plan 5.1: the documentation agent changes what it needs to in `root`, and the diff against `base`
// is the draft.
//
// `root` is TAKEN from the workspace and never derived here from a configured root plus the chain
// id. The seam states the reason at `write-shapes.ts`'s `WriteWorkspace.root`: the derivation
// would be a second answer to where a chain's clone lives, and the two would disagree the first
// time the implementation nests or renames a directory. Handing the path out is safe only because
// of plan 5.1 point 1, which the workspace honours: the clone under it is fetch-only, it holds no
// credential and no way to push, so an agent free in that directory still has no path to `origin`.
export interface OpenedChain {
  chain: string
  root: string
  base: string
}

// What a refresh of a chain answers, from the developer's ruling of 2026-09-17 (ruling 3 of the
// doc-agent campaign): a commit that lands in the wiki while a chain is open no longer ends the
// chain, the clone is refreshed and the draft re-applied, and the refreshed draft is a NEW draft
// that goes through review again and needs an authorization of its own.
//
// A union rather than a draft and a flag, for the reason every other outcome in this package is one:
// the four answers send the caller to four different next steps, and a caller that reads only
// `draft` would walk into a conflict without noticing it.
//
// It lives HERE rather than in `write-shapes.ts` because that file belongs to the seam three
// packages share, and this is the shape of one service call. `OpenedChain` above is placed for the
// same reason.
export type RefreshOutcome =
  // NO NEW DRAFT IS OWED, which is one answer to two states and the difference matters to what the
  // caller does next. Either the wiki has not moved past the draft this chain holds, and that draft
  // is still the draft: its id, its verdict and any grant minted for it all still stand. Or the
  // chain holds NO draft at all, in which case the workspace may very well have been moved by this
  // call and there was simply nothing to re-apply onto it; `head` is then the commit the next
  // `draft` call will be taken against.
  | { kind: 'current'; head: string }
  // The wiki moved, the work was re-applied on top of it, and this is the draft that came out. It
  // has a new base and therefore a new id, so the grant of the earlier draft names nothing that
  // exists: authorize this one.
  | { kind: 'refreshed'; head: string; draft: Draft }
  // The wiki moved and parts of the draft do not re-apply. The workspace stands on the new commit
  // with the disagreement left in the named pages, which is where the agent settles it (the ruling:
  // the agent resolves the conflicts itself).
  //
  // **Then call `refresh` AGAIN rather than `draft`.** The second refresh finds the workspace
  // already on the fetched head, so it conflicts with nothing, and it produces the draft at
  // `cost: 'none'` because nobody asked for this draft (see the method). A `draft` call spends a
  // round of `UC-KNOW-30` whenever the chain's last draft was writable, and a round spent on a
  // commit somebody else pushed is a round the person who opened the chain never used.
  //
  // `collisions` is the same set as `paths` WITH the kind of disagreement each page carries
  // (`git-workspace.errors.ts`'s `WorkspaceCollision`), and it travels because the reader that
  // settles them is a model rather than a person: `merged` leaves git's markers in the page, while
  // `restored` and `held-back` leave no marker anywhere, so an agent handed paths alone goes
  // looking for markers that are not there and reports the page as clean. The adapter has carried
  // the kinds since 2026-09-18 and this outcome threw them away one layer above it, which made the
  // ruling's second sentence ("the agent resolves the conflicts itself") unanswerable from the data
  // the caller got.
  //
  // Both fields and not one: `paths` is what a caller that only prints a list is owed and is already
  // read by callers that know nothing about the kinds, and the two are the same pages in the same
  // order, so neither can say something the other denies.
  | { kind: 'conflicted'; head: string; paths: string[]; collisions: readonly WorkspaceCollision[] }
  // The chain's rounds had already ended, so no draft comes out of it whatever the wiki does
  // (`UC-KNOW-30`). The workspace was still moved: the flagged draft is what waits for the user.
  | { kind: 'capped'; draft: Draft; cap: number }
