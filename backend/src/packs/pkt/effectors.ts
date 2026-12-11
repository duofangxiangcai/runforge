// PKT Effectors (PKT §4): open and merge the toolchain MR, write and merge the runtime binding. Each gets
// the EffectRequest (artifact, params, expect) and the write ports its manifest names; no storage handle.
// Copied from the old workflow/toolchain sweep-merge.ts / sweep-config.ts, reshaped as Effectors: the
// sweep's "fire a signal" became an EffectResult, and the merge reads the CiCause instead of the pipeline.
import type {
  ConfirmResult,
  EffectRequest,
  EffectResult,
  EffectorManifest,
  EffectorPlugin,
} from '../../visit/ph/sdk'
import { fromConfirm, fromWrite, runContext, writeCtx } from '../lib/effect'
import { manifestOf, str } from '../lib/plugin'
import { TOOLCHAIN_IMAGE_REF, bindingChangeOf, imageRefOf } from './lib/binding-format'
import { TOOLCHAIN_IMAGE_REPO, bindingBranchOf, toolchainBranchOf } from '../lib/toolchain-refs'
import type {
  CiCauseReadView,
  ConfigRepoWriteView,
  GitCommitView,
  GitHostWriteView,
  MrRef,
} from './lib/ports'
import { failClosedCommands, type ToolchainProfile } from './lib/profile'
import { IMAGE_TYPE, PROFILE_TYPE, type ImageDeclaration } from './checks'

const refused = (message: string): EffectResult => ({
  kind: 'failed',
  reason: 'scope-refused',
  detail: { message },
})
const runIdOf = (req: EffectRequest): string | null => req.subject.runId ?? req.meta.runId
const ctxOf = (req: EffectRequest) => ({
  correlation: { runId: req.subject.runId ?? undefined, entryKey: req.entryKey },
  deadline: req.deadline,
  signal: req.signal,
  fresh: true,
})

function bodyOf<T>(req: EffectRequest, type: string): T | null {
  return req.artifact && req.artifact.type === type ? (req.artifact.body as unknown as T) : null
}

