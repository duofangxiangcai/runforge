import type { CapConfig } from './cap.config'
import type { QueueCause, Resources, Size, WorkspaceKind } from './cap.types'

// CAP §L3.3, the pure half: host budget, admission (admitNext), learned requests, overcommit
// back-off and shed level. No I/O; the service feeds DB/cluster reads in and applies the result in
// the capacity_pool_lock transaction. Times are DB-time milliseconds.

export interface Allowance {
  cpuMilli: number
  memMi: number
  fallback: boolean // node capacity unreadable -> fallbackCeiling (K-294)
}

export interface Held {
  cpuReq: number
  memReq: number
  memLim: number
}

export const EMPTY_HELD: Held = { cpuReq: 0, memReq: 0, memLim: 0 }

const MI = 2 ** 20

// D-13.9 / P4: subtracted BEFORE overcommit. `node` null = unreadable.
export function allowanceOf(
  node: {
    allocCpuMilli: number
    allocMemBytes: number
    nonOwnCpuMilli: number
    nonOwnMemBytes: number
  } | null,
  cfg: CapConfig,
): Allowance {
  const hb = cfg.hostBudget
  if (!node) return { ...hb.fallbackCeiling, fallback: true }
  const g = Object.values(hb.guaranteed)
  const memMi =
    node.allocMemBytes / MI -
    node.nonOwnMemBytes / MI -
    hb.otherTenants.reduce((s, t) => s + t.memMi, 0) -
    g.reduce((s, x) => s + x.memMi, 0) -
    hb.reserveMi.os -
    hb.reserveMi.k3s
  const cpuMilli =
    node.allocCpuMilli -
    node.nonOwnCpuMilli -
    hb.otherTenants.reduce((s, t) => s + t.cpuMilli, 0) -
    g.reduce((s, x) => s + x.cpuMilli, 0)
  return {
    cpuMilli: Math.max(0, Math.floor(cpuMilli)),
    memMi: Math.max(0, Math.floor(memMi)),
    fallback: false,
  }
}

// K-298: request = max(size × 0.5, learned p95 of this size); limit = size + step × enlargeStep ≤ cap.
export function resourcesFor(
  cfg: CapConfig,
  size: Size,
  step: number,
  p95Mi: number | null,
): Resources {
  const s = cfg.sizes[size]
  const memLimitMi = Math.min(s.memMi + Math.max(0, step) * cfg.sizes.enlargeStepMi, s.memCapMi)
  const memRequestMi = Math.min(
    memLimitMi,
    Math.max(Math.ceil(s.memMi * 0.5), Math.ceil(p95Mi ?? 0)),
  )
  return {
    cpuRequestMilli: Math.ceil(s.cpuMilli / 2),
    cpuLimitMilli: s.cpuMilli,
    memRequestMi,
    memLimitMi,
    pidsLimit: s.pids,
    ephemeralRequestMi: Math.min(1024, s.ephemeralMi),
    ephemeralLimitMi: s.ephemeralMi,
  }
}

export function fits(held: Held, r: Resources, a: Allowance, level: number): boolean {
  return (
    held.memReq + r.memRequestMi <= a.memMi &&
    held.cpuReq + r.cpuRequestMilli <= a.cpuMilli &&
    held.memLim + r.memLimitMi <= level * a.memMi
  )
}

export function addHeld(h: Held, r: Resources): Held {
  return {
    cpuReq: h.cpuReq + r.cpuRequestMilli,
    memReq: h.memReq + r.memRequestMi,
    memLim: h.memLim + r.memLimitMi,
  }
}

