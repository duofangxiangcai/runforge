// S3 `qa` Effectors (PKD §6.7): commit the accepted tests mid-phase (K-344, F-189) and keep the
// quarantine Ledger, its only writer (K-214, F-191, s3 step 10).
import type {
  EffectorManifest,
  EffectorPlugin,
  EffectRequest,
  EffectResult,
  JsonValue,
} from '../../../visit/ph/sdk'
import { fromConfirm, fromWrite, runContext, writeCtx } from '../../lib/effect'
import { isObj, manifestOf, numParam } from '../../lib/plugin'
import type { LedgerEntryView, LedgerReadPort, LedgerWritePort } from '../shared/ports'
import type { AcceptedTestsBody } from './compilers'
import type { GitPushPort } from './lib/ports'

const m = (id: string) => manifestOf<EffectorManifest>(id)

const refused = (message: string): EffectResult => ({
  kind: 'failed',
  reason: 'scope-refused',
  detail: { message },
})

/**
 * Where the accepted tests go: the runner committed them on an `agent/**` Unit branch on top of the
 * change head (the Artifact's `unitBranch`); they land on the MR source branch, expecting the change
 * head, through the normalised push (server-side trailers, force-with-lease).
 */
export function commitPlan(
  req: EffectRequest,
):
  | { project: string; fromRef: string; toRef: string; expect: string; head: string; count: number }
  | string {
  const body = req.artifact?.body as unknown as AcceptedTestsBody | undefined
  if (!body || !Array.isArray(body.tests)) return 'no pkd.accepted-tests@1 artifact'
  const run = runContext(req)
  const project = body.change?.project ?? run?.repo
  const toRef = body.change?.sourceBranch ?? run?.sourceBranch
  if (!project || !toRef || !body.change?.headSha)
    return 'the accepted tests name no change (project, source branch, head)'
  if (!body.unitBranch) return 'the accepted tests carry no Unit branch to push from'
  // ponytail: the normalised push carries the whole Unit branch, so a branch holding a non-test file is
  // not pushed at all; per-file cherry-picking needs a git port that commits selected paths.
  if (body.writeRefusals?.length)
    return `the Unit branch holds files outside the test write path: ${body.writeRefusals.join(', ')}`
  return {
    project,
    fromRef: body.unitBranch.ref,
    toRef,
    expect: body.change.headSha,
    head: body.unitBranch.head,
    count: body.tests.length,
  }
}

export const COMMIT_TESTS: EffectorPlugin = {
  manifest: m('pkd/effector/commit-tests'),
  async apply(req, ports) {
    const body = req.artifact?.body as unknown as AcceptedTestsBody | undefined
    if (body && Array.isArray(body.tests) && body.tests.length === 0)
      return { kind: 'done', externalRef: 'commit-tests:none-accepted' }
    const plan = commitPlan(req)
    if (typeof plan === 'string') return refused(plan)
    const w = { ...writeCtx(req, [plan.project], [plan.toRef]), expect: plan.expect }
    const o = await (ports['gitHost.git'] as GitPushPort).pushNormalised(
      {
        project: plan.project,
        fromRef: plan.fromRef,
        toRef: plan.toRef,
        trailers: { 'Workbench-Accepted-Tests': String(plan.count) },
      },
      w,
    )
    return fromWrite(o, (v) => `${plan.project}@${plan.toRef}:${v?.headSha ?? plan.head}`)
  },
  async confirm(req, ports) {
    const plan = commitPlan(req)
    if (typeof plan === 'string') return { kind: 'unreadable', detail: { message: plan } }
    const r = await (ports['gitHost.git'] as GitPushPort).confirm(
      { kind: 'pushNormalised', project: plan.project, toRef: plan.toRef, expectedSha: plan.head },
      writeCtx(req, [plan.project], [plan.toRef]),
    )
    return fromConfirm(r, `${plan.project}@${plan.toRef}`)
  },
}

