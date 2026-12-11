import type {
  CounterDecl,
  Effect,
  Gate,
  HumanPolicy,
  Input,
  OnAbsent,
  Phase,
  RuleExpr,
  Station,
  WorkflowSource,
} from './workflow-source'
import { DEFAULT_COUNTERS } from '../la/loop-accounting'
import type {
  ResolvedBody,
  ResolvedCounter,
  ResolvedEffect,
  ResolvedGate,
  ResolvedHumanPolicy,
  ResolvedInput,
  ResolvedOnAbsent,
  ResolvedOnFail,
  ResolvedPhase,
  ResolvedStation,
  ResolvedTransition,
  ResolvedWorker,
  StationIndexRow,
} from './resolved'

// WFR §5 / §10 `expand`: defaults made explicit, generated Transitions added, counterTable and
// stationIndex built, engine-reserved Signals added. Pure. Plugin and Agent resolution (fingerprints,
// versions) happens afterwards in the registry; expansion only reads a manifest where a default
// depends on it (Effect target, notification onFail).

export type ManifestOf = (pluginId: string) => Record<string, unknown> | null

// WFR §5.4 engine-reserved Signals. 'hold-released' is the signal of the generated holdRelease
// Transitions (§5.13, ENG §5.3); it is reserved here because sources may not declare it either.
export const RESERVED_SIGNALS: ReadonlyArray<{
  name: string
  emitter: 'engine' | 'global'
  unmatched: 'hold' | 'record'
  description: string
}> = [
  { name: 'accepted', emitter: 'engine', unmatched: 'hold', description: 'Visit outcome accepted' },
  { name: 'ended', emitter: 'engine', unmatched: 'hold', description: 'Visit outcome ended' },
  {
    name: 'sendback',
    emitter: 'engine',
    unmatched: 'hold',
    description: 'send-back move carrying a resolved Route',
  },
  {
    name: 'human-advanced',
    emitter: 'engine',
    unmatched: 'hold',
    description: 'human advance (K-198)',
  },
  {
    name: 'agent-error',
    emitter: 'engine',
    unmatched: 'hold',
    description: 'Attempt row signal, consumed by VEX',
  },
  {
    name: 'infrastructure-error',
    emitter: 'engine',
    unmatched: 'hold',
    description: 'Attempt row signal, consumed by VEX',
  },
  {
    name: 'repeat-next',
    emitter: 'engine',
    unmatched: 'hold',
    description: 'Repeat instance book-keeping',
  },
  {
    name: 'repeat-done',
    emitter: 'engine',
    unmatched: 'hold',
    description: 'Repeat instance book-keeping',
  },
  {
    name: 'plan-member-moved',
    emitter: 'engine',
    unmatched: 'record',
    description: 'a Plan member changed station',
  },
  {
    name: 'ticket-cancelled',
    emitter: 'global',
    unmatched: 'hold',
    description: 'ticket cancelled at the source',
  },
  {
    name: 'hold-released',
    emitter: 'engine',
    unmatched: 'hold',
    description: 'Hold released to a declared station',
  },
]
export const RESERVED_SIGNAL_NAMES: ReadonlySet<string> = new Set(
  RESERVED_SIGNALS.map((s) => s.name),
)

// Engine-owned Rules of the generated Repeat Transitions (§5.14); ENG evaluates them through PH.
export const REPEAT_HAS_NEXT_RULE = 'core/rule/repeat-has-next'
export const REPEAT_DONE_RULE = 'core/rule/repeat-done'

// PH §2.13 default Composer.
export const DEFAULT_COMPOSER = 'core/composer/all-gating'

// Glossary 00 §11 Counter defaults: one table, owned by LA (it applies them); a station or workflow
// entry overrides single fields.
export const COUNTER_DEFAULTS: Readonly<Record<string, ResolvedCounter>> = DEFAULT_COUNTERS
export const COUNTER_EVENT_NAMES: ReadonlySet<string> = new Set(Object.keys(COUNTER_DEFAULTS))

