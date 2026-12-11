import type { Logger } from '@nestjs/common'
import type { FactBag, Finding, FindingRef, Severity } from '../../ph/sdk'
import { makeFinding } from '../../ph/sdk'
import type { JdgStore, LaneRow, PanelStateRow } from '../jdg.store'
import {
  REFUSAL_TO_GATEWAY_REASON,
  type ChainRequest,
  type ChargeRequest,
  type GateDecl,
  type JdgModelGateway,
  type LaneDecl,
  type RuleExpr,
} from '../jdg.types'
import { parseLaneVerdict, type RepairKind } from './lane-verdict'
import { lanePrompt, type LaneMaterial } from './prompt'
import { sha256Hex } from '../../../core/util/sha256'

// JDG §9.4–§9.5: one Panel round with resumable charging. Ported from the old gate/panel (fold,
// verdict-json, reviewer prompt rules) onto per-Lane persisted rows and MGW lane leases.

export interface PanelConfig {
  purpose: string
  repairs: Set<RepairKind>
  deferS: number
  starvedAlertS: number
  maxOutputTokens: number
}
export interface PanelDeps {
  store: JdgStore
  gateway: JdgModelGateway | null
  raise: (subject: string, cause: string, evidence: Record<string, unknown>) => Promise<unknown>
  evalWhen: (when: RuleExpr, facts: FactBag) => boolean | { failed: string }
  config: PanelConfig
  logger: Logger
}

export type PanelOutcome =
  | { kind: 'verdict'; passed: boolean; findings: Finding[]; charges: ChargeRequest[] }
  | { kind: 'escalate'; why: 'lane-no-verdict-at-limit' | 'panel-escalate'; findings: Finding[] }
  | { kind: 'pending'; charges: ChargeRequest[] }
  | { kind: 'deferred'; retryAfterS: number }
  | { kind: 'failure'; reason: { element: `core/${string}`; name: string }; message: string }
  | { kind: 'inputFailed'; fact: string; message: string }

const SEV_RANK: Record<Severity, number> = { minor: 0, major: 1, blocker: 2 }
const blocking = (f: Finding): boolean => f.kind !== 'question' && f.severity !== 'minor'

export const laneNoVerdictRequestId = (chainId: string, roundNo: number, lane: string): string =>
  `jdg:${chainId}:${roundNo}:${lane}:lane-no-verdict`
export const panelRoundRequestId = (chainId: string, roundNo: number): string =>
  `jdg:${chainId}:${roundNo}:panel-round`

// Lane selection (only grows across the chain, K-175): core ∪ size ∪ when-true.
export function selectLanes(
  gate: GateDecl,
  changedLines: number | undefined,
  facts: FactBag,
  evalWhen: PanelDeps['evalWhen'],
): string[] | { failed: string } {
  const out: string[] = []
  for (const l of gate.panel?.lanes ?? []) {
    const s = l.selection
    if (s === 'core') out.push(l.id)
    else if ('sizeAtLeast' in s) {
      if ((changedLines ?? 0) >= s.sizeAtLeast) out.push(l.id)
    } else {
      const w = evalWhen(s.when, facts)
      if (typeof w === 'object') return w
      if (w) out.push(l.id)
    }
  }
  return out
}

function materialFor(
  gate: GateDecl,
  lane: LaneDecl,
  facts: FactBag,
): LaneMaterial[] | { failed: string } {
  const out: LaneMaterial[] = []
  const known = new Set(facts.types())
  for (const m of gate.panel?.material ?? []) {
    if (!m.visibleTo.includes(lane.id)) continue
    const f = known.has(m.fact) ? facts.get(m.fact) : null
    if (f?.state === 'failed') return { failed: m.fact }
    const content =
      f?.state === 'content'
        ? typeof f.value === 'string'
          ? f.value
          : JSON.stringify(f.value, null, 2)
        : `(no content: ${f?.state === 'absent' ? f.why : (f?.state ?? 'not supplied')})`
    out.push({ input: m.input, content })
  }
  return out
}

