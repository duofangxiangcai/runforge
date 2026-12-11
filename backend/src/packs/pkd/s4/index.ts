// S4 `review` plugins (PKD §5.6, §6): Sources mr-state / review-view, the code-built digest fallback
// and its advisory Check, the accept admit Rules (ci-green, approval-after-push, pair-ready) and
// is-pair-member, the review-default Locator, and the Effectors publish-mr-meta / undraft / merge.
// Ported from the old station4 (approval/squash-message, approval/upgrade, material/assembly,
// approval/signer) to the PH signatures: prefetched facts in, Verdict / FailureReason out.
import type {
  AnyPlugin,
  CheckManifest,
  CheckPlugin,
  CompilerManifest,
  CompilerPlugin,
  EffectorManifest,
  EffectorPlugin,
  EffectResult,
  FactBag,
  JsonValue,
  LocatorManifest,
  LocatorPlugin,
  Origin,
  RuleManifest,
  RulePlugin,
  SourceManifest,
  SourcePlugin,
  SourceResult,
} from '../../../visit/ph/sdk'
import { actionRecord, fromConfirm, fromWrite, runContext, writeCtx } from '../../lib/effect'
import {
  artifactBody,
  contentOf,
  isObj,
  manifestOf,
  numParam,
  portFailed,
  sized,
  str,
  verdict,
} from '../../lib/plugin'
import type { ArtifactReadPort } from '../shared/ports'
import {
  ctxOf,
  type CiCauseReadPort,
  type CiCauseRecord,
  type MrReadPort,
  type MrWritePort,
} from '../s3/lib/ports'
import { findRunMr, mrOfEffect } from './lib/mr'

const REVIEW_DIGEST = 'pkd.review-digest@1'

// ---------------- Sources
export interface MrState {
  iid: number
  project: string
  title: string
  webUrl: string
  headSha: string
  sourceBranch: string
  targetBranch: string
  mergeCommitSha: string | null
  draft: boolean
  hasConflicts: boolean
  lastPushAt: string | null
  approvals: Array<{ by: string; at: string | null }>
  approvedSinceLastPush: string[]
  headPipeline: { id: number; sha: string; status: string } | null
}

// K-354: head sha, draft, approvals (with those given after the last push), last push, head pipeline.
export const MR_STATE: SourcePlugin = {
  manifest: manifestOf<SourceManifest>('pkd/source/mr-state'),
  async read(req, ports): Promise<SourceResult> {
    const port = ports['gitHost.read'] as MrReadPort
    if (typeof port.listMrs !== 'function')
      return {
        kind: 'failed',
        reason: 'port-unconfigured',
        detail: { message: 'gitHost.read offers no listMrs' },
      }
    const mr = await findRunMr(port, req)
    if (mr.kind === 'absent') return { kind: 'absent', why: mr.why }
    if (mr.kind === 'failed') return portFailed(mr)
    const ref = { project: mr.value.project, iid: mr.value.iid }
    const ctx = ctxOf(req, true)
    const [approvals, pipelines, activity] = await Promise.all([
      port.readApprovals(ref, ctx),
      port.readPipelines(ref.project, { sha: mr.value.headSha }, ctx),
      port.readMrActivity ? port.readMrActivity(ref, ctx) : Promise.resolve(null),
    ])
    if (approvals.kind === 'failed') return portFailed(approvals)
    if (pipelines.kind === 'failed') return portFailed(pipelines)
    if (activity && activity.kind === 'failed') return portFailed(activity)
    const head =
      pipelines.kind === 'content' ? [...pipelines.value].sort((a, b) => b.id - a.id)[0] : undefined
    const state: MrState = {
      iid: mr.value.iid,
      project: mr.value.project,
      title: mr.value.title,
      webUrl: mr.value.webUrl,
      headSha: mr.value.headSha,
      sourceBranch: mr.value.sourceBranch,
      targetBranch: mr.value.targetBranch,
      mergeCommitSha: mr.value.mergeCommitSha,
      draft: mr.value.draft,
      hasConflicts: mr.value.hasConflicts,
      lastPushAt: activity && activity.kind === 'content' ? activity.value.lastPushAt : null,
      approvals:
        approvals.kind === 'content'
          ? approvals.value.approvedBy.map((by) => ({ by, at: null }))
          : [],
      approvedSinceLastPush:
        approvals.kind === 'content' ? approvals.value.approvedSinceLastPush : [],
      headPipeline: head ? { id: head.id, sha: head.sha, status: head.status } : null,
    }
    return sized(state as unknown as JsonValue, this.manifest.maxBytes)
  },
}