// ---------------- quarantine-update
export interface QuarantineParams {
  falsePositiveRate: number
  flakeRate: number
  minSamples: number
}
export interface SourceSamples {
  samples: number
  bad: number
}
export interface QuarantineChange {
  source: string
  quarantined: boolean
  reason: string
  expect: string | null
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
const p = (e: LedgerEntryView): Record<string, unknown> =>
  isObj(e.payload as JsonValue) ? (e.payload as Record<string, unknown>) : {}

/** Per source: false-positive entries carry `{source, samples, falsePositives}`, flake entries `{source, runs, flips}`. */
export function samplesBySource(
  entries: readonly LedgerEntryView[],
  total: string,
  bad: string,
  repo: string | null,
): Map<string, SourceSamples> {
  const out = new Map<string, SourceSamples>()
  for (const e of entries) {
    const pl = p(e)
    if (e.state === 'cleared' || typeof pl.source !== 'string') continue
    if (repo && typeof pl.repo === 'string' && pl.repo !== repo) continue
    const s = out.get(pl.source) ?? { samples: 0, bad: 0 }
    s.samples += n(pl[total])
    s.bad += n(pl[bad])
    out.set(pl.source, s)
  }
  return out
}

/**
 * A source is quarantined once its false-positive or flake rate reaches the threshold on at least
 * `minSamples` records, released once both fall below; a person's clear or promote stands (HAC edits
 * the Ledger, this writer never overrides an entry in state cleared or promoted).
 */
export function quarantineChanges(
  fp: Map<string, SourceSamples>,
  flake: Map<string, SourceSamples>,
  current: readonly LedgerEntryView[],
  params: QuarantineParams,
): QuarantineChange[] {
  const out: QuarantineChange[] = []
  const bySource = new Map(
    current.map((e) => [typeof p(e).source === 'string' ? (p(e).source as string) : e.key, e]),
  )
  for (const source of new Set([...fp.keys(), ...flake.keys()])) {
    const cur = bySource.get(source)
    if (cur && cur.state !== 'open') continue
    const rate = (s: SourceSamples | undefined) =>
      s && s.samples >= params.minSamples ? s.bad / s.samples : null
    const fpRate = rate(fp.get(source))
    const flRate = rate(flake.get(source))
    if (fpRate === null && flRate === null) continue
    const over = (fpRate ?? 0) >= params.falsePositiveRate || (flRate ?? 0) >= params.flakeRate
    const was = cur ? p(cur).quarantined === true : false
    if (over === was) continue
    out.push({
      source,
      quarantined: over,
      reason: `false-positive rate ${fpRate === null ? 'n/a' : fpRate.toFixed(2)}, flake rate ${flRate === null ? 'n/a' : flRate.toFixed(2)} (thresholds ${params.falsePositiveRate} / ${params.flakeRate}, ≥ ${params.minSamples} samples)`,
      expect: cur ? String(cur.version) : null,
    })
  }
  return out
}

export const QUARANTINE_UPDATE: EffectorPlugin = {
  manifest: m('pkd/effector/quarantine-update'),
  async apply(req, ports) {
    const params: QuarantineParams = {
      falsePositiveRate: numParam(req.params, 'falsePositiveRate') ?? 0.3,
      flakeRate: numParam(req.params, 'flakeRate') ?? 0.2,
      minSamples: numParam(req.params, 'minSamples') ?? 10,
    }
    const read = ports['ledger.read'] as LedgerReadPort
    const repo = runContext(req)?.repo ?? null
    const [fp, flake, quarantine] = await Promise.all([
      read.read('false-positive'),
      read.read('flake'),
      read.read('quarantine'),
    ])
    for (const r of [fp, flake, quarantine]) {
      if (r.kind === 'failed')
        return { kind: 'failed', reason: 'transient', detail: { message: r.error, raw: r.reason } }
    }
    const entries = (r: typeof fp) => (r.kind === 'content' ? r.entries : [])
    const changes = quarantineChanges(
      samplesBySource(entries(fp), 'samples', 'falsePositives', repo),
      samplesBySource(entries(flake), 'runs', 'flips', repo),
      entries(quarantine).filter(
        (e) => !repo || typeof p(e).repo !== 'string' || p(e).repo === repo,
      ),
      params,
    )
    const write = ports['ledger.write'] as LedgerWritePort
    for (const c of changes) {
      const r = await write.write({
        ledger: 'quarantine',
        keyParts: { source: c.source },
        payload: {
          source: c.source,
          quarantined: c.quarantined,
          reason: c.reason,
          ...(repo ? { repo } : {}),
          decidedAt: req.meta.now,
        },
        schemaVersion: 1,
        expect: c.expect,
      })
      if (r.outcome === 'version-mismatch')
        return { kind: 'expectMismatch', observed: String(r.current?.version ?? 'absent') }
    }
    return {
      kind: 'done',
      externalRef: `quarantine:${changes.map((c) => `${c.source}=${c.quarantined}`).join(',') || 'unchanged'}`,
    }
  },
}

export const S3_EFFECTORS: EffectorPlugin[] = [COMMIT_TESTS, QUARANTINE_UPDATE]