export function normOnAbsent(
  x: OnAbsent | undefined,
  dflt: 'red' | 'notRun' = 'red',
): ResolvedOnAbsent {
  if (x === undefined) return { default: dflt, byReason: {} }
  if (typeof x === 'string') return { default: x, byReason: {} }
  return { default: x.default, byReason: { ...(x.byReason ?? {}) } }
}

export function normHumanPolicy(p: HumanPolicy): ResolvedHumanPolicy {
  return {
    ...p,
    signers: normaliseSigners(p.signers),
    quorum: p.quorum ?? 1,
    excludeExecutor: p.excludeExecutor ?? true,
    excludeBot: p.excludeBot ?? true,
    override: p.override ?? false,
    detached: p.detached ?? false,
  }
}

// WI-9 / V-28: normalised once (emails lower-cased and trimmed, every principal trimmed), deduped.
export function normaliseSigners(signers: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of signers) {
    const s = raw.trim()
    const n = s.startsWith('email:') ? `email:${s.slice(6).trim().toLowerCase()}` : s
    if (!out.includes(n)) out.push(n)
  }
  return out
}

function normInput(i: Input): ResolvedInput {
  return {
    ...i,
    mode: i.mode ?? 'preload',
    required: i.required ?? false,
    visibleTo: i.visibleTo ?? 'station',
    mountAt: i.mountAt ?? 'harness',
    unit: i.unit ?? false,
    ref: i.ref ?? 'change',
  }
}

function normGate(g: Gate): ResolvedGate {
  const { human, onAbsent, ...rest } = g
  const r: ResolvedGate = {
    ...rest,
    force: g.force ?? 'gating',
    onAbsent: normOnAbsent(onAbsent),
    disclose: g.disclose ?? false,
    verdictScope: g.verdictScope ?? 'tree',
  }
  if (g.check) {
    r.check = {
      ...g.check,
      baseline: g.check.baseline ?? g.check.runsIn === 'workspace', // fix-2 I-19e, K-141
      rerunRedsOnce: g.check.rerunRedsOnce ?? false,
    }
  }
  if (g.panel) {
    r.panel = {
      ...g.panel,
      select: {
        ...g.panel.select,
        bySize: g.panel.select.bySize ?? [],
        conditional: g.panel.select.conditional ?? [],
      },
      material: g.panel.material.map(normInput),
      acceptRejections: g.panel.acceptRejections ?? true,
      quorum: g.panel.quorum ?? g.panel.select.core.length,
      lateVerdicts: g.panel.lateVerdicts ?? 'drop',
    }
  }
  if (human) r.human = normHumanPolicy(human)
  return r
}

function normWorker(w: NonNullable<Phase['worker']>): ResolvedWorker {
  const { units, inputs, ...rest } = w
  const installBeforeAgent = w.installBeforeAgent ?? false
  return {
    ...rest,
    units:
      w.fanout === 'none'
        ? null
        : w.fanout === 'single'
          ? { implicit: true, from: null, order: 'parallel' }
          : units
            ? {
                implicit: false,
                from: units.from,
                order: units.order,
                ...(units.join
                  ? {
                      join: {
                        integrate: 'merge' as const,
                        gates: units.join.gates.map(normGate),
                        mode: units.join.mode ?? 'stopAtFirstRed',
                      },
                    }
                  : {}),
                ...(units.carryOver ? { carryOver: units.carryOver } : {}),
              }
            : null, // fanout units without `units` is V-23
    inputs: (inputs ?? []).map(normInput),
    installBeforeAgent,
    detached: w.detached ?? false,
    carryOver: w.carryOver ?? false,
    size: installBeforeAgent ? 'heavy' : 'light', // 03 §1
  }
}

function normPhase(p: Phase): ResolvedPhase {
  const { gates, worker, onAbsent, ...rest } = p
  const r: ResolvedPhase = {
    ...rest,
    force: p.force ?? 'gating',
    mode: p.mode ?? 'stopAtFirstRed',
    safePoint: p.safePoint ?? false,
    background: p.background ?? false,
    gates: gates.map(normGate),
    onAbsent: normOnAbsent(onAbsent),
  }
  if (worker) r.worker = normWorker(worker)
  return r
}