const UPSTREAM: Array<[string, string]> = [
  ['spec', 'pkd.spec-bundle@1'],
  ['plan', 'pkd.plan-bundle@1'],
  ['implement', 'pkd.mr@1'],
  ['qa', 'pkd.accepted-tests@1'],
  ['qa', 'pkd.visual-baseline@1'],
]

/** K-359, F-205: a split hint above the threshold, never a split. */
export const splitHint = (elements: number | null, above: number): boolean =>
  elements !== null && elements > above

// K-359, F-205: the assembled review material; the hint never cuts it.
export const REVIEW_VIEW: SourcePlugin = {
  manifest: manifestOf<SourceManifest>('pkd/source/review-view'),
  async read(req, ports) {
    const art = ports['artifact.read'] as ArtifactReadPort
    const git = ports['gitHost.read'] as MrReadPort
    const upstream: JsonValue[] = []
    for (const [station, type] of UPSTREAM) {
      const r = await art.accepted({ station, type })
      if (r.kind === 'failed')
        return portFailed({
          kind: 'failed',
          reason: r.reason === 'core/store:io' ? 'core/external:transient' : r.reason,
          evidence: { message: r.error },
        })
      if (r.kind === 'content') upstream.push({ station, type, hash: r.ref.hash, size: r.ref.size })
    }
    const mr = await findRunMr(git, req)
    if (mr.kind === 'failed') return portFailed(mr)
    let elements: number | null = null
    if (mr.kind === 'content' && git.readMrActivity) {
      const a = await git.readMrActivity(
        { project: mr.value.project, iid: mr.value.iid },
        ctxOf(req),
      )
      if (a.kind === 'failed') return portFailed(a)
      if (a.kind === 'content') elements = a.value.changedFiles
    }
    const above = numParam(req.params, 'splitHintAbove') ?? 20
    return sized(
      {
        mr:
          mr.kind === 'content'
            ? {
                iid: mr.value.iid,
                title: mr.value.title,
                webUrl: mr.value.webUrl,
                headSha: mr.value.headSha,
              }
            : null,
        upstream,
        downstreamElements: elements,
        splitHint: splitHint(elements, above),
      },
      this.manifest.maxBytes,
    )
  },
}

// ---------------- digest fallback and its advisory Check (K-358, F-204)
const fv = <T>(facts: FactBag, type: string): T | null =>
  facts.types().includes(type as never) ? contentOf<T>(facts, type as never) : null

/** The digest built from facts alone when the detached Agent is slow or failed: facts and places, no judgement. */
export function fallbackDigest(facts: FactBag): {
  fallback: true
  items: Array<{ id: string; text: string }>
} {
  const items: Array<{ id: string; text: string }> = []
  const mr = fv<MrState>(facts, 'pkd.mr-state@1')
  if (mr)
    items.push({
      id: 'mr',
      text: `MR !${mr.iid} "${mr.title}" at ${mr.headSha.slice(0, 12)}${mr.draft ? ' (draft)' : ''}`,
    })
  const ci = fv<CiCauseRecord>(facts, 'pkd.ci-cause@1')
  if (ci) items.push({ id: 'ci', text: `CI pipeline ${ci.pipelineId}: cause ${ci.cause}` })
  const grading = fv<{ entries?: Array<{ payload?: unknown }> }>(facts, 'pkd.impact-grading@1')
  for (const [i, e] of (grading?.entries ?? []).entries())
    items.push({
      id: `grading-${i + 1}`,
      text: `impact grading: ${JSON.stringify(e.payload ?? null).slice(0, 300)}`,
    })
  const last = fv<{ findings?: Array<{ title?: string; kind?: string }> }>(
    facts,
    'core.last-failure@1',
  )
  for (const [i, f] of (last?.findings ?? []).filter((x) => x.kind === 'question').entries())
    items.push({ id: `question-${i + 1}`, text: `open question from qa: ${f.title ?? ''}` })
  const view = fv<{
    upstream?: Array<{ station: string; type: string; hash: string }>
    splitHint?: boolean
  }>(facts, 'pkd.review-view@1')
  for (const u of view?.upstream ?? [])
    items.push({ id: `artifact-${u.type}`, text: `${u.station}: ${u.type} ${u.hash.slice(0, 12)}` })
  if (view?.splitHint)
    items.push({
      id: 'split-hint',
      text: 'the change reaches more elements than the split threshold',
    })
  return { fallback: true, items }
}

