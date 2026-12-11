// S2 `implement` plugins (PKD §5.4, §6): Sources, Checks, Compiler mr-head, Composer implementation,
// Rule upstream-done, Effector publish-mr.
import type {
  AnyPlugin,
  CompilerManifest,
  CompilerPlugin,
  ComposerManifest,
  ComposerPlugin,
  EffectorManifest,
  EffectorPlugin,
  Finding,
  Red,
  RuleManifest,
  RulePlugin,
} from '../../../visit/ph/sdk'
import { fromConfirm, fromWrite, noRunContext, runContext, writeCtx } from '../../lib/effect'
import { isObj, manifestOf } from '../../lib/plugin'
import type { GitHostWritePort } from '../shared/ports'
import { S2_CHECKS } from './checks'
import { S2_SOURCES } from './sources'

export const MR = 'pkd.mr@1'

// K-354: the reviewed head (integration head, else the Unit branch head) S4 binds to.
export const MR_HEAD_COMPILER: CompilerPlugin = {
  manifest: manifestOf<CompilerManifest>('pkd/compiler/mr-head'),
  compile({ deliverable }) {
    const r = deliverable.resultJson
    const integ = isObj(r) && isObj(r.integration) ? r.integration : null
    const unit = isObj(r) && isObj(r.unitBranch) ? r.unitBranch : null
    const head = (integ?.head ?? unit?.head) as unknown
    const ref = (integ?.ref ?? unit?.ref) as unknown
    if (typeof head !== 'string' || head === '') {
      return {
        kind: 'failed',
        reason: 'unparsable',
        detail: { message: 'result.json names no integration or unit branch head' },
      }
    }
    const mr = isObj(r) && isObj(r.mr) ? r.mr : null
    return {
      kind: 'compiled',
      artifacts: [
        {
          type: MR,
          body: {
            headSha: head,
            ref: typeof ref === 'string' ? ref : null,
            iid: typeof mr?.iid === 'number' ? mr.iid : null,
          },
        },
      ],
      refusals: [],
    }
  },
}

// F-176: S2's Conclusion over the Units and the join; question Findings are passed on.
export const IMPLEMENTATION_COMPOSER: ComposerPlugin = {
  manifest: manifestOf<ComposerManifest>('pkd/composer/implementation'),
  compose({ verdicts, attempts }) {
    const reds: Red[] = []
    const advisory: Finding[] = []
    const questions: Finding[] = []
    for (const v of verdicts) {
      for (const f of v.findings) {
        if (f.kind === 'question') questions.push(f)
        else if (v.force === 'advisory' || f.severity === 'minor') advisory.push(f)
        else if (v.outcome === 'red')
          reds.push({ gateId: v.gateId, finding: f, unit: f.locus?.unit ?? null })
      }
    }
    const failedUnits = attempts.filter((a) => a.state === 'failed').map((a) => a.unit)
    const passed = reds.length === 0 && failedUnits.length === 0
    return {
      kind: 'concluded',
      conclusion: {
        passed,
        reds,
        advisory,
        questions,
        demotions: [],
        flippedAttempts: [],
        // A Unit that failed with no gating red has nothing to route: escalate, never pass.
        ...(reds.length === 0 && failedUnits.length > 0
          ? {
              escalate: {
                why: `unit attempt(s) failed without a gating red: ${[...new Set(failedUnits)].join(', ')}`,
                findingRefs: [],
              },
            }
          : {}),
      },
    }
  },
}

// 06 #16: Hold(interrupt) is released once the watched upstream has an accepted version.
export const UPSTREAM_DONE: RulePlugin = {
  manifest: manifestOf<RuleManifest>('pkd/rule/upstream-done'),
  test: (facts) => facts.get('pkd.upstream-version@1').state === 'content',
}

// K-332, F-175: one MR per Run and target branch (the port is idempotent per source branch).
export const PUBLISH_MR: EffectorPlugin = {
  manifest: manifestOf<EffectorManifest>('pkd/effector/publish-mr'),
  async apply(req, ports) {
    const run = runContext(req)
    if (!run || !run.targetBranch) return noRunContext()
    const body = (req.artifact?.body ?? {}) as { ref?: string | null; headSha?: string }
    const sourceBranch = run.sourceBranch ?? body.ref ?? null
    if (!sourceBranch)
      return {
        kind: 'failed',
        reason: 'scope-refused',
        detail: { message: 'no source branch for the MR' },
      }
    const port = ports['gitHost.write'] as GitHostWritePort
    const o = await port.publishMr(
      {
        project: run.repo,
        sourceBranch,
        targetBranch: run.targetBranch,
        title: run.title ?? `${run.ticket}`,
        description: `Ticket: ${run.ticket}\nHead: ${body.headSha ?? ''}`,
        draft: true,
        runId: req.subject.runId ?? '',
        ...(req.subject.planId ? { planId: req.subject.planId } : {}),
      },
      writeCtx(req, [run.repo], [sourceBranch]),
    )
    return fromWrite(o, (v) => (v ? `${v.project}!${v.iid}` : `${run.repo}:${sourceBranch}`))
  },
  async confirm(req, ports) {
    const run = runContext(req)
    const body = (req.artifact?.body ?? {}) as { ref?: string | null }
    const sourceBranch = run?.sourceBranch ?? body.ref ?? null
    if (!run || !sourceBranch)
      return { kind: 'unreadable', detail: { message: 'params.run or source branch missing' } }
    const r = await (ports['gitHost.write'] as GitHostWritePort).confirm(
      { kind: 'publishMr', project: run.repo, sourceBranch },
      writeCtx(req, [run.repo], [sourceBranch]),
    )
    return fromConfirm(r, `${run.repo}:${sourceBranch}`)
  },
}

export const S2_PLUGINS: AnyPlugin[] = [
  ...S2_SOURCES,
  ...S2_CHECKS,
  MR_HEAD_COMPILER,
  IMPLEMENTATION_COMPOSER,
  UPSTREAM_DONE,
  PUBLISH_MR,
]
