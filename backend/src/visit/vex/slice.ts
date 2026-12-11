// The VEX-side view of a pinned ResolvedWorkflow (VEX.md §8 "StationSlice"). Pure helpers: VEX reads the
// resolved station directly instead of copying it into a second shape, and maps gates to JDG's GateDecl.
import type {
  CounterCharge,
  CounterEvent,
  CounterPer,
  ResolvedCounterDecl,
} from '../../engine/la/la.types'
import { DEFAULT_COUNTERS } from '../../engine/la/loop-accounting'
import type {
  ResolvedGate,
  ResolvedInput,
  ResolvedPhase,
  ResolvedStation,
  ResolvedWorkflow,
} from '../../engine/wfr/resolved'
import type { RuleExpr as WfrRuleExpr } from '../../engine/wfr/workflow-source'
import type {
  GateDecl,
  NotRunReason,
  OnAbsentMode,
  RuleExpr as JdgRuleExpr,
} from '../jdg/jdg.types'
import type { FactTypeName, JsonValue, PluginId } from '../ph/sdk'
import type { Disposition } from './vex.types'

export function stationOf(v: ResolvedWorkflow, id: string): ResolvedStation | null {
  return v.stations.find((s) => s.id === id) ?? null
}

/** ISO-8601 duration → seconds (WFR durations). */
export function isoSeconds(d: string | undefined, fallback: number): number {
  if (!d) return fallback
  const m =
    /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(d)
  if (!m) return fallback
  const n = m.slice(1).map((x) => Number(x ?? 0))
  return (((n[0] * 365 + n[1] * 30 + n[2] * 7 + n[3]) * 24 + n[4]) * 60 + n[5]) * 60 + n[6]
}

export const phasesByRank = (s: ResolvedStation): ResolvedPhase[] =>
  s.phases
    .map((p, i) => ({ p, i }))
    .sort((a, b) => a.p.rank - b.p.rank || a.i - b.i)
    .map((x) => x.p)

export const needsWorkspace = (p: ResolvedPhase): boolean =>
  !!p.worker?.units || p.gates.some((g) => g.check?.runsIn === 'workspace')

export function humanGateDetachedOnly(s: ResolvedStation): boolean {
  const human = s.phases.flatMap((p) => p.gates).filter((g) => g.kind === 'human')
  return human.length > 0 && human.every((g) => g.human?.detached === true)
}

export function hasHumanGate(s: ResolvedStation): boolean {
  return s.phases.some((p) => p.gates.some((g) => g.kind === 'human'))
}

export function failureClassOverride(
  s: ResolvedStation,
  cls: string,
): { disposition?: Disposition; counter?: CounterEvent } {
  const row = s.failureClasses?.find((f) => f.class === cls)
  return row
    ? { disposition: row.disposition, counter: row.counter as CounterEvent | undefined }
    : {}
}

export function counterDecl(
  v: ResolvedWorkflow,
  station: string,
  event: CounterEvent,
): ResolvedCounterDecl {
  return (
    (v.counterTable[station]?.[event] as ResolvedCounterDecl | undefined) ?? DEFAULT_COUNTERS[event]
  )
}

/** The per-key of a charge, by the Counter's declared `per` (LA derives run / chain keys itself). */
export function charge(
  v: ResolvedWorkflow,
  station: string,
  event: CounterEvent,
  ctx: {
    entryKey: string
    unit?: string
    attemptId?: string
    artifact?: string
    failureClass?: string
    dedupeKey?: string
  },
): CounterCharge {
  const per: CounterPer = counterDecl(v, station, event).per
  const perKey =
    per === 'unit'
      ? `${station}/${ctx.unit ?? '-'}`
      : per === 'visit'
        ? ctx.entryKey
        : per === 'attempt'
          ? (ctx.attemptId ?? ctx.entryKey)
          : per === 'artifact'
            ? (ctx.artifact ?? ctx.entryKey)
            : ''
  return {
    event,
    per,
    perKey,
    ...(ctx.failureClass ? { failureClass: ctx.failureClass } : {}),
    ...(ctx.dedupeKey ? { dedupeKey: ctx.dedupeKey } : {}),
  }
}

const NOT_RUN_MAP: Record<string, NotRunReason> = {
  threw: 'threw',
  unparsable: 'unparsable',
  undecided: 'undecided',
  'no-verdict': 'no-verdict',
  'not-implemented': 'not-implemented',
  'missing-input': 'input-absent',
}
const TREE_SCOPE = { tree: 'whole', codeTreeExcludingCi: 'code-no-ci', noReuse: 'none' } as const