export const REVIEW_DIGEST_FALLBACK: CompilerPlugin = {
  manifest: manifestOf<CompilerManifest>('pkd/compiler/review-digest-fallback'),
  compile({ facts }) {
    return {
      kind: 'compiled',
      artifacts: [{ type: REVIEW_DIGEST, body: fallbackDigest(facts) as unknown as JsonValue }],
      refusals: [],
    }
  },
}

// Advisory: the digest or its fallback exists (K-358).
export const DIGEST_COMPLETE: CheckPlugin = {
  manifest: manifestOf<CheckManifest>('pkd/check/digest-complete'),
  evaluate(input) {
    const d = artifactBody<{ items?: unknown[]; summary?: unknown }>(input, REVIEW_DIGEST)
    const ok =
      !!d &&
      ((Array.isArray(d.items) && d.items.length > 0) ||
        (typeof d.summary === 'string' && d.summary.length > 0))
    return verdict(
      this.manifest.id,
      'author',
      ok
        ? []
        : [
            {
              category: 'digest-missing',
              title: 'no review digest and no fallback digest reached the reviewer',
            },
          ],
    )
  },
}

// ---------------- Rules (accept admit, pair)
const sameUser = (actor: string, gitlabUser: string) =>
  actor.replace(/^[a-z]+:/i, '').toLowerCase() === gitlabUser.toLowerCase()

/** K-354, K-168, K-368, F-216: green on the head the person sees (mrHead) or on the merge commit. */
export function ciGreen(
  ci: CiCauseRecord | null,
  mr: MrState | null,
  of: 'mrHead' | 'mergeCommit',
): boolean {
  if (!ci || ci.cause !== 'green') return false
  if (of === 'mrHead') return !!mr && ci.sha === mr.headSha
  return !mr?.mergeCommitSha || ci.sha === mr.mergeCommitSha
}

export const CI_GREEN: RulePlugin = {
  manifest: manifestOf<RuleManifest>('pkd/rule/ci-green'),
  test(facts, params) {
    const of = str(params, 'of') === 'mergeCommit' ? 'mergeCommit' : 'mrHead'
    return ciGreen(
      contentOf<CiCauseRecord>(facts, 'pkd.ci-cause@1'),
      contentOf<MrState>(facts, 'pkd.mr-state@1'),
      of,
    )
  },
}

/** K-354, F-201: the accepting person approved the MR in GitLab after its last push. */
export function approvedAfterPush(mr: MrState | null, actor: string | null): boolean {
  if (!mr || mr.approvedSinceLastPush.length === 0) return false
  return actor === null || mr.approvedSinceLastPush.some((u) => sameUser(actor, u))
}

export const APPROVAL_AFTER_PUSH: RulePlugin = {
  manifest: manifestOf<RuleManifest>('pkd/rule/approval-after-push'),
  test(facts) {
    const action = contentOf<{ actor?: string }>(facts, 'core.action@1')
    return approvedAfterPush(
      contentOf<MrState>(facts, 'pkd.mr-state@1'),
      typeof action?.actor === 'string' ? action.actor : null,
    )
  },
}

type PlanFact = {
  isLead?: boolean
  isMember?: boolean
  members?: Array<{ role?: string; station?: string; merged?: boolean; state?: string }>
}
const pairOf = (p: PlanFact | null) =>
  (p?.members ?? []).filter((x) => x.role === 'provider' || x.role === 'consumer')

// K-356, K-357: a pair member stays Draft (no undraft on enter).
export const IS_PAIR_MEMBER: RulePlugin = {
  manifest: manifestOf<RuleManifest>('pkd/rule/is-pair-member'),
  test(facts) {
    const p = contentOf<PlanFact>(facts, 'core.plan@1')
    return !!p && p.isMember === true && p.isLead !== true && pairOf(p).length >= 2
  },
}

/** K-357: a pair is published together: every provider/consumer member merged or at review. Not a pair → ready. */
export function pairReady(p: PlanFact | null, station: string): boolean {
  const pair = pairOf(p)
  if (pair.length < 2) return true
  return pair.every((x) => x.merged === true || (x.station === station && x.state !== 'held'))
}

export const PAIR_READY: RulePlugin = {
  manifest: manifestOf<RuleManifest>('pkd/rule/pair-ready'),
  test(facts, params) {
    return pairReady(contentOf<PlanFact>(facts, 'core.plan@1'), str(params, 'station') ?? 'review')
  },
}