// §9.5. Findings deduped by ref (highest severity kept); open questions become kind 'question'
// (K-172); a rejection holds unless a Reviewer raised the Finding again this round (K-176).
// Rejections (st.rejections) only ever close Findings of the previous round that nobody raised again;
// every Finding folded here was raised this round, so a rejection never hides it.
export function fold(
  rows: LaneRow[],
  openQuestions: ChainRequest['openQuestions'],
  gateId: string,
): {
  passed: boolean
  findings: Finding[]
  open: Array<{ lane: string; ref: FindingRef }>
  escalate: boolean
} {
  const verdictRows = rows.filter((r) => r.status === 'verdict' && r.verdict)
  const byRef = new Map<string, { f: Finding; lane: string }>()
  const fps = new Set(openQuestions.map((q) => q.fingerprint))
  for (const r of verdictRows) {
    for (const f0 of r.verdict!.findings) {
      const qfp = r.verdict!.questionOf?.[f0.ref]
      const f: Finding =
        f0.kind !== 'question' && qfp && fps.has(qfp) ? { ...f0, kind: 'question' } : f0
      const prev = byRef.get(f.ref)
      if (!prev || SEV_RANK[f.severity] > SEV_RANK[prev.f.severity])
        byRef.set(f.ref, { f, lane: r.lane })
    }
  }
  if (verdictRows.length === 0) {
    const empty = makeFinding({
      severity: 'major',
      source: gateId,
      category: 'panel-empty',
      fault: 'environment',
      reproduction: {
        kind: 'steps',
        steps: ['The review round produced no Lane verdict.', 'Rerun the gate.'],
      },
      title: 'panel-empty',
      detail: 'No Lane returned a verdict in this round (K-174).',
    })
    return { passed: false, findings: [empty], open: [], escalate: false }
  }
  const found = [...byRef.values()]
  const open = found.filter(({ f }) => f.kind !== 'question')
  const questions = found.filter(({ f }) => f.kind === 'question')
  const red = open.some(({ f }) => blocking(f))
  return {
    passed: !red,
    findings: [...open, ...questions].map(({ f }) => f),
    open: open.map(({ f, lane }) => ({ lane, ref: f.ref })),
    escalate: verdictRows.some((r) => !!r.verdict!.escalate),
  }
}

const latest = (rows: LaneRow[]): Map<string, LaneRow> => {
  const m = new Map<string, LaneRow>()
  for (const r of rows) {
    const prev = m.get(r.lane)
    if (!prev || r.try > prev.try) m.set(r.lane, r)
  }
  return m
}