// Effector target from the PH manifest; a manifest without one is internal iff it only touches
// Ledger ports (internal Effectors write only STO/ENG-owned records, §5.8).
export function effectorTarget(manifest: Record<string, unknown> | null): 'internal' | 'external' {
  if (!manifest) return 'external'
  if (manifest.target === 'internal' || manifest.target === 'external') return manifest.target
  const ports = Array.isArray(manifest.ports) ? (manifest.ports as string[]) : []
  return ports.length > 0 && ports.every((p) => p.startsWith('ledger.')) ? 'internal' : 'external'
}

function normEffect(e: Effect, manifestOf: ManifestOf): ResolvedEffect {
  const m = manifestOf(e.effector.plugin)
  const target = effectorTarget(m)
  const ports = Array.isArray(m?.ports) ? (m.ports as string[]) : []
  // E7 notifications default to ignore; everything else escalates. (E9: the ticket projection is
  // ENG's onEnter Effect from the StationRole trait, not a declared Effect.)
  const dfltFail = ports.includes('notify.send') ? 'ignore' : 'escalate'
  const onFail: ResolvedOnFail =
    e.onFail === undefined
      ? { default: dfltFail, byReason: {} }
      : typeof e.onFail === 'object' && 'default' in e.onFail
        ? { default: e.onFail.default, byReason: { ...e.onFail.byReason } }
        : { default: e.onFail, byReason: {} }
  return {
    ...e,
    when: e.when ?? 'onAccept',
    scope: e.scope ?? 'run',
    confirm: e.confirm ?? target === 'external',
    expect: e.expect ?? true,
    onFail,
    target,
  }
}

// fix-1: default Input.phase = the first phase (by rank) whose Worker sees the Input or whose gates /
// `when` consume the fact it produces; else the first phase.
function defaultInputPhase(
  input: ResolvedInput,
  phases: ResolvedPhase[],
  manifestOf: ManifestOf,
): string {
  const produced = (manifestOf(input.source.plugin)?.produces as { name?: string } | undefined)
    ?.name
  const consumes = (ref: RuleExpr | { plugin: string } | undefined): boolean =>
    !!produced &&
    pluginIdsOfRule(ref as RuleExpr | undefined).some((id) =>
      factsInOf(manifestOf(id)).includes(produced),
    )
  for (const p of phases) {
    const vis = input.visibleTo
    if (p.worker && (vis === 'station' || ('workers' in vis && vis.workers.includes(p.name))))
      return p.name
    if (consumes(p.when)) return p.name
    for (const g of p.gates) {
      if (consumes(g.when)) return p.name
      if (g.check && factsInOf(manifestOf(g.check.plugin.plugin)).includes(produced ?? '\0'))
        return p.name
    }
  }
  return phases[0].name
}

export function factsInOf(m: Record<string, unknown> | null): string[] {
  return Array.isArray(m?.factsIn) ? (m.factsIn as string[]) : []
}

export function pluginIdsOfRule(r: RuleExpr | undefined): string[] {
  if (!r) return []
  if ('plugin' in r) return [r.plugin]
  if ('all' in r) return r.all.flatMap(pluginIdsOfRule)
  if ('any' in r) return r.any.flatMap(pluginIdsOfRule)
  return pluginIdsOfRule(r.not)
}

function normStation(s: Station, manifestOf: ManifestOf): ResolvedStation {
  const phases = [...s.phases].sort((a, b) => a.rank - b.rank).map(normPhase)
  const dispatches = phases.some((p) => !!p.worker)
  const inputs = (s.inputs ?? []).map(normInput)
  for (const i of inputs)
    if (i.phase === undefined) i.phase = defaultInputPhase(i, phases, manifestOf)
  const r: ResolvedStation = {
    ...s,
    mode: s.mode ?? 'auto',
    inputs,
    phases,
    composer: s.composer ?? { plugin: DEFAULT_COMPOSER },
    effects: (s.effects ?? []).map((e) => normEffect(e, manifestOf)),
    ledgers: (s.ledgers ?? []).map((l) => ({ ...l, edit: normHumanPolicy(l.edit) })),
    outcomeSignals: {
      accepted: s.outcomeSignals?.accepted ?? 'accepted',
      ended: s.outcomeSignals?.ended ?? 'ended',
    },
    eligible: s.eligible
      ? { rule: s.eligible.rule, whenFalse: s.eligible.whenFalse ?? 'accepted' }
      : undefined,
  }
  if (!r.eligible) delete r.eligible
  if (dispatches && !s.clarification) r.clarification = { mode: 'levels' } // fix-2 I-19c
  return r
}