// ---------------- Locator (K-362, F-206): default target of the human sendback; the person decides.
export const REVIEW_DEFAULT: LocatorPlugin = {
  manifest: manifestOf<LocatorManifest & { origins: string[] }>('pkd/locator/review-default'),
  locate({ reds }) {
    const known = new Set(['implementation', 'plan', 'spec'])
    return {
      kind: 'located',
      origins: reds.map(({ finding }) => ({
        findingRef: finding.ref,
        origin: {
          kind: 'upstream',
          fault: known.has(finding.fault) ? finding.fault : 'implementation',
        } as Origin,
      })),
    }
  },
}

// ---------------- Effectors
const noMr = (): EffectResult => ({
  kind: 'failed',
  reason: 'scope-refused',
  detail: { message: 'the Effect names no MR (pkd.mr@1 artifact or params.mr)' },
})

// K-356, F-199: on entering S4 the review meta (ticket, reviewed head, grading) as one idempotent MR
// note; GitHostPort offers no title/description update, the note carries the marker of the Effect.
export function metaNote(
  req: Parameters<EffectorPlugin['apply']>[0],
  headSha: string | null,
): string {
  const run = runContext(req)
  const grading =
    isObj(req.params) && req.params.grading !== undefined
      ? JSON.stringify(req.params.grading)
      : null
  return [
    `**Workbench review**${run ? ` for ${run.ticket}` : ''}`,
    run?.title ? `Title: ${run.title}` : null,
    headSha ? `Reviewed head: ${headSha}` : null,
    grading ? `Impact grading: ${grading}` : null,
    'Merging happens through the workbench review gate (approve = merge).',
  ]
    .filter((l): l is string => l !== null)
    .join('\n')
}

export const PUBLISH_MR_META: EffectorPlugin = {
  manifest: manifestOf<EffectorManifest>('pkd/effector/publish-mr-meta'),
  async apply(req, ports) {
    const mr = mrOfEffect(req)
    if (!mr) return noMr()
    const o = await (ports['gitHost.write'] as MrWritePort).comment(
      mr,
      metaNote(req, mr.headSha),
      writeCtx(req, [mr.project]),
    )
    return fromWrite(o, (v) => `${mr.project}!${mr.iid}:note:${v?.noteId ?? req.idempotencyKey}`)
  },
  async confirm(req, ports) {
    const mr = mrOfEffect(req)
    if (!mr) return { kind: 'unreadable', detail: { message: 'no MR' } }
    return fromConfirm(
      await (ports['gitHost.write'] as MrWritePort).confirm(
        { kind: 'comment', ref: mr },
        writeCtx(req, [mr.project]),
      ),
      `${mr.project}!${mr.iid}:note`,
    )
  },
}

// K-356: out of Draft on entering S4 (not for pair members: the declaration's rule).
export const UNDRAFT: EffectorPlugin = {
  manifest: manifestOf<EffectorManifest>('pkd/effector/undraft'),
  async apply(req, ports) {
    const mr = mrOfEffect(req)
    if (!mr) return noMr()
    return fromWrite(
      await (ports['gitHost.write'] as MrWritePort).undraft(mr, writeCtx(req, [mr.project])),
      () => `${mr.project}!${mr.iid}:ready`,
    )
  },
  async confirm(req, ports) {
    const mr = mrOfEffect(req)
    if (!mr) return { kind: 'unreadable', detail: { message: 'no MR' } }
    return fromConfirm(
      await (ports['gitHost.write'] as MrWritePort).confirm(
        { kind: 'undraft', ref: mr },
        writeCtx(req, [mr.project]),
      ),
      `${mr.project}!${mr.iid}:ready`,
    )
  },
}

// Old approval/squash-message.ts: one line per value, a trailer-shaped subject quoted, so neither the
// MR title nor the reviewer's name can forge a trailer.
export const oneLine = (v: string): string =>
  // eslint-disable-next-line no-control-regex -- stripping C0 control characters is the point: they could forge a trailer line
  v.replace(/[\s\u0000-\u0008\u000e-\u001f\u007f]+/g, ' ').trim()
export function upgradedMergeMessage(subject: string, reviewer: string): string {
  const s = oneLine(subject) || 'Merge reviewed change'
  return [
    /^(ai-contribution|reviewed-by)\s*:/i.test(s) ? `"${s}"` : s,
    '',
    'AI-Contribution: ai-reviewed',
    `Reviewed-By: ${oneLine(reviewer)}`,
  ].join('\n')
}

/** The head sha the accept bound (fix-3: `params.actionRecord.boundFacts.mr.headSha`). */
export function boundHead(req: Parameters<EffectorPlugin['apply']>[0]): string | null {
  const rec = actionRecord(req)
  const bound =
    rec && isObj(rec.boundFacts) && isObj(rec.boundFacts.mr) ? rec.boundFacts.mr.headSha : undefined
  return typeof bound === 'string' && bound.length > 0 ? bound : null
}