export async function panelRound(
  gate: GateDecl,
  req: ChainRequest,
  facts: FactBag,
  deps: PanelDeps,
): Promise<PanelOutcome> {
  const { store, config } = deps
  const panel = gate.panel!
  const chainId = `${req.retryChainId}#${gate.id}`
  const decl = new Map(panel.lanes.map((l) => [l.id, l]))

  // 1. open a round if idle (row lock only here and at fold, JDG §5)
  const opened = await store.tx(async (c) => {
    const st = await store.lockPanel(c, chainId, {
      runId: req.run.id,
      entryKey: req.entryKey,
      gateId: gate.id,
    })
    if (st.roundState !== 'idle') return { st, roundNo: st.roundNo }
    const selected = selectLanes(gate, req.deliverable.changedLines, facts, deps.evalWhen)
    if (!Array.isArray(selected)) return { failed: selected.failed }
    const lanes = [...new Set([...st.lanesRun, ...selected])]
    const prevOpen = new Set(st.openFindings.map((o) => o.ref))
    const rejections = panel.rejections
      ? req.rejections.filter((r) => prevOpen.has(r.findingRef))
      : []
    for (const r of req.rejections) {
      if (!rejections.includes(r)) {
        await store.audit(req.attemptId, req.run.id, gate.id, 'rejectionIgnored', {
          findingRef: r.findingRef,
        })
      }
    }
    const roundNo = await store.openRound(c, st, lanes, rejections)
    return {
      st: { ...st, lanesRun: lanes, rejections, roundNo, roundState: 'reviewing' as const },
      roundNo,
    }
  })
  if ('failed' in opened)
    return {
      kind: 'inputFailed',
      fact: opened.failed as string,
      message: 'Lane when rule input failed',
    }
  const { st, roundNo } = opened

  // 2. resume after VEX charged lane-no-verdict
  let rows = await store.laneRows(chainId, roundNo)
  if (rows.some((r) => r.status === 'refused')) {
    await store.reopenRefused(chainId, roundNo)
    rows = await store.laneRows(chainId, roundNo)
  }
  for (const [lane, r] of latest(rows)) {
    if (r.status !== 'noVerdict' || r.try !== 1) continue
    const g = req.grants.find((x) => x.requestId === laneNoVerdictRequestId(chainId, roundNo, lane))
    if (!g) continue
    if (g.result === 'counted') await store.openTry2(chainId, roundNo, lane)
    else {
      await store.setLane(chainId, roundNo, lane, 1, {
        status: 'notRun',
        cause: 'lane-no-verdict-limit',
      })
      return { kind: 'escalate', why: 'lane-no-verdict-at-limit', findings: [] } // K-169, X-020
    }
  }
  rows = await store.laneRows(chainId, roundNo)
  let cur = latest(rows)
  const stuck = [...cur.values()].filter((r) => r.status === 'noVerdict')
  if (stuck.some((r) => r.try === 2)) {
    for (const r of stuck.filter((x) => x.try === 2)) {
      await store.setLane(chainId, roundNo, r.lane, 2, { status: 'notRun', cause: r.cause })
    }
    return { kind: 'escalate', why: 'lane-no-verdict-at-limit', findings: [] }
  }
  if (stuck.length > 0) {
    return {
      kind: 'pending',
      charges: stuck.map((r) => ({
        event: 'lane-no-verdict',
        key: r.lane,
        requestId: laneNoVerdictRequestId(chainId, roundNo, r.lane),
      })),
    }
  }

  // 3. run the open Lanes on a lease admitted at minimum quorum (P7)
  const open = [...cur.values()].filter((r) => r.status === 'open')
  if (open.length > 0) {
    if (!deps.gateway) {
      return {
        kind: 'failure',
        reason: { element: 'core/gateway', name: 'purpose-not-admitted' },
        message: 'no model gateway bound',
      }
    }
    const lease = await deps.gateway.reserveLanes({
      roundKey: chainId,
      runId: req.run.id ?? req.attemptId,
      purpose: config.purpose,
      min: Math.min(panel.minQuorum, open.length),
      max: open.length,
      deadlineAt: req.deadline,
    })
    if (lease.granted === 0 || !('leaseId' in lease)) {
      const since = await store.setDeferred(chainId, true)
      if (since && Date.now() - Date.parse(since) >= config.starvedAlertS * 1000) {
        await deps
          .raise('panel-admission', 'panel-starved', { chainId, gateId: gate.id, since })
          .catch(() => undefined)
      }
      return { kind: 'deferred', retryAfterS: config.deferS }
    }
    await store.setDeferred(chainId, false)
    const batch = open.slice(0, lease.granted)
    try {
      await Promise.all(
        batch.map((r) =>
          runLane(gate, decl.get(r.lane), r, roundNo, chainId, st, req, facts, deps),
        ),
      )
    } finally {
      deps.gateway.releaseLanes(lease.leaseId)
    }
    if (req.signal.aborted) return { kind: 'deferred', retryAfterS: config.deferS }
    rows = await store.laneRows(chainId, roundNo)
    cur = latest(rows)
    const refused = [...cur.values()].find((r) => r.status === 'refused')
    if (refused) {
      const n = await store.recentRefusals(600)
      if (n >= 3)
        await deps.raise('reviewer-route', 'reviewer-refusals', { count: n }).catch(() => undefined)
      return {
        kind: 'failure',
        reason: { element: 'core/gateway', name: refused.cause ?? 'content-refused' },
        message: `Lane ${refused.lane} refused by the gateway`,
      }
    }
    const nv = [...cur.values()].filter((r) => r.status === 'noVerdict')
    if (nv.some((r) => r.try === 2)) {
      for (const r of nv.filter((x) => x.try === 2)) {
        await store.setLane(chainId, roundNo, r.lane, 2, { status: 'notRun', cause: r.cause })
      }
      return { kind: 'escalate', why: 'lane-no-verdict-at-limit', findings: [] }
    }
    if (nv.length > 0) {
      return {
        kind: 'pending',
        charges: nv.map((r) => ({
          event: 'lane-no-verdict',
          key: r.lane,
          requestId: laneNoVerdictRequestId(chainId, roundNo, r.lane),
        })),
      }
    }
    if ([...cur.values()].some((r) => r.status === 'open'))
      return { kind: 'deferred', retryAfterS: config.deferS }
  }

  // 4. fold (§9.5) under the row lock
  return store.tx(async (c) => {
    await store.lockPanel(c, chainId, {
      runId: req.run.id,
      entryKey: req.entryKey,
      gateId: gate.id,
    })
    const f = fold(
      [...latest(await store.laneRows(chainId, roundNo)).values()],
      req.openQuestions,
      gate.id,
    )
    await store.closeRound(c, chainId, f.open)
    if (f.escalate)
      return { kind: 'escalate', why: 'panel-escalate', findings: f.findings } as const
    return {
      kind: 'verdict',
      passed: f.passed,
      findings: f.findings,
      charges: [
        { event: 'panel-round', key: gate.id, requestId: panelRoundRequestId(chainId, roundNo) },
      ],
    } as const
  })
}

