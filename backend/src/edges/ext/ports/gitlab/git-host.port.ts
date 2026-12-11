import type { CredentialAllow, CredentialHit } from './credential-scan'
import type { CallContext, DbTime, PortRead, WriteContext, WriteOutcome } from '../types'

export type { CredentialAllow, CredentialHit }

// GitHostPort (EXT §2.3). Reads: subject gitlab-read (cacheable unless ctx.fresh). Writes: subject
// gitlab-write, bot identity, marker for confirm. Git: subject gitlab-git.

export interface MrRef {
  project: string
  iid: number
}

export interface MrFacts {
  project: string
  iid: number
  title: string
  description: string
  state: string // opened | merged | closed | locked
  draft: boolean
  sourceBranch: string
  targetBranch: string
  headSha: string
  mergeCommitSha: string | null
  detailedMergeStatus: string | null
  hasConflicts: boolean
  author: string | null
  webUrl: string
  updatedAt: string
}

export interface MrFilter {
  state?: 'opened' | 'merged' | 'closed' | 'all'
  sourceBranch?: string
  targetBranch?: string
  updatedAfter?: DbTime
}

export interface PipelineFacts {
  id: number
  sha: string
  ref: string
  status: string
  source: string | null
  createdAt: string
  updatedAt: string
  webUrl: string
}

export interface JobFacts {
  id: number
  name: string
  stage: string
  status: string
  failureReason: string | null
  allowFailure: boolean
  startedAt: string | null
  finishedAt: string | null
  webUrl: string
}

export interface ApprovalFacts {
  approved: boolean
  approvalsRequired: number
  approvalsLeft: number
  approvedBy: string[]
  // Approvals given after the last push (system notes newest first, cut at "added N commits").
  approvedSinceLastPush: string[]
}

export interface PublishRequest {
  project: string
  sourceBranch: string
  targetBranch: string
  title: string
  description: string
  draft: boolean
  runId: string
  planId?: string
}

export interface CommitFilesRequest {
  project: string
  branch: string
  startBranch: string
  message: string
  files: Record<string, string> // path → full text content
}

export interface NormalisedPush {
  project: string
  fromRef: string // agent/** Unit branch
  toRef: string
  trailers: Record<string, string> // server-side data only
}

export interface UnitBranchPush {
  project: string
  ref: string // must match agent/**
  bundle: ReadableStream<Uint8Array> | Uint8Array
  expectHead: string // '' = the branch must not exist yet
  allow: CredentialAllow
}

export interface CloneCredentialRequest {
  attemptId: string
  runId: string
  project: string
  durationBudgetS: number
  graceS?: number
}

export interface CloneCredential {
  grantId: string
  username: string
  token: string // handed to CAP once, never stored
  scopes: ['read_repository']
  project: string
  expiresAt: DbTime
}

export interface DiffFileFacts {
  path: string
  oldPath?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  added: number
  removed: number
  patch?: string // absent when GitLab collapsed it (too large)
}

export interface CommitFacts {
  sha: string
  subject: string
  body: string
  trailers: Record<string, string>
}

// The change of `to` against its merge base with `from` (three-dot diff).
export interface CompareFacts {
  base: string
  head: string
  files: DiffFileFacts[]
  commits: CommitFacts[]
}

export interface ProtectedBranchFacts {
  branch: string
  protected: boolean
  pushAccess: string[]
  mergeAccess: string[]
  allowForcePush: boolean
}

export type GitHostWriteOp =
  | { kind: 'publishMr'; project: string; sourceBranch: string }
  | { kind: 'closeMr'; ref: MrRef }
  | { kind: 'updateMr'; ref: MrRef; title?: string; description?: string }
  | { kind: 'undraft'; ref: MrRef }
  | { kind: 'merge'; ref: MrRef }
  | { kind: 'comment'; ref: MrRef }
  | { kind: 'retryJob'; project: string; jobId: number }
  | { kind: 'pushNormalised'; project: string; toRef: string; expectedSha: string }
  | { kind: 'pushUnitBranch'; project: string; ref: string; expectedHead: string }