function mergeCounter(base: ResolvedCounter, o: CounterDecl): ResolvedCounter {
  const out = { ...base } as unknown as Record<string, unknown>
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v
  return out as unknown as ResolvedCounter
}

// Generated Transitions (§5.13, §5.14). Declared first, then each origin; sendback Transitions are
// deduplicated by (from, to) keeping the first (routing before manualIntervention).
export function generateTransitions(src: WorkflowSource): ResolvedTransition[] {
  const out: ResolvedTransition[] = src.transitions.map((t) => ({
    ...t,
    origin: 'declared' as const,
  }))
  const sendback = new Set<string>()
  const terminal = terminalStations(src)
  const addSendback = (
    from: string,
    to: string,
    origin: ResolvedTransition['origin'],
    reopen?: ResolvedTransition['reopen'],
  ): void => {
    const k = `${from}\0${to}`
    if (sendback.has(k)) return
    sendback.add(k)
    out.push({ from, signal: 'sendback', to, origin, ...(reopen ? { reopen } : {}) })
  }
  for (const s of src.stations) {
    for (const r of s.routing ?? []) {
      if (r.target !== 'self' && r.target !== s.id) addSendback(s.id, r.target, 'routing', r.reopen)
    }
  }
  for (const s of src.stations) {
    if ((s.routing ?? []).some((r) => r.target === 'self' || r.target === s.id))
      addSendback(s.id, s.id, 'self')
  }
  if (src.manualIntervention.sendback) {
    const succ = declaredSuccessors(src)
    for (const t of src.stations) {
      if (terminal.has(t.id)) continue
      for (const s of reachableFrom(t.id, succ)) {
        if (s !== t.id && !terminal.has(s)) addSendback(s, t.id, 'manualIntervention')
      }
    }
  }
  const nonTerminal = src.stations.filter((s) => !terminal.has(s.id)).map((s) => s.id)
  const seenHr = new Set<string>()
  for (const row of src.holdRelease?.targets ?? []) {
    if (typeof row.target !== 'object') continue
    for (const from of row.atStation ? [row.atStation] : nonTerminal) {
      const k = `${from}\0${row.target.station}`
      if (seenHr.has(k)) continue
      seenHr.add(k)
      out.push({
        from,
        signal: 'hold-released',
        to: row.target.station,
        origin: 'holdRelease',
        ...(row.target.reopen ? { reopen: row.target.reopen } : {}),
      })
    }
  }
  for (const rp of src.repeats ?? []) {
    const exit = rp.body[rp.body.length - 1]
    out.push({
      from: exit,
      signal: rp.exitSignal,
      when: { plugin: REPEAT_HAS_NEXT_RULE, params: { repeat: rp.id } },
      to: rp.body[0],
      origin: 'repeat',
    })
    out.push({
      from: exit,
      signal: rp.exitSignal,
      when: { plugin: REPEAT_DONE_RULE, params: { repeat: rp.id } },
      to: rp.next,
      origin: 'repeat',
    })
  }
  return out
}

export function terminalStations(
  src: Pick<WorkflowSource, 'stations' | 'stationRoles'>,
): Map<string, 'success' | 'abort'> {
  const roles = new Map(src.stationRoles.map((r) => [r.name, r.traits.terminal]))
  const out = new Map<string, 'success' | 'abort'>()
  for (const s of src.stations) {
    const t = roles.get(s.role)
    if (t) out.set(s.id, t)
  }
  return out
}