// K-386, F-239: the toolchain MR, one per Run (the branch is the Run's; commit and publish are idempotent).
export const OPEN_MR: EffectorPlugin = {
  manifest: manifestOf<EffectorManifest>('pkt/effector/open-mr'),
  async apply(req, ports) {
    const runId = runIdOf(req)
    const img = bodyOf<ImageDeclaration>(req, IMAGE_TYPE)
    if (!runId || !img) return refused('open-mr needs the Run and the image declaration Artifact')
    const git = ports['gitHost.git'] as GitCommitView
    if (!git.commitFiles) return refused('gitHost.git offers no commitFiles (EXT GitHostPort)')
    const branch = toolchainBranchOf(runId)
    const w = writeCtx(req, [TOOLCHAIN_IMAGE_REPO], [branch])
    const title = `feat(toolchain): image ${img.name}`
    const commit = await git.commitFiles(
      {
        project: TOOLCHAIN_IMAGE_REPO,
        branch,
        startBranch: TOOLCHAIN_IMAGE_REF,
        message: `${title}\n\nToolchain run ${runId}.\n\nAI-Contribution: ai-auto`,
        files: img.files,
      },
      w,
    )
    if (commit.kind !== 'applied')
      return fromWrite(commit, () => `${TOOLCHAIN_IMAGE_REPO}:${branch}`)
    const o = await (ports['gitHost.write'] as GitHostWriteView).publishMr(
      {
        project: TOOLCHAIN_IMAGE_REPO,
        sourceBranch: branch,
        targetBranch: TOOLCHAIN_IMAGE_REF,
        title,
        description: `Proposed by toolchain run ${runId}.\n\n- Image: \`${img.name}\`\n- Files: ${Object.keys(
          img.files,
        )
          .map((p) => `\`${p}\``)
          .join(', ')}`,
        draft: false,
        runId,
      },
      w,
    )
    return fromWrite(o, (v) => (v ? `${v.project}!${v.iid}` : `${TOOLCHAIN_IMAGE_REPO}:${branch}`))
  },
  async confirm(req, ports): Promise<ConfirmResult> {
    const runId = runIdOf(req)
    if (!runId) return { kind: 'unreadable', detail: { message: 'no Run on the request' } }
    const branch = toolchainBranchOf(runId)
    const r = await (ports['gitHost.write'] as GitHostWriteView).confirm(
      { kind: 'publishMr', project: TOOLCHAIN_IMAGE_REPO, sourceBranch: branch },
      writeCtx(req, [TOOLCHAIN_IMAGE_REPO], [branch]),
    )
    return fromConfirm(r, `${TOOLCHAIN_IMAGE_REPO}:${branch}`)
  },
}

type Target = {
  project: string
  branch: string
  merge: (ref: MrRef, expect: string) => ReturnType<GitHostWriteView['merge']>
}

function mergeTarget(
  req: EffectRequest,
  ports: Parameters<EffectorPlugin['apply']>[1],
): Target | string {
  const runId = runIdOf(req)
  if (!runId) return 'no Run on the request'
  if (str(req.params, 'of') === 'bindingMr') {
    const cfg = ports['configRepo.write'] as ConfigRepoWriteView
    const project = cfg.projectPath?.()
    if (!project || !cfg.merge)
      return 'configRepo.write offers no projectPath/merge (EXT ConfigRepoPort)'
    const branch = bindingBranchOf(runId)
    const w = writeCtx(req, [project], [branch])
    return { project, branch, merge: (ref, expect) => cfg.merge!(ref, { ...w, expect }) }
  }
  const branch = toolchainBranchOf(runId)
  const w = writeCtx(req, [TOOLCHAIN_IMAGE_REPO], [branch])
  return {
    project: TOOLCHAIN_IMAGE_REPO,
    branch,
    merge: (ref, expect) =>
      (ports['gitHost.write'] as GitHostWriteView).merge(ref, { ...w, expect }),
  }
}

// K-386, fix-3: re-read the head's CiCause right before merging and never merge a non-green MR; the
// merge is bound to the sha CIO judged (a moved head is expectMismatch, re-read next round).
// `pipeline-not-green` is permanent: onFail escalate applies at once (ENG §5.2, G-16).
export const MERGE_MR: EffectorPlugin = {
  manifest: manifestOf<EffectorManifest>('pkt/effector/merge-mr'),
  async apply(req, ports) {
    const t = mergeTarget(req, ports)
    if (typeof t === 'string') return refused(t)
    const ci = ports['ciCause.read'] as CiCauseReadView
    if (!ci.current) return refused('ciCause.read offers no current (CIO)')
    const r = await ci.current(
      { project: t.project, of: 'mrHead', sha: null, sourceBranch: t.branch },
      ctxOf(req),
    )
    if (r.kind === 'failed')
      return {
        kind: 'failed',
        reason: 'transient',
        detail: { message: `CiCause read: ${r.reason}`, raw: r.reason },
      }
    if (r.kind === 'absent' || r.value.cause !== 'green' || r.value.mrIid === undefined) {
      const why =
        r.kind === 'absent'
          ? `no CiCause (${r.why})`
          : r.value.mrIid === undefined
            ? 'CiCause names no MR'
            : `CiCause ${r.value.cause} at ${r.value.sha}`
      return {
        kind: 'failed',
        reason: 'pipeline-not-green',
        detail: { message: `${t.project}:${t.branch} is not merged: ${why}` },
      }
    }
    const o = await t.merge({ project: t.project, iid: r.value.mrIid }, r.value.sha)
    return fromWrite(o, (v) => `${t.project}!${r.value.mrIid}@${v?.mergeSha ?? r.value.sha}`)
  },
  async confirm(req, ports): Promise<ConfirmResult> {
    const t = mergeTarget(req, ports)
    if (typeof t === 'string') return { kind: 'unreadable', detail: { message: t } }
    const ci = ports['ciCause.read'] as CiCauseReadView
    if (!ci.current)
      return { kind: 'unreadable', detail: { message: 'ciCause.read offers no current' } }
    const r = await ci.current(
      { project: t.project, of: 'mrHead', sha: null, sourceBranch: t.branch },
      ctxOf(req),
    )
    if (r.kind !== 'content' || r.value.mrIid === undefined)
      return { kind: 'unreadable', detail: { message: `the MR on ${t.branch} cannot be resolved` } }
    const ref = { project: t.project, iid: r.value.mrIid }
    const w = writeCtx(req, [t.project], [t.branch])
    const c =
      str(req.params, 'of') === 'bindingMr'
        ? await (ports['configRepo.write'] as ConfigRepoWriteView).confirm?.(
            { kind: 'merge', ref },
            w,
          )
        : await (ports['gitHost.write'] as GitHostWriteView).confirm({ kind: 'merge', ref }, w)
    if (!c) return { kind: 'unreadable', detail: { message: 'configRepo.write offers no confirm' } }
    return fromConfirm(c, `${t.project}!${ref.iid}`)
  },
}

// K-387, F-241, E3, TI-3, TI-4: the binding as one configuration-repository MR (the profile file and
// the binding's runtime section), written against the revision ENG read (`expectVersion`; EXT answers
// a moved head with version-mismatch → expectMismatch, re-read next round, never a failure). A profile
// with a fail-closed command is never written.
export const WRITE_BINDING: EffectorPlugin = {
  manifest: manifestOf<EffectorManifest>('pkt/effector/write-binding'),
  async apply(req, ports) {
    const runId = runIdOf(req)
    const run = runContext(req)
    const profile = bodyOf<ToolchainProfile>(req, PROFILE_TYPE)
    if (!runId || !run || !profile)
      return refused(
        'write-binding needs the Run (params.run.repo) and the toolchain profile Artifact',
      )
    const closed = failClosedCommands(profile.commands)
    if (closed.length)
      return {
        kind: 'refused',
        message: `the profile has fail-closed commands (${closed.join(', ')}); it is never written`,
        needsRebase: false,
      }
    const cfg = ports['configRepo.write'] as ConfigRepoWriteView
    if (!cfg.proposeBinding)
      return refused('configRepo.write offers no proposeBinding (EXT ConfigRepoPort)')
    const change = bindingChangeOf(run.repo, profile, imageRefOf(profile.image.name))
    const branch = bindingBranchOf(runId)
    const o = await cfg.proposeBinding(
      {
        repo: run.repo,
        binding: change.binding,
        title: change.title,
        branch,
        profiles: { [change.profileId]: change.profile },
      },
      { ...writeCtx(req, [run.repo], [branch]), expect: req.expectVersion ?? '' },
    )
    return fromWrite(o, (v) => (v ? `${v.project}!${v.iid}` : `binding:${run.repo}`))
  },
  async confirm(req, ports): Promise<ConfirmResult> {
    const run = runContext(req)
    const runId = runIdOf(req)
    const cfg = ports['configRepo.write'] as ConfigRepoWriteView
    if (!runId || !run || !cfg.confirm)
      return {
        kind: 'unreadable',
        detail: { message: 'configRepo.write offers no confirm, or no Run' },
      }
    const r = await cfg.confirm(
      { kind: 'proposeBinding' },
      writeCtx(req, [run.repo], [bindingBranchOf(runId)]),
    )
    return fromConfirm(r, `binding:${run.repo}`)
  },
}

export const PKT_EFFECTORS: EffectorPlugin[] = [OPEN_MR, MERGE_MR, WRITE_BINDING]