export interface GitHostPort {
  readMr(ref: MrRef, ctx: CallContext): Promise<PortRead<MrFacts>>
  listMrs(project: string, filter: MrFilter, ctx: CallContext): Promise<PortRead<MrFacts[]>>
  readPipelines(
    project: string,
    sel: { sha?: string; mrIid?: number; updatedAfter?: DbTime },
    ctx: CallContext,
  ): Promise<PortRead<PipelineFacts[]>>
  readJobs(project: string, pipelineId: number, ctx: CallContext): Promise<PortRead<JobFacts[]>>
  readApprovals(ref: MrRef, ctx: CallContext): Promise<PortRead<ApprovalFacts>>
  readBranch(
    project: string,
    branch: string,
    ctx: CallContext,
  ): Promise<PortRead<{ headSha: string }>>
  readFile(
    project: string,
    ref: string,
    path: string,
    maxBytes: number,
    ctx: CallContext,
  ): Promise<PortRead<string>>
  // `from` '' = the project's default branch.
  compare(
    project: string,
    from: string,
    to: string,
    ctx: CallContext,
  ): Promise<PortRead<CompareFacts>>
  // Repositories a ticket's work may touch: the Run's own, then projects whose MRs mention the ticket.
  discoverRepoCandidates(
    project: string,
    ticket: string,
    ctx: CallContext,
  ): Promise<PortRead<Array<{ repo: string; why: string }>>>
  readMrActivity(
    ref: MrRef,
    ctx: CallContext,
  ): Promise<PortRead<{ lastPushAt: string | null; changedFiles: number }>>
  readProtectedBranch(
    project: string,
    branch: string,
    ctx: CallContext,
  ): Promise<PortRead<ProtectedBranchFacts>>
  // Blob paths of the tree at `ref` down to maxDepth directories (PKT evidence scan); over the page cap
  // → truncated, never an error. absent: unknown ref / project.
  listTree(
    project: string,
    ref: string,
    opts: { maxDepth: number },
    ctx: CallContext,
  ): Promise<PortRead<{ paths: string[]; truncated: boolean }>>

  publishMr(req: PublishRequest, w: WriteContext): Promise<WriteOutcome<MrRef>>
  undraft(ref: MrRef, w: WriteContext): Promise<WriteOutcome<void>>
  merge(
    ref: MrRef,
    w: WriteContext & { expect: string; message?: string },
  ): Promise<WriteOutcome<{ mergeSha: string }>>
  // Closes an MR (publish-mr closes the same Run's older MR, PI-8). Closed already = applied.
  closeMr(ref: MrRef, w: WriteContext): Promise<WriteOutcome<void>>
  // Title and/or description (publish-mr-meta). The same values again = applied without a write.
  updateMr(
    ref: MrRef,
    patch: { title?: string; description?: string },
    w: WriteContext,
  ): Promise<WriteOutcome<void>>
  comment(ref: MrRef, body: string, w: WriteContext): Promise<WriteOutcome<{ noteId: number }>>
  retryJob(
    project: string,
    jobId: number,
    w: WriteContext,
  ): Promise<WriteOutcome<{ newJobId: number }>>

  pushNormalised(req: NormalisedPush, w: WriteContext): Promise<WriteOutcome<{ headSha: string }>>
  pushUnitBranch(req: UnitBranchPush, w: WriteContext): Promise<WriteOutcome<{ headSha: string }>>
  // One commit of whole files onto `branch` (created from `startBranch` when missing) through the
  // Commits API, bot identity (PKT open-mr). Idempotent by content: files already equal → applied with
  // the current head and no commit, so a retry after an unknown result never commits twice.
  commitFiles(req: CommitFilesRequest, w: WriteContext): Promise<WriteOutcome<{ headSha: string }>>

  confirm(
    op: GitHostWriteOp,
    w: WriteContext,
  ): Promise<PortRead<{ applied: boolean; value?: unknown }>>

  issueCloneCredential(
    req: CloneCredentialRequest,
    ctx: CallContext,
  ): Promise<WriteOutcome<CloneCredential>>
  revokeCloneCredentials(
    sel: { attemptId: string } | { runId: string },
    ctx: CallContext,
  ): Promise<{ revoked: number; pending: number }>
}

export const GIT_HOST_PORT = Symbol('GIT_HOST_PORT')
