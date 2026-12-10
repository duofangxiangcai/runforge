// The errors the git workspace (`git-workspace.ts`) raises by name, and the collision shape one of
// them carries. Split out of that file so a reader of the workspace's git work does not page through
// its error vocabulary; every class is defined here once and imported wherever it is thrown or
// checked with `instanceof`.

// A name a caller can act on. Both the chain id and the wiki name become path segments (of a
// directory and of a URL), so this is a refusal to write outside the root or to reach a repository
// nobody asked for, and it happens before anything is created.
export class UnsafeWorkspaceNameError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeWorkspaceNameError'
  }
}

// Any git call that did not succeed. Named, because "the wiki cannot be reached" and "this draft is
// broken" are different diagnoses, and a caller that catches everything as one thing reports the
// wrong one.
export class WorkspaceGitError extends Error {
  // `options` so a failure that happened WHILE handling another one can carry the first as its
  // `cause` instead of replacing it. The rollback of a failed re-apply is the case it exists for:
  // the two failures are different diagnoses and dropping either leaves a reader unable to tell a
  // workspace that broke while being put back from one that never moved.
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'WorkspaceGitError'
  }
}

// What KIND of disagreement one page carries after a refresh, which is the difference between
// "there are markers in this file" and "this page looks untouched and that IS the finding". One
// sentence for all three read as the first, so the two that carry no marker sent whoever read it
// looking for markers that are not there.
//
//   * `merged`: git merged the two versions and left its conflict markers in the page.
//   * `restored`: the wiki DELETED the page while the draft was editing it. It is back in the tree
//     with the draft's text on it and no marker anywhere, and what is open is whether the page
//     should exist at all.
//   * `held-back`: the draft REMOVES a page the wiki has changed. The removal was not applied, so
//     the page stands there exactly as the wiki now has it, again with no marker.
export type WorkspaceCollisionKind = 'merged' | 'restored' | 'held-back'

export interface WorkspaceCollision {
  path: string
  kind: WorkspaceCollisionKind
}

// The refresh moved the workspace onto the fetched commit and could not put part of the draft back
// mechanically. Named, and carrying the two facts a caller needs rather than only a sentence,
// because this is the one failure of `refresh` that is not a failure at all: the work is IN the
// workspace, the paths below are where the wiki and the draft disagree, and resolving them there is
// what the developer ruled is the agent's (ruling 3 of the doc-agent campaign, 2026-09-17).
//
// An ERROR rather than a second return shape, and that is a constraint rather than a preference:
// `WriteWorkspace.refresh` answers `{ head }` on the seam (`write-shapes.ts`), which this package
// does not own today. A throw carries the extra facts without changing the seam, and it fails in the
// right direction: a caller that does not know this class still stops instead of treating a
// half-applied draft as a clean one. Its proper home is the port, next to `UnavailableWorkspacePort`
// or on the seam itself, once one of those files can be changed.
export class WorkspaceConflictError extends Error {
  constructor(
    message: string,
    // The commit the workspace now stands on. The draft that comes out of it is a draft with THIS
    // base, so it is a different draft with a different id (`write-shapes.ts`'s `Draft`).
    readonly head: string,
    // The pages the agent has to settle before the next draft is taken, in the order the diff names
    // them. Every one of them is in the working tree. A plain list of strings, because that is the
    // shape the gate hands its own caller (`write-gate.service.ts`'s `RefreshOutcome`), and what
    // each of them carries is `collisions` below rather than a second meaning packed into a path.
    readonly paths: string[],
    // The same pages WITH the kind of disagreement each one carries, in the same order. Optional
    // and defaulted, so the three-argument form other units already construct keeps working and
    // keeps meaning what it meant: `merged` is the case the single old sentence described, and it
    // is the only one a caller who does not know about the kinds could have been talking about.
    readonly collisions: readonly WorkspaceCollision[] = paths.map((path) => ({
      path,
      kind: 'merged',
    })),
  ) {
    super(message)
    this.name = 'WorkspaceConflictError'
  }
}

// The workspace directory is not on disk any more. The reaper removes a clone nobody touched for
// two days whether a chain still holds it or not, and a held station 6 draft waits for weeks. It is
// raised by name, before git runs in a directory that is gone, so the gate can answer that the
// workspace is gone and have it built again instead of reporting a git failure.
export class WorkspaceDirectoryMissingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceDirectoryMissingError'
  }
}

// A stored draft's base is no longer in the wiki's branch (its history was rewritten by a force
// push), so the tree the draft was taken from cannot be built again. Raised by `reopen`, by name,
// because it is a fact about the wiki to answer and not a failure to retry.
export class DraftBaseUnreachableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DraftBaseUnreachableError'
  }
}