/** WFR ResolvedGate → JDG GateDecl (JDG.md §2; treeScope = verdictScope, minQuorum = quorum). */
export function toGateDecl(
  g: ResolvedGate,
  factOf: (source: PluginId) => FactTypeName | null,
): GateDecl {
  const byReason: Partial<Record<NotRunReason, OnAbsentMode>> = {}
  for (const [k, m] of Object.entries(g.onAbsent.byReason))
    if (m && NOT_RUN_MAP[k]) byReason[NOT_RUN_MAP[k]] = m
  const decl: GateDecl = {
    id: g.id,
    kind: g.kind,
    force: g.force,
    ...(g.when ? { when: toJdgRule(g.when) } : {}),
    onAbsent: { default: g.onAbsent.default, byReason },
    disclose: g.disclose,
    treeScope: TREE_SCOPE[g.verdictScope],
  }
  if (g.check) {
    decl.check = {
      plugin: g.check.plugin.plugin as PluginId,
      params: (g.check.plugin.params ?? {}) as JsonValue,
      runsIn: g.check.runsIn,
      ...(g.check.command ? { command: g.check.command } : {}),
      facts: [],
      baseline: g.check.baseline ?? g.check.runsIn === 'workspace', // WFR fix-2: default true for workspace
      rerunRedsOnce: g.check.rerunRedsOnce ?? false,
    }
  }
  if (g.panel) {
    const p = g.panel
    const bySize = p.select.bySize ?? []
    const cond = p.select.conditional ?? []
    decl.panel = {
      lanes: p.lanes.map((l) => ({
        id: l.id,
        selection: p.select.core.includes(l.id)
          ? 'core'
          : bySize.find((b) => b.add.includes(l.id))
            ? { sizeAtLeast: bySize.find((b) => b.add.includes(l.id))!.minChangedLines }
            : {
                when: cond.find((c) => c.add.includes(l.id))
                  ? toJdgRule(cond.find((c) => c.add.includes(l.id))!.when)
                  : { not: { all: [] } },
              },
        // A lane without a guide still judges against one criterion, its own id: with none, every
        // Finding fails the category check and a red lane could only ever be noVerdict (P7-E2E-2).
        criteria: [{ id: l.guide ?? l.id, text: l.guide ?? l.id }],
        reviewerAgent: l.agent,
      })),
      minQuorum: p.quorum ?? Math.max(1, p.select.core.length),
      material: p.material.map((m) => ({
        input: m.name,
        fact: factOf(m.source.plugin as PluginId) ?? (`core.unknown@1` as FactTypeName),
        visibleTo: p.lanes
          .filter((l) => !l.material || l.material.includes(m.name))
          .map((l) => l.id),
      })),
      laneDurationS: isoSeconds(p.laneBudget.duration, 300),
      rejections: p.acceptRejections ?? false,
      lateVerdicts: p.lateVerdicts ?? 'drop',
    }
  }
  if (g.human) decl.human = { policy: g.id, detached: g.human.detached }
  return decl
}

/** WFR RuleExpr ({plugin, params?}) → JDG RuleExpr ({rule, params}). */
export function toJdgRule(r: WfrRuleExpr): JdgRuleExpr {
  if ('all' in r) return { all: r.all.map(toJdgRule) }
  if ('any' in r) return { any: r.any.map(toJdgRule) }
  if ('not' in r) return { not: toJdgRule(r.not) }
  return { rule: r.plugin as PluginId, params: (r.params ?? {}) as JsonValue }
}

/** Inputs read at this phase's prepare (fix-1 I-2): declared `phase`, else the first phase by rank. */
export function inputsForPhase(s: ResolvedStation, phase: ResolvedPhase): ResolvedInput[] {
  const first = phasesByRank(s)[0]?.name
  const station = s.inputs.filter((i) => (i.phase ?? first) === phase.name)
  const worker = (phase.worker?.inputs ?? []).filter((i) => !i.phase || i.phase === phase.name)
  return [...station, ...worker]
}

/**
 * K-156 Budget cut, pure: an advisory phase with an estimate is cut when the remaining duration Budget cannot
 * cover it plus the estimates of the gating phases still ahead. A gating phase is never cut.
 */
export function advisoryCut(
  phase: ResolvedPhase,
  later: readonly ResolvedPhase[],
  remainingS: number | null,
): boolean {
  if (phase.force !== 'advisory' || !phase.estimateS || remainingS === null) return false
  const gatingAhead = later
    .filter((p) => p.force === 'gating')
    .reduce((n, p) => n + (p.estimateS ?? 0), 0)
  return remainingS < phase.estimateS + gatingAhead
}
