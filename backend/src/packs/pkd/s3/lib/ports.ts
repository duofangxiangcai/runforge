// Port views the S3/S4 plugins call beyond the ones in shared/ports.ts (EXT.md §2.3 GitHostPort,
// CiCauseSource; PKD §10 A-7, A-13). Optional methods are capabilities the bound adapter may not
// offer yet; a plugin answers `port-unconfigured` when one is missing, never an empty value (PI-4).
import type { PortRead } from '../../../lib/plugin'
import type { WriteCtx, WriteOutcomeView } from '../../shared/ports'

type Ctx = {
  correlation: Record<string, string | undefined>
  deadline?: string
  signal?: AbortSignal
  fresh?: boolean
}

export const CI_CAUSES = [
  'green',
  'retry',
  'transient',
  'infra',
  'target-red',
  'code',
  'unclear',
] as const
export type CiCauseName = (typeof CI_CAUSES)[number]

/** CIO's record for one pipeline (A-13), as `pkd.ci-cause@1` carries it. */
export interface CiCauseRecord {
  sha: string
  pipelineId: number
  mrIid?: number
  cause: CiCauseName
  jobs: Array<{ name: string; status: string; errorKind?: string }>
  attributedAt: string
}

// EXT CiCauseSource over CIO's view ci_cause_current: `read(pipelineId)` is the EXT signature;
// `current` resolves the newest record for the MR head or the merge commit (A-7 `ciCause.read(sha | mrHead)`).
export interface CiCauseReadPort {
  read(pipelineId: number, ctx: Ctx): Promise<PortRead<CiCauseRecord>>
  current?(sel: CiSelection, ctx: Ctx): Promise<PortRead<CiCauseRecord>>
}
// `sourceBranch` names an MR by its branch (PKT's toolchain / binding MR) instead of a commit.
export type CiSelection = {
  project: string
  of: 'mrHead' | 'mergeCommit'
  sha: string | null
  sourceBranch?: string
}

export interface MrRef {
  project: string
  iid: number
}
export interface MrFactsView {
  project: string
  iid: number
  title: string
  description: string
  state: string
  draft: boolean
  sourceBranch: string
  targetBranch: string
  headSha: string
  mergeCommitSha: string | null
  hasConflicts: boolean
  webUrl: string
  updatedAt: string
}
export interface PipelineView {
  id: number
  sha: string
  status: string
  createdAt: string
}
export interface ApprovalView {
  approved: boolean
  approvedBy: string[]
  approvedSinceLastPush: string[]
}

export interface MrReadPort {
  readMr(ref: MrRef, ctx: Ctx): Promise<PortRead<MrFactsView>>
  listMrs(
    project: string,
    filter: { state?: string; sourceBranch?: string },
    ctx: Ctx,
  ): Promise<PortRead<MrFactsView[]>>
  readPipelines(
    project: string,
    sel: { sha?: string; mrIid?: number },
    ctx: Ctx,
  ): Promise<PortRead<PipelineView[]>>
  readApprovals(ref: MrRef, ctx: Ctx): Promise<PortRead<ApprovalView>>
  // Last push time (system note "added N commits") and changed-file count; not on the EXT port yet.
  readMrActivity?(
    ref: MrRef,
    ctx: Ctx,
  ): Promise<PortRead<{ lastPushAt: string | null; changedFiles: number }>>
}

export type GitHostOp =
  | { kind: 'undraft'; ref: MrRef }
  | { kind: 'merge'; ref: MrRef }
  | { kind: 'comment'; ref: MrRef }
  | { kind: 'pushNormalised'; project: string; toRef: string; expectedSha: string }

export interface MrWritePort {
  undraft(ref: MrRef, w: WriteCtx): Promise<WriteOutcomeView<void>>
  merge(
    ref: MrRef,
    w: WriteCtx & { expect: string; message?: string },
  ): Promise<WriteOutcomeView<{ mergeSha: string }>>
  comment(ref: MrRef, body: string, w: WriteCtx): Promise<WriteOutcomeView<{ noteId: number }>>
  confirm(op: GitHostOp, w: WriteCtx): Promise<PortRead<{ applied: boolean; value?: unknown }>>
}

export interface GitPushPort {
  pushNormalised(
    req: { project: string; fromRef: string; toRef: string; trailers: Record<string, string> },
    w: WriteCtx,
  ): Promise<WriteOutcomeView<{ headSha: string }>>
  confirm(op: GitHostOp, w: WriteCtx): Promise<PortRead<{ applied: boolean; value?: unknown }>>
}

export const ctxOf = (
  req: {
    meta: { runId: string | null; entryKey: string | null; attemptId: string | null }
    deadline: string
    signal: AbortSignal
  },
  fresh = false,
): Ctx => ({
  correlation: {
    runId: req.meta.runId ?? undefined,
    entryKey: req.meta.entryKey ?? undefined,
    attemptId: req.meta.attemptId ?? undefined,
  },
  deadline: req.deadline,
  signal: req.signal,
  ...(fresh ? { fresh: true } : {}),
})