// The largest admissible Resources for an EMPTY pool (K-064, K-296). Null: not even the light size
// at step 0 fits — every request is `capacity-impossible`.
export function maxAdmissible(cfg: CapConfig, a: Allowance, level: number): Resources | null {
  for (const size of ['heavy', 'light'] as const) {
    const base = resourcesFor(cfg, size, 0, null)
    if (!fits(EMPTY_HELD, base, a, level)) continue
    let best = base
    for (let step = 1; ; step++) {
      const r = resourcesFor(cfg, size, step, null)
      if (r.memLimitMi === best.memLimitMi || !fits(EMPTY_HELD, r, a, level)) return best
      best = r
    }
  }
  return null
}

export interface Candidate {
  id: string
  kind: WorkspaceKind
  kindRank: number // attempt 0, others 1
  runId: string | null
  enteredAtMs: number
  deadlineAtMs: number | null
  resources: Resources
  imageOk: boolean
}

export interface AdmitContext {
  nowMs: number
  held: Held
  allowance: Allowance
  level: number
  shedLevel: number
  perRunMax: number
  backfillLockMs: number
  runHeld: ReadonlyMap<string, number>
  runLastAdmittedMs: ReadonlyMap<string, number>
}

export interface AdmitDecision {
  admit: string | null
  causes: Map<string, QueueCause>
  busy: string[]
}

// K-300 order: kind_rank, Runs holding nothing first, least recently admitted Run, enteredAt.
export function orderCandidates(
  cands: readonly Candidate[],
  ctx: Pick<AdmitContext, 'runHeld' | 'runLastAdmittedMs'>,
): Candidate[] {
  const held = (c: Candidate) => (c.runId ? (ctx.runHeld.get(c.runId) ?? 0) : 0)
  const last = (c: Candidate) =>
    c.runId ? (ctx.runLastAdmittedMs.get(c.runId) ?? -Infinity) : -Infinity
  return [...cands].sort(
    (a, b) =>
      a.kindRank - b.kindRank ||
      Number(held(a) > 0) - Number(held(b) > 0) ||
      last(a) - last(b) ||
      a.enteredAtMs - b.enteredAtMs,
  )
}

// admitNext (§L3.3). One admission per call; the caller loops until `admit` is null.
export function admitNext(cands: readonly Candidate[], ctx: AdmitContext): AdmitDecision {
  const causes = new Map<string, QueueCause>()
  const busy: string[] = []
  const eligible: Candidate[] = []
  for (const c of orderCandidates(cands, ctx)) {
    if (c.runId && (ctx.runHeld.get(c.runId) ?? 0) >= ctx.perRunMax) causes.set(c.id, 'per-run-max')
    else eligible.push(c)
  }
  const head = eligible
    .filter((c) => c.kind === 'attempt' && c.imageOk)
    .reduce<Candidate | null>((o, c) => (!o || c.enteredAtMs < o.enteredAtMs ? c : o), null)
  if (
    head &&
    ctx.nowMs - head.enteredAtMs > ctx.backfillLockMs &&
    !fits(ctx.held, head.resources, ctx.allowance, ctx.level)
  ) {
    // The queue is locked behind the head: no smaller request jumps it (K-300, Q-003).
    for (const c of eligible) causes.set(c.id, c === head ? 'capacity' : 'backfill-lock')
    return { admit: null, causes, busy }
  }
  let admit: string | null = null
  for (const c of eligible) {
    if (admit) {
      causes.set(c.id, 'capacity')
      continue
    }
    if (!c.imageOk) {
      causes.set(c.id, 'image-unprobed')
      continue
    }
    if (ctx.shedLevel >= 2 && c.kind !== 'attempt') {
      if (c.deadlineAtMs !== null && ctx.nowMs > c.deadlineAtMs) busy.push(c.id)
      else causes.set(c.id, 'shed')
      continue
    }
    if (fits(ctx.held, c.resources, ctx.allowance, ctx.level)) admit = c.id
    else causes.set(c.id, 'capacity')
  }
  return { admit, causes, busy }
}

// ---------- overcommit (K-298, CP9, state machine §3) ----------

export interface OvercommitState {
  level: number
  state: 'off' | 'stepping' | 'capped'
  changedAtMs: number
}