const ownFail = (
  reason: 'head-moved' | 'head-pipeline-not-green',
  message: string,
): EffectResult => ({ kind: 'failed', reason, detail: { message } })

// K-353, K-168, K-355, G-16: the approve IS the merge. Bot identity, the bound head as `expect`, the
// head pipeline re-read first; a moved head and a non-green pipeline are config refusals; a conflict
// is refused with reason merge-conflict (→ sendback to S2), any other refusal verbatim.
export const MERGE: EffectorPlugin = {
  manifest: manifestOf<EffectorManifest>('pkd/effector/merge'),
  async apply(req, ports) {
    const mr = mrOfEffect(req)
    if (!mr) return noMr()
    const head = boundHead(req)
    if (!head)
      return {
        kind: 'failed',
        reason: 'scope-refused',
        detail: { message: 'the accept bound no MR head (actionRecord.boundFacts.mr.headSha)' },
      }
    const ctx = ctxOf({ meta: req.meta, deadline: req.deadline, signal: req.signal }, true)
    const live = await (ports['gitHost.read'] as MrReadPort).readMr(mr, ctx)
    if (live.kind === 'failed')
      return {
        kind: 'failed',
        reason: 'transient',
        detail: { message: live.evidence?.message ?? live.reason, raw: live.reason },
      }
    if (live.kind === 'content' && live.value.state === 'merged')
      return {
        kind: 'done',
        externalRef: `${mr.project}!${mr.iid}:merged:${live.value.mergeCommitSha ?? head}`,
      }
    if (live.kind === 'content' && live.value.headSha !== head)
      return ownFail(
        'head-moved',
        `the MR head moved from ${head} to ${live.value.headSha} since the accept; reload and approve again`,
      )
    const ci = ports['ciCause.read'] as CiCauseReadPort
    if (!ci.current)
      return {
        kind: 'failed',
        reason: 'scope-refused',
        detail: { message: 'ciCause.read offers no current()' },
      }
    const cause = await ci.current({ project: mr.project, of: 'mrHead', sha: head }, ctx)
    if (cause.kind === 'failed')
      return {
        kind: 'failed',
        reason: 'transient',
        detail: { message: cause.evidence?.message ?? cause.reason, raw: cause.reason },
      }
    if (cause.kind !== 'content' || cause.value.sha !== head || cause.value.cause !== 'green') {
      return ownFail(
        'head-pipeline-not-green',
        `the head pipeline of ${head} is ${cause.kind === 'content' ? cause.value.cause : 'not attributed'}`,
      )
    }
    const rec = actionRecord(req)
    const reviewer = typeof rec?.actor === 'string' ? rec.actor : 'workbench reviewer'
    const title = live.kind === 'content' ? live.value.title : (runContext(req)?.title ?? '')
    const o = await (ports['gitHost.write'] as MrWritePort).merge(mr, {
      ...writeCtx(req, [mr.project]),
      expect: head,
      message: upgradedMergeMessage(title, reviewer),
    })
    if (o.kind === 'version-mismatch')
      return ownFail(
        'head-moved',
        `GitLab refused the merge: the head is now ${o.current ?? 'different'}`,
      )
    if (o.kind === 'refused' && o.needsRebase)
      return {
        kind: 'refused',
        message: o.verbatim ?? 'merge conflict',
        needsRebase: true,
        reason: 'merge-conflict',
      }
    return fromWrite(o, (v) => `${mr.project}!${mr.iid}:merged:${v?.mergeSha ?? head}`)
  },
  async confirm(req, ports) {
    const mr = mrOfEffect(req)
    if (!mr) return { kind: 'unreadable', detail: { message: 'no MR' } }
    return fromConfirm(
      await (ports['gitHost.write'] as MrWritePort).confirm(
        { kind: 'merge', ref: mr },
        writeCtx(req, [mr.project]),
      ),
      `${mr.project}!${mr.iid}:merged`,
    )
  },
}

export const S4_PLUGINS: AnyPlugin[] = [
  MR_STATE,
  REVIEW_VIEW,
  REVIEW_DIGEST_FALLBACK,
  DIGEST_COMPLETE,
  CI_GREEN,
  APPROVAL_AFTER_PUSH,
  PAIR_READY,
  IS_PAIR_MEMBER,
  REVIEW_DEFAULT,
  PUBLISH_MR_META,
  UNDRAFT,
  MERGE,
]