async function runLane(
  gate: GateDecl,
  lane: LaneDecl | undefined,
  row: LaneRow,
  roundNo: number,
  chainId: string,
  st: PanelStateRow,
  req: ChainRequest,
  facts: FactBag,
  deps: PanelDeps,
): Promise<void> {
  const { store, config } = deps
  const panel = gate.panel!
  if (!lane) {
    // A Lane run earlier in the chain that the pinned version no longer declares cannot be called.
    await store.setLane(chainId, roundNo, row.lane, row.try, {
      status: 'notRun',
      cause: 'lane-undeclared',
    })
    return
  }
  const material = materialFor(gate, lane, facts)
  if (!Array.isArray(material)) {
    await store.setLane(chainId, roundNo, lane.id, row.try, {
      status: 'noVerdict',
      cause: `material-failed:${material.failed}`,
    })
    return
  }
  const laneRefs = new Set(st.openFindings.filter((o) => o.lane === lane.id).map((o) => o.ref))
  const reasons = st.rejections.filter((r) => laneRefs.has(r.findingRef)).map((r) => r.reason)
  const prompt = lanePrompt(lane, material, reasons, req.openQuestions)
  const deadlineMs = Math.min(
    panel.laneDurationS * 1000,
    Math.max(0, Date.parse(req.deadline) - Date.now()),
  )
  const timeout = AbortSignal.timeout(Math.max(1, deadlineMs))
  // lateVerdicts keep: a decision elsewhere (req.signal) does not abort the call; only its own duration does.
  const signal = panel.lateVerdicts === 'keep' ? timeout : AbortSignal.any([timeout, req.signal])
  const cacheKey = sha256Hex(material.map((m) => m.content).join('\0')).slice(0, 32)
  await store.markStarted(chainId, roundNo, lane.id, row.try)
  let res
  try {
    res = await deps.gateway!.call(
      {
        attribution: {
          runId: req.run.id ?? undefined,
          entryKey: req.entryKey,
          attemptId: req.attemptId,
          unit: req.unit ?? undefined,
          lane: lane.id,
          roundKey: chainId,
          agentId: lane.reviewerAgent,
          agentVersion: lane.reviewerFingerprint ?? 'unversioned',
        },
        signal,
      },
      {
        purpose: config.purpose,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user, untrusted: true, cache: true },
        ],
        maxOutputTokens: config.maxOutputTokens,
        deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
        reviewOf: { attemptId: req.attemptId },
        cacheKey,
      },
    )
  } catch (err) {
    if (req.signal.aborted && !timeout.aborted) return // cancelled (D-13.12): the row stays open, nothing counted
    await store.setLane(chainId, roundNo, lane.id, row.try, {
      status: 'noVerdict',
      cause: timeout.aborted ? 'timeout' : 'threw',
    })
    deps.logger.warn(
      `lane ${lane.id} (${chainId}) failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return
  }
  const late = req.signal.aborted // arrived after the Visit moved on (lateVerdicts keep)
  if (!res.ok) {
    const name = res.deterministic ? REFUSAL_TO_GATEWAY_REASON[res.refusal] : undefined
    await store.setLane(chainId, roundNo, lane.id, row.try, {
      status: name ? 'refused' : 'noVerdict',
      cause: name ?? 'stream',
      usageRef: res.usageLogId,
      late,
    })
    return
  }
  const parsed = parseLaneVerdict(
    res.text,
    lane,
    gate.id,
    req.deliverable.bundleRef,
    config.repairs,
  )
  if (!parsed.ok) {
    await store.setLane(chainId, roundNo, lane.id, row.try, {
      status: 'noVerdict',
      cause: parsed.cause,
      usageRef: res.usageLogId,
      late,
    })
    return
  }
  if (parsed.stage !== 'strict' || parsed.enumFolded) {
    await store.audit(req.attemptId, req.run.id, gate.id, 'laneRepaired', {
      lane: lane.id,
      stage: parsed.stage,
      enumFolded: parsed.enumFolded,
    })
  }
  await store.setLane(chainId, roundNo, lane.id, row.try, {
    status: 'verdict',
    verdict: parsed.verdict,
    usageRef: res.usageLogId,
    late,
  })
}