// `pressure` null = ratio/signals unreadable: treated as 1.00 (K-295).
export function stepOvercommit(
  prev: OvercommitState,
  pressure: boolean | null,
  peakKnown: boolean,
  nowMs: number,
  cfg: CapConfig,
): OvercommitState {
  if (pressure !== false) {
    return prev.state === 'off' && prev.level === 1
      ? prev
      : { level: 1, state: 'off', changedAtMs: nowMs }
  }
  const every = cfg.overcommit.stepEveryMin * 60_000
  if (prev.state === 'capped' || nowMs - prev.changedAtMs < every) return prev
  if (prev.state === 'off' && !peakKnown) return prev
  const level = Math.min(
    cfg.overcommit.cap,
    Math.round((prev.level + cfg.overcommit.step) * 100) / 100,
  )
  return { level, state: level >= cfg.overcommit.cap ? 'capped' : 'stepping', changedAtMs: nowMs }
}

// ---------- shed level (P4, own signals only) ----------

export interface ShedSignals {
  oldestAttemptWaitMin: number
  workingSetPct: number | null // of allowance; null = unreadable (not a trigger)
  ownOomOrEvict10m: number
  nodePressure: boolean
}
export interface ShedState {
  level: number
  sinceMs: number
}

export function nextShedLevel(
  prev: ShedState,
  s: ShedSignals,
  nowMs: number,
  cfg: CapConfig,
): ShedState {
  const ten = 10 * 60_000
  const ws = s.workingSetPct ?? 0
  const t1 = s.oldestAttemptWaitMin > cfg.shedding.queueAgeMin
  const t2 =
    (prev.level >= 1 && t1 && nowMs - prev.sinceMs >= ten) ||
    ws > cfg.shedding.ownPressure.workingSetPctOfAllowance
  const t3 = s.ownOomOrEvict10m >= cfg.shedding.ownPressure.oomOrEvictIn10Min || s.nodePressure
  const t4 = t3 && ws > 95
  const target = t4 ? 4 : t3 ? 3 : t2 ? 2 : t1 ? 1 : 0
  if (target > prev.level) return { level: target, sinceMs: nowMs }
  if (target < prev.level && nowMs - prev.sinceMs >= ten)
    return { level: prev.level - 1, sinceMs: nowMs }
  return prev
}

// ---------- OOM enlarge (K-063, K-064) ----------

export interface OomInput {
  memLimitMi: number | null // limit of the terminated container; null = unreadable
  step: number
  size: Size
  container: 'workspace' | 'gate'
  largestAdmissibleMemMi: number
}

export function proposeOom(
  i: OomInput,
  cfg: CapConfig,
): {
  canEnlarge: boolean
  nextStep?: number
  nextMemLimitMi?: number
  reason?: 'at-cap' | 'mem-unreadable'
  note: string
} {
  if (i.memLimitMi === null) {
    return {
      canEnlarge: false,
      reason: 'mem-unreadable',
      note: `OOM in container ${i.container}; its memory limit could not be read, size not raised`,
    }
  }
  const s = cfg.sizes[i.size]
  const ceiling = Math.min(s.memCapMi, i.largestAdmissibleMemMi)
  if (i.memLimitMi + cfg.sizes.enlargeStepMi > ceiling) {
    return {
      canEnlarge: false,
      reason: 'at-cap',
      note: `OOM in container ${i.container} at ${i.memLimitMi} Mi, the ceiling (${ceiling} Mi)`,
    }
  }
  const nextStep = i.step + 1
  const nextMemLimitMi = Math.min(s.memMi + nextStep * cfg.sizes.enlargeStepMi, ceiling)
  return {
    canEnlarge: true,
    nextStep,
    nextMemLimitMi,
    note: `raised to ${nextMemLimitMi} Mi after OOM in container ${i.container}`,
  }
}