export function declaredSuccessors(
  src: Pick<WorkflowSource, 'stations' | 'transitions'>,
): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>()
  for (const s of src.stations) m.set(s.id, new Set())
  for (const t of src.transitions) {
    const froms = t.from === '*' ? [...m.keys()] : [t.from]
    for (const f of froms) m.get(f)?.add(t.to)
  }
  return m
}

export function reachableFrom(start: string, succ: Map<string, Set<string>>): Set<string> {
  const seen = new Set<string>([start])
  const stack = [start]
  while (stack.length) {
    const cur = stack.pop()!
    for (const n of succ.get(cur) ?? []) {
      if (!seen.has(n)) {
        seen.add(n)
        stack.push(n)
      }
    }
  }
  return seen
}

export function expand(src: WorkflowSource, manifestOf: ManifestOf): ResolvedBody {
  const terminal = terminalStations(src)
  const stations = src.stations.map((s) => normStation(s, manifestOf))
  const signals = [
    ...src.signals.map((s) => ({ ...s, unmatched: s.unmatched ?? ('hold' as const) })),
    ...RESERVED_SIGNALS.map((s) => ({
      name: s.name,
      emitter: s.emitter,
      description: s.description,
      unmatched: s.unmatched,
    })),
  ]

  const stationIndex: Record<string, StationIndexRow> = {}
  const counterTable: Record<string, Record<string, ResolvedCounter>> = {}
  for (const s of stations) {
    const allGates = s.phases.flatMap((p) => p.gates)
    const humanGates = allGates.filter((g) => g.kind === 'human')
    const row: StationIndexRow = {
      dispatches: s.phases.some((p) => !!p.worker),
      hasGatingHumanGate: humanGates.some((g) => g.force === 'gating' && !g.human?.detached),
      hasDetachedHumanGate: humanGates.some((g) => !!g.human?.detached),
      visits: !terminal.has(s.id) && s.phases.some((p) => p.gates.length > 0 || !!p.worker),
    }
    const t = terminal.get(s.id)
    if (t) row.terminal = t
    stationIndex[s.id] = row

    const table: Record<string, ResolvedCounter> = {}
    for (const [event, base] of Object.entries(COUNTER_DEFAULTS)) {
      let c: ResolvedCounter = { ...base, ...(base.per === 'chain' ? { chain: [s.id] } : {}) }
      for (const o of src.counters ?? []) if (o.event === event) c = mergeCounter(c, o)
      for (const o of s.counters ?? []) if (o.event === event) c = mergeCounter(c, o)
      table[event] = c
    }
    counterTable[s.id] = table
  }

  const mi = src.manualIntervention
  return {
    ...src,
    start: {
      ...src.start,
      ...(src.start.by === 'human'
        ? { accountRoles: src.start.accountRoles ?? ['Admin', 'Operator'] }
        : {}),
      repoBinding: src.start.repoBinding ?? 'required',
    },
    signals,
    stations,
    transitions: generateTransitions(src),
    effects: (src.effects ?? []).map((e) => normEffect(e, manifestOf)),
    repeats: src.repeats ?? [],
    counters: src.counters ?? [],
    throttles: src.throttles ?? [],
    config: (src.config ?? []).map((c) => ({ ...c, scope: c.scope ?? 'workflow' })),
    manualIntervention: {
      ...mi,
      policy: normHumanPolicy(mi.policy),
      ...(mi.repin
        ? { repin: { ...mi.repin, accountRoles: mi.repin.accountRoles ?? ['Admin'] } }
        : {}),
      fanout: mi.fanout ?? 'members',
    },
    holdRelease: {
      targets: src.holdRelease?.targets ?? [],
      policies: Object.fromEntries(
        Object.entries(src.holdRelease?.policies ?? {}).map(([k, p]) => [
          k,
          normHumanPolicy(p as HumanPolicy),
        ]),
      ),
      deadline: src.holdRelease?.deadline ?? {},
    },
    stationIndex,
    counterTable,
    plugins: {},
    agents: {},
  }
}
