// S3 `qa` Sources (PKD §6.1): the CI cause CIO attributed (read by S3, S4 and S5) and the repository
// tree at the merge base the spec-test Agent writes its tests against.
import type {
  JsonValue,
  SourceManifest,
  SourcePlugin,
  SourceRequest,
  SourceResult,
} from '../../../visit/ph/sdk'
import { isObj, manifestOf, portFailed, sized, str, unconfigured } from '../../lib/plugin'
import { bindingBranchOf, TOOLCHAIN_IMAGE_REPO, toolchainBranchOf } from '../../lib/toolchain-refs'
import {
  CI_CAUSES,
  ctxOf,
  type CiCauseReadPort,
  type CiCauseRecord,
  type CiSelection,
} from './lib/ports'

const m = (id: string) => manifestOf<SourceManifest>(id)

/** Causes that decide: green passes, code sends back. Every other cause waits (C10, C11). */
export const CONCLUSIVE = new Set(['green', 'code'])

const notConclusive = (message: string, data: JsonValue = null): SourceResult => ({
  kind: 'failed',
  reason: 'ci-not-conclusive',
  detail: { message, data },
})

/**
 * K-166, K-167, F-133, C10, C11. With `requireConclusive`, a record whose cause is not green or code,
 * or no record at all, is `failed ci-not-conclusive` (infra-resumable: Hold(awaiting) released when
 * pkd/rule/ci-conclusive holds). Without it, no attribution is `absent` (Deriver, Rule; K-159).
 */
export function ciCauseResult(
  read: { kind: 'content'; value: CiCauseRecord } | { kind: 'absent'; why: string },
  requireConclusive: boolean,
  maxBytes: number,
): SourceResult {
  if (read.kind === 'absent') {
    return requireConclusive
      ? notConclusive(`no CI attribution yet (${read.why})`)
      : { kind: 'absent', why: read.why }
  }
  const r = read.value
  if (!isObj(r as unknown as JsonValue) || !(CI_CAUSES as readonly string[]).includes(r.cause)) {
    return {
      kind: 'failed',
      reason: 'content-invalid',
      detail: { message: `CI cause record without a known cause` },
    }
  }
  if (requireConclusive && !CONCLUSIVE.has(r.cause)) {
    return notConclusive(
      `CI cause ${r.cause} for pipeline ${r.pipelineId} at ${r.sha} does not decide`,
      {
        pipelineId: r.pipelineId,
        sha: r.sha,
        cause: r.cause,
      },
    )
  }
  return sized(r as unknown as JsonValue, maxBytes)
}

/**
 * Which MR's CiCause `params.of` names. `mrHead` / `mergeCommit`: the Run's repository at the ref.
 * `toolchainMr` / `bindingMr` (PKT, K-386): the MR the toolchain flow opened in the toolchain image
 * repository or the configuration repository, found by its project and source branch (the Run's
 * branch naming of packs/lib/toolchain-refs). A string is what is missing.
 */
export function ciSelection(
  req: Pick<SourceRequest, 'params' | 'run' | 'ref'>,
): CiSelection | string {
  const of = str(req.params, 'of')
  if (of === 'toolchainMr')
    return {
      project: TOOLCHAIN_IMAGE_REPO,
      of: 'mrHead',
      sha: null,
      sourceBranch: toolchainBranchOf(req.run.id),
    }
  if (of === 'bindingMr') {
    const project = process.env.HARNESS_CONFIG_REPO?.trim()
    if (!project) return 'HARNESS_CONFIG_REPO (the configuration repository of the binding MR)'
    return { project, of: 'mrHead', sha: null, sourceBranch: bindingBranchOf(req.run.id) }
  }
  return {
    project: req.run.repo,
    of: of === 'mergeCommit' ? 'mergeCommit' : 'mrHead',
    sha: req.ref.sha,
  }
}

export const CI_CAUSE_SOURCE: SourcePlugin = {
  manifest: m('pkd/source/ci-cause'),
  async read(req, ports) {
    const requireConclusive = isObj(req.params) && req.params.requireConclusive === true
    const port = ports['ciCause.read'] as CiCauseReadPort
    if (!port.current)
      return unconfigured('ciCause.read.current (newest CiCause of the MR head / merge commit)')
    const sel = ciSelection(req)
    if (typeof sel === 'string') return unconfigured(sel)
    const r = await port.current(sel, ctxOf(req))
    if (r.kind === 'failed') return portFailed(r)
    return ciCauseResult(r, requireConclusive, this.manifest.maxBytes)
  },
}

// K-340, F-185: the tree the spec-test Agent mounts at `ref: mergeBase` (CAP clones it by sha). A
// merge base the caller could not resolve is absent, never the change head.
export function repoTreeResult(req: Pick<SourceRequest, 'run' | 'ref'>): SourceResult {
  if (!req.ref.sha) return { kind: 'absent', why: `the ${req.ref.kind} ref is not resolved` }
  return sized({ project: req.run.repo, ref: req.ref.kind, sha: req.ref.sha }, 8 * 1024 * 1024)
}

export const REPO_TREE: SourcePlugin = {
  manifest: m('pkd/source/repo-tree'),
  async read(req) {
    return repoTreeResult(req)
  },
}

export const S3_SOURCES: SourcePlugin[] = [CI_CAUSE_SOURCE, REPO_TREE]
