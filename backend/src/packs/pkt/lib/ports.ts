// The port shapes PKT plugins call (PH hands a plugin only the ports its manifest names; PhPortsModule
// picks the methods). Methods marked optional are capabilities the bound EXT adapters do not offer yet;
// a plugin answers `port-unconfigured` (Source) or `scope-refused` (Effector) when one is missing,
// never an empty value. Bound adapters: edges/ext/ports/{gitlab,config-repo,ci-cause}.
import type { PortRead } from '../../lib/plugin'
import type { WriteCtx, WriteOutcomeView } from '../../pkd/shared/ports'

export type Ctx = {
  correlation: Record<string, string | undefined>
  deadline?: string
  signal?: AbortSignal
  fresh?: boolean
}

export interface MrRef {
  project: string
  iid: number
}

// gitHost.read (`listTree` is not on the EXT port yet: without it the evidence scan probes the
// well-known root marker files only and reports `truncated`).
export interface GitHostReadView {
  readFile(
    project: string,
    ref: string,
    path: string,
    maxBytes: number,
    ctx: Ctx,
  ): Promise<PortRead<string>>
  listTree?(
    project: string,
    ref: string,
    opts: { maxDepth: number },
    ctx: Ctx,
  ): Promise<PortRead<{ paths: string[]; truncated: boolean }>>
}

// gitHost.git: commit files onto a branch (created from `startBranch` when missing; a no-op when the
// tree is already equal). Not on the EXT port yet (GitLab Commits API).
export interface GitCommitView {
  commitFiles?(
    req: {
      project: string
      branch: string
      startBranch: string
      message: string
      files: Record<string, string>
    },
    w: WriteCtx,
  ): Promise<WriteOutcomeView<{ headSha: string }>>
}

export type GitHostWriteOp =
  | { kind: 'publishMr'; project: string; sourceBranch: string }
  | { kind: 'merge'; ref: MrRef }
export interface GitHostWriteView {
  publishMr(
    req: {
      project: string
      sourceBranch: string
      targetBranch: string
      title: string
      description: string
      draft: boolean
      runId: string
    },
    w: WriteCtx,
  ): Promise<WriteOutcomeView<MrRef>>
  merge(
    ref: MrRef,
    w: WriteCtx & { expect: string },
  ): Promise<WriteOutcomeView<{ mergeSha: string }>>
  confirm(op: GitHostWriteOp, w: WriteCtx): Promise<PortRead<{ applied: boolean; value?: unknown }>>
}

// configRepo.read (EXT ConfigRepoPort).
export interface RuntimeBindingRead {
  repo: string
  env?: string
  profileKey?: string
  active: boolean
  observedAt?: string // the config ref's commit the binding was read at
}
export interface RuntimeProfileRead {
  profileKey: string
  commands: Record<string, string[]>
  image: string
  configRev: string
}
export interface ConfigRepoReadView {
  readRuntimeBinding?(repo: string, ctx: Ctx): Promise<PortRead<RuntimeBindingRead>>
  readRuntimeProfile?(
    sel: { repo: string; name: string; ref?: string | null },
    ctx: Ctx,
  ): Promise<PortRead<RuntimeProfileRead>>
}

// configRepo.write (EXT ConfigRepoPort): proposeBinding sets the given binding sections (others kept)
// and writes `profiles` (profiles/<id>.json) in the same commit;
// `branch` (the Run's binding branch), `merge` + `projectPath` serve merge-binding-mr.
export interface ConfigRepoWriteView {
  projectPath?(): string | null
  proposeBinding?(
    change: {
      repo: string
      binding: Record<string, unknown>
      title?: string
      branch?: string
      profiles?: Record<string, unknown>
    },
    w: WriteCtx & { expect: string },
  ): Promise<WriteOutcomeView<MrRef>>
  merge?(
    ref: MrRef,
    w: WriteCtx & { expect: string },
  ): Promise<WriteOutcomeView<{ mergeSha: string }>>
  confirm?(
    op: { kind: 'proposeBinding' } | { kind: 'merge'; ref: MrRef },
    w: WriteCtx,
  ): Promise<PortRead<{ applied: boolean; value?: unknown }>>
}

/** CIO's record (same shape as pkd.ci-cause@1). */
export interface CiCauseRecord {
  sha: string
  pipelineId: number
  mrIid?: number
  cause: string
  jobs: Array<{ name: string; status: string; errorKind?: string }>
  attributedAt: string
}
// ciCause.read (EXT CiCauseSource): `current` by commit; PKT also names an MR by its source branch
// (the toolchain MR is not the Run's repository's MR), which the adapter must resolve to the head.
export interface CiCauseReadView {
  current?(
    sel: { project: string; of: 'mrHead'; sha: string | null; sourceBranch?: string },
    ctx: Ctx,
  ): Promise<PortRead<CiCauseRecord>>
}
