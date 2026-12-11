import type { PluginHost, StationWiring } from '../../visit/ph'
import {
  COUNTER_EVENT_NAMES,
  RESERVED_SIGNAL_NAMES,
  declaredSuccessors,
  effectorTarget,
  pluginIdsOfRule,
  reachableFrom,
} from './expand'
import type { ResolvedBody, ResolvedGate, ResolvedHumanPolicy, ResolvedStation } from './resolved'
import {
  HOLD_REASONS,
  type HumanPolicy,
  type PluginRef,
  type RuleExpr,
  type Slot,
  type WorkflowSource,
} from './workflow-source'

// WFR §6: publish-time validation. Every rule runs on the resolved JSON (plus the source where a
// rule is about what was written); all failures are collected, never first-fail.

export type ValidationRuleId = `V-${string}`
export interface ValidationError {
  rule: ValidationRuleId
  path: string
  message: string
  ref?: string
}

export type PhView = Pick<PluginHost, 'entry' | 'validateBinding' | 'validateWiring'>
export type AgentResolution =
  | { ok: true; version: string; kind: 'pod' | 'in-process' | 'reviewer'; contextTokens: number }
  | { ok: false; reason: string }
export interface PrincipalResolution {
  principal: string
  userIds: string[]
  active: boolean
  bot: boolean
}
export interface ValidationContext {
  origin: 'builtin' | 'admin'
  builtinNames: ReadonlySet<string>
  ph: PhView
  agents: ReadonlyMap<string, AgentResolution>
  principals: ReadonlyMap<string, PrincipalResolution>
}

export const WORKFLOW_NAME = /^[a-z][a-z0-9-]{1,40}$/

// Glossary "no longer used" names (V-52), compared after lower-casing and removing '-' / '_'.
const DEPRECATED = new Set(
  [
    'descriptor',
    'manifest',
    'jobrun',
    'workorder',
    'stationentrykey',
    'visitkey',
    'slot',
    'step',
    'gatestep',
    'completiongate',
    'prepanel',
    'guard',
    'fixround',
    'escalated',
    'waiting',
    'parked',
    'blocked',
    'suspended',
    'paused',
    'pending',
    'humanoverride',
    'reviewedsha',
    'classifier',
    'errorclass',
    'agentoom',
    'cap',
    'maxretries',
    'attemptcap',
    'iterationcap',
    'roundscap',
    'staleness',
    'autoapprove',
    'intent',
    'actuator',
    'trigger',
    'edge',
    'noroute',
    'reuse',
    'carriedover',
    'skipped',
    'failopen',
    'heldstore',
    'context',
  ].map((s) => s.replace(/[-_]/g, '')),
)
const isDeprecated = (name: string): boolean =>
  DEPRECATED.has(name.toLowerCase().replace(/[-_]/g, ''))

const NEVER_BY_REASON = new Set(['credential-rejected', 'scope-rejected', 'hook-rejected'])

// ---------- plugin reference walk (V-08..V-11, V-49 and the `plugins` record) ----------
export interface PluginUse {
  ref: PluginRef
  slot: Slot
  path: string
  station?: string
  place: 'transition' | 'eligible' | 'when' | 'admit' | 'effect' | 'other'
}

function rulesIn(
  r: RuleExpr | undefined,
  path: string,
  station: string | undefined,
  place: PluginUse['place'],
  out: PluginUse[],
): void {
  if (!r) return
  if ('plugin' in r) out.push({ ref: r, slot: 'Rule', path, station, place })
  else if ('all' in r) r.all.forEach((x, i) => rulesIn(x, `${path}/all/${i}`, station, place, out))
  else if ('any' in r) r.any.forEach((x, i) => rulesIn(x, `${path}/any/${i}`, station, place, out))
  else rulesIn(r.not, `${path}/not`, station, place, out)
}

function policyUses(
  p: HumanPolicy | undefined,
  path: string,
  station: string | undefined,
  out: PluginUse[],
): void {
  if (!p) return
  for (const [a, ap] of Object.entries(p.actions)) {
    ap?.admit?.forEach((r, i) =>
      rulesIn(r, `${path}/actions/${a}/admit/${i}`, station, 'admit', out),
    )
  }
}

export function pluginUses(src: WorkflowSource): PluginUse[] {
  const out: PluginUse[] = []
  const add = (ref: PluginRef | undefined, slot: Slot, path: string, station?: string): void => {
    if (ref) out.push({ ref, slot, path, station, place: 'other' })
  }
  const inputUses = (
    inputs: WorkflowSource['stations'][number]['inputs'],
    path: string,
    st?: string,
  ): void =>
    (inputs ?? []).forEach((i, k) => {
      add(i.source, 'Source', `${path}/${k}/source`, st)
      if (typeof i.required === 'object')
        rulesIn(i.required, `${path}/${k}/required`, st, 'other', out)
    })
  const gateUses = (
    gates: WorkflowSource['stations'][number]['phases'][number]['gates'],
    path: string,
    st: string,
  ): void =>
    gates.forEach((g, k) => {
      const gp = `${path}/${k}`
      rulesIn(g.when, `${gp}/when`, st, 'when', out)
      add(g.check?.plugin, 'Check', `${gp}/check/plugin`, st)
      if (g.panel) {
        inputUses(g.panel.material, `${gp}/panel/material`, st)
        g.panel.select.conditional?.forEach((c, j) =>
          rulesIn(c.when, `${gp}/panel/select/conditional/${j}/when`, st, 'other', out),
        )
      }
      policyUses(g.human, `${gp}/human`, st, out)
    })
  const effectUses = (effects: WorkflowSource['effects'], path: string, st?: string): void =>
    (effects ?? []).forEach((e, k) => {
      add(e.effector, 'Effector', `${path}/${k}/effector`, st)
      add(e.compensate, 'Effector', `${path}/${k}/compensate`, st)
      rulesIn(e.rule, `${path}/${k}/rule`, st, 'effect', out)
    })

  add(src.start.intake?.source, 'Source', '/start/intake/source')
  src.start.admit.forEach((r, i) => rulesIn(r, `/start/admit/${i}`, undefined, 'admit', out))
  src.stations.forEach((s, si) => {
    const sp = `/stations/${si}`
    inputUses(s.inputs, `${sp}/inputs`, s.id)
    s.phases.forEach((p, pi) => {
      const pp = `${sp}/phases/${pi}`
      rulesIn(p.when, `${pp}/when`, s.id, 'when', out)
      if (p.worker) {
        inputUses(p.worker.inputs, `${pp}/worker/inputs`, s.id)
        add(p.worker.fallback?.compiler, 'Compiler', `${pp}/worker/fallback/compiler`, s.id)
        if (p.worker.units?.join)
          gateUses(p.worker.units.join.gates, `${pp}/worker/units/join/gates`, s.id)
      }
      gateUses(p.gates, `${pp}/gates`, s.id)
    })
    s.outputs?.forEach((o, k) => add(o.compiler, 'Compiler', `${sp}/outputs/${k}/compiler`, s.id))
    add(s.composer, 'Composer', `${sp}/composer`, s.id)
    add(s.locator, 'Locator', `${sp}/locator`, s.id)
    s.derivers?.forEach((d, k) => add(d.deriver, 'Deriver', `${sp}/derivers/${k}/deriver`, s.id))
    effectUses(s.effects, `${sp}/effects`, s.id)
    s.ledgers?.forEach((l, k) => {
      add(l.read, 'Source', `${sp}/ledgers/${k}/read`, s.id)
      add(l.write, 'Effector', `${sp}/ledgers/${k}/write`, s.id)
      policyUses(l.edit, `${sp}/ledgers/${k}/edit`, s.id, out)
    })
    s.pendingItems?.actions.forEach((a, k) =>
      a.admit?.forEach((r, j) =>
        rulesIn(r, `${sp}/pendingItems/actions/${k}/admit/${j}`, s.id, 'admit', out),
      ),
    )
    if (s.interrupt) {
      s.interrupt.watch.forEach((w, k) =>
        add(w.source, 'Source', `${sp}/interrupt/watch/${k}/source`, s.id),
      )
      rulesIn(s.interrupt.upstreamDone, `${sp}/interrupt/upstreamDone`, s.id, 'other', out)
    }
    if (s.eligible) rulesIn(s.eligible.rule, `${sp}/eligible/rule`, s.id, 'eligible', out)
  })
  src.transitions.forEach((t, i) =>
    rulesIn(
      t.when,
      `/transitions/${i}/when`,
      t.from === '*' ? undefined : t.from,
      'transition',
      out,
    ),
  )
  src.repeats?.forEach((r, i) => {
    add(r.over, 'Source', `/repeats/${i}/over`)
    add(r.onFail.verify, 'Source', `/repeats/${i}/onFail/verify`)
  })
  effectUses(src.effects, '/effects')
  const mi = src.manualIntervention
  policyUses(mi.policy, '/manualIntervention/policy', undefined, out)
  for (const k of ['advance', 'kill', 'stop', 'repin', 'sendback'] as const) {
    mi[k]?.admit?.forEach((r, i) =>
      rulesIn(r, `/manualIntervention/${k}/admit/${i}`, undefined, 'admit', out),
    )
  }
  for (const [k, p] of Object.entries(src.holdRelease?.policies ?? {}))
    policyUses(p, `/holdRelease/policies/${k}`, undefined, out)
  src.dispatchHold.toggle.admit?.forEach((r, i) =>
    rulesIn(r, `/dispatchHold/toggle/admit/${i}`, undefined, 'admit', out),
  )
  if (src.multiRepo) {
    for (const [k, ap] of Object.entries(src.multiRepo.actions)) {
      ap.admit?.forEach((r, i) =>
        rulesIn(r, `/multiRepo/actions/${k}/admit/${i}`, undefined, 'admit', out),
      )
    }
  }
  return out
}

// Fact wiring for PH.validateWiring (PH §9.6). Sources: every Input the station declares (station,
// Worker, Panel material, interrupt watch); a check that runs a command (workspace, or a Worker phase)
// also receives core.command-run@1 from the runner upload (PH §2.10). Consumers in chain order.
export const COMMAND_RUN_SOURCE = 'core/source/command-run'
export const LEDGER_SOURCE = 'core/source/ledger'
export function stationWiring(s: ResolvedStation): StationWiring {
  const sources: StationWiring['sources'] = []
  const consumers: StationWiring['consumers'] = []
  const addInputs = (
    inputs: ReadonlyArray<{ name: string; source: PluginRef; mode?: 'preload' | 'onDemand' }>,
  ): void => {
    for (const i of inputs)
      sources.push({ input: i.name, plugin: i.source.plugin as never, mode: i.mode ?? 'preload' })
  }
  const rules = (r: RuleExpr | undefined, at: string): void => {
    for (const id of pluginIdsOfRule(r)) consumers.push({ at, plugin: id as never, factsFrom: [] })
  }
  addInputs(s.inputs)
  s.interrupt?.watch.forEach((w, k) =>
    sources.push({
      input: `interrupt.watch.${k}`,
      plugin: w.source.plugin as never,
      mode: 'preload',
    }),
  )
  const gateConsumers = (gates: ResolvedGate[], phase: string, runsCommands: boolean): void => {
    for (const g of gates) {
      const at = `${phase}/${g.id}`
      rules(g.when, `${at}/when`)
      if (g.panel) addInputs(g.panel.material)
      if (g.check) {
        if (g.check.runsIn === 'workspace' || runsCommands) {
          if (!sources.some((x) => x.input === 'core.command-run')) {
            sources.push({
              input: 'core.command-run',
              plugin: COMMAND_RUN_SOURCE as never,
              mode: 'preload',
            })
          }
        }
        consumers.push({ at, plugin: g.check.plugin.plugin as never, factsFrom: [] })
      }
      for (const [a, ap] of Object.entries(g.human?.actions ?? {})) {
        ap?.admit?.forEach((r, i) => rules(r, `${at}/${a}/admit/${i}`))
      }
    }
  }
  if (s.eligible) rules(s.eligible.rule, 'eligible')
  for (const i of s.inputs)
    if (typeof i.required === 'object') rules(i.required, `input ${i.name}/required`)
  for (const p of s.phases) {
    if (p.worker) addInputs(p.worker.inputs)
    rules(p.when, `${p.name}/when`)
    if (p.worker?.units?.join) gateConsumers(p.worker.units.join.gates, `${p.name}/join`, true)
    gateConsumers(p.gates, p.name, !!p.worker)
  }
  consumers.push({ at: 'composer', plugin: s.composer.plugin as never, factsFrom: [] })
  if (s.locator) consumers.push({ at: 'locator', plugin: s.locator.plugin as never, factsFrom: [] })
  s.derivers?.forEach((d, k) =>
    consumers.push({ at: `deriver ${k}`, plugin: d.deriver.plugin as never, factsFrom: d.facts }),
  )
  for (const e of s.effects) rules(e.rule, `effect ${e.name}/rule`)
  s.pendingItems?.actions.forEach((a) =>
    a.admit?.forEach((r, i) => rules(r, `pendingItem ${a.name}/admit/${i}`)),
  )
  if (s.interrupt) rules(s.interrupt.upstreamDone, 'interrupt/upstreamDone')
  return { station: s.id, sources, consumers }
}

const manifestOf = (ph: PhView, id: string): Record<string, unknown> | null =>
  (ph.entry(id as never)?.manifest as Record<string, unknown> | undefined) ?? null
const tagsOf = (ph: PhView, id: string): string[] => {
  const t = manifestOf(ph, id)?.tags
  return Array.isArray(t) ? (t as string[]) : []
}

// ---------- the rules ----------
export function validate(
  src: WorkflowSource,
  r: ResolvedBody,
  ctx: ValidationContext,
): ValidationError[] {
  const errs: ValidationError[] = []
  const err = (rule: ValidationRuleId, path: string, message: string, ref?: string): void => {
    errs.push({ rule, path, message, ...(ref !== undefined ? { ref } : {}) })
  }
  const { ph } = ctx
  const stationIds = new Set(src.stations.map((s) => s.id))
  const sIdx = new Map(src.stations.map((s, i) => [s.id, i]))
  const roles = new Map(src.stationRoles.map((x) => [x.name, x]))
  const terminal = new Map<string, 'success' | 'abort'>()
  for (const s of src.stations) {
    const t = roles.get(s.role)?.traits.terminal
    if (t) terminal.set(s.id, t)
  }
  const vocab = new Map(r.signals.map((s) => [s.name, s]))
  const succ = declaredSuccessors(src)
  const allSucc = new Map<string, Set<string>>()
  for (const s of src.stations) allSucc.set(s.id, new Set())
  for (const t of r.transitions) {
    for (const f of t.from === '*' ? [...stationIds] : [t.from]) allSucc.get(f)?.add(t.to)
  }
  const target = (station: string, t: string): string => (t === 'self' ? station : t)

  // V-03
  if (!WORKFLOW_NAME.test(src.name))
    err('V-03', '/name', `workflow name "${src.name}" must match ${WORKFLOW_NAME}`, src.name)
  if (ctx.origin === 'admin' && ctx.builtinNames.has(src.name)) {
    err(
      'V-03',
      '/name',
      `"${src.name}" is a built-in workflow name; an Admin source may not use it`,
      src.name,
    )
  }

  // V-04
  const dupes = (names: string[], path: string, what: string): void => {
    const seen = new Set<string>()
    for (const n of names) {
      if (seen.has(n)) err('V-04', path, `duplicate ${what} "${n}"`, n)
      seen.add(n)
    }
  }
  dupes(
    src.stations.map((s) => s.id),
    '/stations',
    'station id',
  )
  dupes(
    (src.effects ?? []).map((e) => e.name),
    '/effects',
    'Effect name',
  )
  src.stations.forEach((s, si) => {
    const sp = `/stations/${si}`
    dupes(
      s.phases.map((p) => p.name),
      `${sp}/phases`,
      'phase name',
    )
    const gates = s.phases.flatMap((p) => [...p.gates, ...(p.worker?.units?.join?.gates ?? [])])
    dupes(
      gates.map((g) => g.id),
      `${sp}/phases`,
      'gate id',
    )
    dupes(
      (s.effects ?? []).map((e) => e.name),
      `${sp}/effects`,
      'Effect name',
    )
    dupes(
      (s.inputs ?? []).map((i) => i.name),
      `${sp}/inputs`,
      'Input name',
    )
    s.phases.forEach((p, pi) => {
      if (p.worker?.inputs)
        dupes(
          p.worker.inputs.map((i) => i.name),
          `${sp}/phases/${pi}/worker/inputs`,
          'Input name',
        )
      p.gates.forEach((g, gi) => {
        if (g.panel) {
          dupes(
            g.panel.lanes.map((l) => l.id),
            `${sp}/phases/${pi}/gates/${gi}/panel/lanes`,
            'Lane id',
          )
          dupes(
            g.panel.material.map((i) => i.name),
            `${sp}/phases/${pi}/gates/${gi}/panel/material`,
            'Input name',
          )
        }
      })
    })
    dupes(
      (s.ledgers ?? []).map((l) => l.name),
      `${sp}/ledgers`,
      'Ledger name',
    )
  })

  // V-05
  src.stations.forEach((s, si) => {
    if (!roles.has(s.role))
      err(
        'V-05',
        `/stations/${si}/role`,
        `station "${s.id}" names undeclared StationRole "${s.role}"`,
        s.role,
      )
  })
  if (![...terminal.values()].includes('success'))
    err('V-05', '/stations', 'no station carries a StationRole with terminal: success')
  {
    const entry = src.stations.find((s) => s.id === src.start.entry)
    if (!entry)
      err(
        'V-05',
        '/start/entry',
        `start.entry "${src.start.entry}" is not a station`,
        src.start.entry,
      )
    else if (!roles.get(entry.role)?.traits.entry) {
      err(
        'V-05',
        '/start/entry',
        `start.entry "${entry.id}" does not carry the entry trait`,
        entry.id,
      )
    }
  }

  // V-06, V-13, V-14, V-16 (declared), V-57
  const selfRouted = new Set(
    src.stations
      .filter((s) => (s.routing ?? []).some((x) => target(s.id, x.target) === s.id))
      .map((s) => s.id),
  )
  const checkSignal = (name: string, path: string): void => {
    if (!vocab.has(name))
      err('V-06', path, `Signal "${name}" is neither declared nor engine-reserved`, name)
  }
  src.transitions.forEach((t, i) => {
    const p = `/transitions/${i}`
    checkSignal(t.signal, `${p}/signal`)
    const sig = vocab.get(t.signal)
    if (t.from === '*' && sig && sig.emitter !== 'global' && sig.emitter !== 'engine') {
      err(
        'V-13',
        `${p}/from`,
        `from '*' only with a global or engine Signal ("${t.signal}" is a station Signal)`,
        t.signal,
      )
    }
    if (t.from !== '*' && !stationIds.has(t.from))
      err('V-14', `${p}/from`, `Transition from unknown station "${t.from}"`, t.from)
    if (!stationIds.has(t.to))
      err('V-14', `${p}/to`, `Transition to unknown station "${t.to}"`, t.to)
    if (t.from === t.to && !selfRouted.has(t.from)) {
      err('V-14', p, `declared Transition from "${t.from}" to itself without a self Route`, t.from)
    }
    if (t.charge) {
      if (t.from === '*' || t.from === t.to)
        err('V-57', `${p}/charge`, 'a charged Transition needs from ≠ to and from ≠ "*"')
      else {
        const decl = src.stations
          .find((s) => s.id === t.from)
          ?.counters?.find((c) => c.event === t.charge!.counter)
        if (!decl)
          err(
            'V-57',
            `${p}/charge`,
            `station "${t.from}" declares no "${t.charge.counter}" Counter`,
            t.charge.counter,
          )
        else if (decl.per === 'chain' && (decl.chain ?? []).includes(t.to)) {
          err(
            'V-57',
            `${p}/charge`,
            `charged Transition target "${t.to}" lies on the "${t.charge.counter}" chain`,
            t.to,
          )
        }
      }
    }
  })
  src.stations.forEach((s, si) => {
    s.derivers?.forEach((d, k) =>
      d.emits.forEach((e) => checkSignal(e, `/stations/${si}/derivers/${k}/emits`)),
    )
  })
  const effectsWithPath = (): Array<{
    e: NonNullable<WorkflowSource['effects']>[number]
    path: string
    station?: string
  }> => [
    ...(src.effects ?? []).map((e, k) => ({ e, path: `/effects/${k}` })),
    ...src.stations.flatMap((s, si) =>
      (s.effects ?? []).map((e, k) => ({ e, path: `/stations/${si}/effects/${k}`, station: s.id })),
    ),
  ]
  for (const { e, path } of effectsWithPath()) {
    if (e.when && typeof e.when === 'object' && 'onFact' in e.when)
      checkSignal(e.when.onFact, `${path}/when/onFact`)
  }
  src.repeats?.forEach((rp, i) => checkSignal(rp.exitSignal, `/repeats/${i}/exitSignal`))

  // V-07, V-50, V-58
  src.signals.forEach((s, i) => {
    const p = `/signals/${i}`
    if (typeof s.emitter === 'object' && !roles.has(s.emitter.stationRole)) {
      err(
        'V-07',
        `${p}/emitter`,
        `Signal "${s.name}" names undeclared StationRole "${s.emitter.stationRole}"`,
        s.name,
      )
    }
    if (RESERVED_SIGNAL_NAMES.has(s.name))
      err('V-50', `${p}/name`, `Signal "${s.name}" is engine-reserved`, s.name)
    if (s.unmatched === 'record') {
      const named =
        src.transitions.some((t) => t.signal === s.name) ||
        effectsWithPath().some(
          ({ e }) => typeof e.when === 'object' && 'onFact' in e.when && e.when.onFact === s.name,
        )
      if (!named)
        err(
          'V-58',
          `${p}/unmatched`,
          `record Signal "${s.name}" is named by no onFact Effect or Transition`,
          s.name,
        )
    }
  })
  src.stations.forEach((s, si) => {
    if (RESERVED_SIGNAL_NAMES.has(s.id))
      err('V-50', `/stations/${si}/id`, `station id "${s.id}" collides with a reserved name`, s.id)
  })
  for (const { e, path } of effectsWithPath()) {
    if (RESERVED_SIGNAL_NAMES.has(e.name))
      err('V-50', `${path}/name`, `Effect name "${e.name}" collides with a reserved name`, e.name)
  }

  // V-08..V-11, V-16, V-49, V-54, V-64 (configSwitch)
  const uses = pluginUses(src)
  const configKeys = new Set((src.config ?? []).map((c) => c.key))
  for (const u of uses) {
    const id = u.ref.plugin
    const e = ph.entry(id as never)
    const missingRule: ValidationRuleId = u.slot === 'Rule' ? 'V-09' : 'V-08'
    if (!e) {
      err(missingRule, u.path, `${u.slot} plugin "${id}" is not in the plugin catalogue`, id)
      continue
    }
    if (e.slot !== u.slot) {
      err(missingRule, u.path, `"${id}" is a ${e.slot}, expected a ${u.slot}`, id)
      continue
    }
    if (u.ref.major !== undefined && u.ref.major !== e.contractMajor) {
      err(
        'V-08',
        u.path,
        `"${id}" major ${u.ref.major} is not live (catalogue has @${e.contractMajor})`,
        id,
      )
    }
    for (const issue of ph.validateBinding({
      slot: u.slot,
      plugin: id as never,
      params: (u.ref.params ?? {}) as never,
    })) {
      err(
        issue.code === 'params-invalid' ? 'V-10' : missingRule,
        u.path,
        `${issue.code}: ${issue.message}`,
        id,
      )
    }
    if (!Array.isArray(e.reasons))
      err('V-11', u.path, `"${id}" declares no FailureReasons in the catalogue`, id)
    if (!e.fingerprint)
      err('V-49', u.path, `"${id}" has no fingerprint (not shipped in this image)`, id)
    const tags = tagsOf(ph, id)
    if (u.slot === 'Rule' && tags.includes('eligibility')) {
      if (u.place === 'transition')
        err('V-16', u.path, `eligibility Rule "${id}" may not appear in Transition.when`, id)
      else if (!['eligible', 'when', 'effect'].includes(u.place)) {
        err(
          'V-54',
          u.path,
          `eligibility Rule "${id}" only in eligible, a phase/gate when or an Effect rule`,
          id,
        )
      }
    }
    if (u.slot === 'Rule' && tags.includes('configSwitch')) {
      const key = (u.ref.params as { key?: unknown } | undefined)?.key
      if (typeof key !== 'string' || !configKeys.has(key)) {
        err(
          'V-64',
          `${u.path}/params/key`,
          `configSwitch Rule "${id}" names undeclared config key "${String(key)}"`,
          String(key),
        )
      }
    }
  }

  // V-12: Input modes and fact wiring (PH §9.6)
  for (const s of r.stations) {
    const si = sIdx.get(s.id)!
    for (const issue of ph.validateWiring(stationWiring(s))) {
      if (issue.code === 'plugin-missing' || issue.code === 'slot-mismatch') continue // reported by V-08 / V-09
      err('V-12', `/stations/${si}`, `${issue.code} at ${issue.at}: ${issue.message}`, issue.at)
    }
  }

  // V-15: deterministic matching per (from, signal); sendback per (from, signal, to)
  {
    const groups = new Map<string, Array<{ when: boolean; i: number }>>()
    r.transitions.forEach((t, i) => {
      const k =
        t.signal === 'sendback' ? `${t.from}\0${t.signal}\0${t.to}` : `${t.from}\0${t.signal}`
      const g = groups.get(k) ?? []
      g.push({ when: !!t.when, i })
      groups.set(k, g)
    })
    for (const [k, g] of groups) {
      const bare = g.filter((x) => !x.when)
      if (bare.length > 1 || (bare.length === 1 && g[g.length - 1].when)) {
        const [from, signal] = k.split('\0')
        err(
          'V-15',
          '/transitions',
          `Transitions from "${from}" on "${signal}": at most one without when, and it must be last`,
          signal,
        )
      }
    }
  }

  // Per station rules
  src.stations.forEach((s, si) => {
    const sp = `/stations/${si}`
    const rs = r.stations[si]
    const isTerminal = terminal.has(s.id)
    const phaseNames = new Set(s.phases.map((p) => p.name))
    const inputNames = new Set((s.inputs ?? []).map((i) => i.name))
    const routeFaults = new Set((s.routing ?? []).map((x) => x.fault))
    const effectNames = new Set((s.effects ?? []).map((e) => e.name))

    // V-17, V-19, V-20, V-53, V-55
    const gateRules = (
      g: ResolvedGate,
      srcGate: WorkflowSource['stations'][number]['phases'][number]['gates'][number],
      gp: string,
    ): void => {
      for (const reason of ['threw', 'unparsable'] as const) {
        if (g.onAbsent.byReason[reason] === 'notRun')
          err('V-17', `${gp}/onAbsent`, `onAbsent.byReason.${reason} may not be notRun`, g.id)
      }
      if (g.check) {
        if (g.check.runsIn === 'workspace') {
          if (!g.check.command)
            err('V-20', `${gp}/check`, `workspace Check "${g.id}" needs a command`, g.id)
          if (!s.runtimeProfile)
            err(
              'V-20',
              `${gp}/check`,
              `workspace Check "${g.id}" needs the station's runtimeProfile`,
              g.id,
            )
        } else {
          if (g.check.command)
            err(
              'V-20',
              `${gp}/check/command`,
              `backend Check "${g.id}" may not declare a command`,
              g.id,
            )
          if (srcGate.check?.baseline === true || srcGate.check?.rerunRedsOnce === true) {
            err(
              'V-55',
              `${gp}/check`,
              `baseline / rerunRedsOnce only with runsIn: workspace ("${g.id}")`,
              g.id,
            )
          }
        }
        if (
          manifestOf(ph, g.check.plugin.plugin)?.evidence === 'opinion' &&
          g.force !== 'advisory'
        ) {
          err(
            'V-53',
            `${gp}/force`,
            `opinion Check "${g.check.plugin.plugin}" must be force: advisory`,
            g.id,
          )
        }
      }
      if (g.panel) {
        const lanes = new Set(g.panel.lanes.map((l) => l.id))
        const material = new Set(g.panel.material.map((i) => i.name))
        for (const c of g.panel.select.core)
          if (!lanes.has(c))
            err('V-48', `${gp}/panel/select/core`, `core Lane "${c}" is not declared`, c)
        if ((g.panel.quorum ?? 0) > g.panel.select.core.length)
          err('V-48', `${gp}/panel/quorum`, 'quorum exceeds the core Lane count')
        for (const l of g.panel.lanes) {
          for (const m of l.material ?? [])
            if (!material.has(m))
              err(
                'V-48',
                `${gp}/panel/lanes`,
                `Lane "${l.id}" material "${m}" is not a Panel material Input`,
                m,
              )
        }
      }
      if (g.kind === 'human' && g.human) {
        if (g.human.actions.accept && !g.human.boundTo)
          err(
            'V-29',
            `${gp}/human/boundTo`,
            `human gate "${g.id}" with accept must declare boundTo`,
            g.id,
          )
      }
    }
    // V-18
    const ranks = s.phases.map((p) => p.rank)
    if (new Set(ranks).size !== ranks.length)
      err('V-18', `${sp}/phases`, `phase ranks are not unique in station "${s.id}"`, s.id)
    let sawAdvisory = false
    for (const p of rs.phases) {
      if (p.force === 'advisory') sawAdvisory = true
      else if (sawAdvisory)
        err(
          'V-18',
          `${sp}/phases`,
          `gating phase "${p.name}" ranks after an advisory phase`,
          p.name,
        )
    }
    const hasUnitShape = rs.phases.some((p) => p.worker && p.worker.fanout !== 'none')
    s.phases.forEach((p, pi) => {
      const pp = `${sp}/phases/${pi}`
      const rp = rs.phases.find((x) => x.name === p.name)!
      for (const reason of ['threw', 'unparsable'] as const) {
        if (rp.onAbsent.byReason[reason] === 'notRun')
          err('V-17', `${pp}/onAbsent`, `onAbsent.byReason.${reason} may not be notRun`, p.name)
      }
      if (rp.mode === 'collectAll' && p.gates.some((g) => g.kind !== 'check')) {
        err(
          'V-19',
          `${pp}/mode`,
          `collectAll needs every gate of phase "${p.name}" to be a check`,
          p.name,
        )
      }
      p.gates.forEach((g, gi) => gateRules(rp.gates[gi], g, `${pp}/gates/${gi}`))
      const w = p.worker
      if (w) {
        const join = w.units?.join
        if (join) {
          if (
            (join.mode ?? 'stopAtFirstRed') === 'collectAll' &&
            join.gates.some((g) => g.kind !== 'check')
          ) {
            err(
              'V-19',
              `${pp}/worker/units/join/mode`,
              'collectAll join needs only check gates',
              p.name,
            )
          }
          join.gates.forEach((g, gi) =>
            gateRules(rp.worker!.units!.join!.gates[gi], g, `${pp}/worker/units/join/gates/${gi}`),
          )
        }
        if (w.fanout === 'units' && !w.units)
          err('V-23', `${pp}/worker`, 'fanout: units requires units', p.name)
        if (w.fanout !== 'units' && w.units)
          err('V-23', `${pp}/worker/units`, 'units only with fanout: units', p.name)
        if (w.detached && !w.fallback)
          err('V-24', `${pp}/worker`, 'a detached Worker requires a fallback', p.name)
        if (w.detached && !s.pendingItems)
          err(
            'V-24',
            `${sp}/pendingItems`,
            `detached Worker in "${p.name}" requires station pendingItems`,
            p.name,
          )
        if (w.carryOver && w.fanout === 'units')
          err(
            'V-72',
            `${pp}/worker/carryOver`,
            'worker.carryOver only on a non-units Worker',
            p.name,
          )
      }
      if (p.safePoint && !hasUnitShape)
        err(
          'V-37',
          `${pp}/safePoint`,
          'safePoint needs a units or single Worker in the station',
          p.name,
        )
      if (p.background) {
        const ok =
          w &&
          w.fanout === 'none' &&
          w.detached &&
          w.fallback &&
          rp.gates.every((g) => g.force === 'advisory') &&
          !p.safePoint
        if (!ok)
          err(
            'V-56',
            pp,
            `background phase "${p.name}" needs a detached in-process Worker with fallback, advisory gates only, no safePoint`,
            p.name,
          )
        const dependents = effectsWithPath().some(
          ({ e, station }) =>
            station === s.id &&
            typeof e.when === 'object' &&
            'onPhase' in e.when &&
            e.when.onPhase === p.name,
        )
        if (dependents || (s.inputs ?? []).some((i) => i.phase === p.name)) {
          err('V-56', pp, `nothing may depend on background phase "${p.name}"`, p.name)
        }
      }
      for (const g of p.gates) {
        if (g.kind === 'human' && g.human?.detached && !s.pendingItems) {
          err(
            'V-24',
            `${sp}/pendingItems`,
            `detached HumanGate "${g.id}" requires station pendingItems`,
            g.id,
          )
        }
      }
    })
    if (s.interrupt && !hasUnitShape)
      err('V-37', `${sp}/interrupt`, 'interrupt safePoints need a units or single Worker', s.id)

    // V-21
    const canBeRed = rs.phases.some((p) =>
      [...p.gates, ...(p.worker?.units?.join?.gates ?? [])].some(
        (g) =>
          g.force === 'gating' &&
          p.force === 'gating' &&
          (g.kind === 'panel' ||
            (g.kind === 'check' && manifestOf(ph, g.check!.plugin.plugin)?.evidence !== 'opinion')),
      ),
    )
    if (canBeRed && !s.locator)
      err(
        'V-21',
        `${sp}/locator`,
        `station "${s.id}" has gating gates that can be red but no locator`,
        s.id,
      )
    if (s.locator) {
      const origins = manifestOf(ph, s.locator.plugin)?.origins
      if (Array.isArray(origins)) {
        for (const o of origins as string[]) {
          if (!routeFaults.has(o) && !routeFaults.has('*'))
            err('V-21', `${sp}/routing`, `Locator origin "${o}" has no Route`, o)
        }
      }
    }
    // V-22, V-71
    ;(s.routing ?? []).forEach((rt, k) => {
      const rp = `${sp}/routing/${k}`
      const t = target(s.id, rt.target)
      if (!stationIds.has(t))
        err('V-22', `${rp}/target`, `Route target "${rt.target}" is not a station`, rt.target)
      else if (terminal.has(t)) err('V-22', `${rp}/target`, `Route target "${t}" is terminal`, t)
      if (rt.charge && !rt.counter) err('V-22', `${rp}/counter`, 'charge: true needs a counter')
      if (t === s.id) {
        if (!rt.charge || rt.counter !== 'agent-failure')
          err('V-71', rp, 'a self Route must charge agent-failure', rt.fault)
      } else if (rt.counter === 'agent-failure') {
        err(
          'V-71',
          `${rp}/counter`,
          'agent-failure is a Route counter only for target self',
          rt.fault,
        )
      }
    })

    // V-25, V-26, V-59 (station), V-63, V-43
    const actLists = new Set<string>()
    const collectActs = (p: HumanPolicy | ResolvedHumanPolicy | undefined): void => {
      for (const ap of Object.values(p?.actions ?? {}))
        for (const a of ap?.act ?? []) actLists.add(a)
    }
    for (const p of s.phases)
      for (const g of [...p.gates, ...(p.worker?.units?.join?.gates ?? [])]) collectActs(g.human)
    for (const l of s.ledgers ?? []) collectActs(l.edit)
    for (const a of s.pendingItems?.actions ?? []) for (const x of a.act ?? []) actLists.add(x)
    for (const a of actLists) {
      if (!effectNames.has(a) && !(src.effects ?? []).some((e) => e.name === a)) {
        err('V-59', sp, `act names unknown Effect "${a}"`, a)
      }
    }
    ;(s.effects ?? []).forEach((e, k) => {
      const ep = `${sp}/effects/${k}`
      const re = rs.effects[k]
      effectChecks(re, ep, routeFaults)
      if (typeof e.when === 'object' && 'onPhase' in e.when && !phaseNames.has(e.when.onPhase)) {
        err(
          'V-26',
          `${ep}/when/onPhase`,
          `onPhase names unknown phase "${e.when.onPhase}"`,
          e.when.onPhase,
        )
      }
      if (re.when === 'onAct' && !actLists.has(e.name))
        err(
          'V-59',
          `${ep}/when`,
          `onAct Effect "${e.name}" is named by no act list of its station`,
          e.name,
        )
    })

    // V-31 (station Ledgers' writers), V-35, V-61, V-60
    for (const l of s.ledgers ?? []) {
      for (const w of l.writers)
        if (!stationIds.has(w))
          err('V-31', `${sp}/ledgers`, `Ledger "${l.name}" writer "${w}" is not a station`, w)
      if (src.multiRepo && !l.key.includes('repo'))
        err('V-31', `${sp}/ledgers`, `Ledger "${l.name}" key must include repo (multiRepo)`, l.name)
    }
    if (s.escalationTargets) {
      for (const lvl of ['level2', 'level3'] as const) {
        const t = s.escalationTargets[lvl]
        if (t === undefined) continue
        const p = `${sp}/escalationTargets/${lvl}`
        if (!stationIds.has(t) || terminal.has(t) || t === s.id)
          err('V-61', p, `escalation target "${t}" must be another non-terminal station`, t)
        else if (!reachableFrom(t, succ).has(s.id))
          err('V-61', p, `escalation target "${t}" is not upstream of "${s.id}"`, t)
      }
    }
    const boundChecks = (p: HumanPolicy | undefined, path: string): void => {
      if (!p?.boundTo || 'type' in p.boundTo) return
      if (!p.boundTo.artifact && !p.boundTo.facts)
        err('V-60', `${path}/boundTo`, 'boundTo needs an artifact or facts')
      for (const f of p.boundTo.facts ?? [])
        if (!inputNames.has(f))
          err('V-60', `${path}/boundTo/facts`, `boundTo fact "${f}" is not a station Input`, f)
    }
    s.phases.forEach((p, pi) =>
      p.gates.forEach((g, gi) => boundChecks(g.human, `${sp}/phases/${pi}/gates/${gi}/human`)),
    )

    // V-32, V-33, V-34
    const counterKeys = new Set<string>()
    ;(s.counters ?? []).forEach((c, k) =>
      counterChecks(c, `${sp}/counters/${k}`, s.id, counterKeys),
    )

    // V-46, V-68
    const acc = rs.outcomeSignals.accepted
    for (const name of [rs.outcomeSignals.accepted, rs.outcomeSignals.ended]) {
      const sig = vocab.get(name)
      if (!sig)
        err(
          'V-46',
          `${sp}/outcomeSignals`,
          `outcome Signal "${name}" is not in the vocabulary`,
          name,
        )
      else if (
        sig.emitter !== 'engine' &&
        !(typeof sig.emitter === 'object' && sig.emitter.stationRole === s.role)
      ) {
        err(
          'V-46',
          `${sp}/outcomeSignals`,
          `outcome Signal "${name}" is emitted neither by the engine nor by role "${s.role}"`,
          name,
        )
      }
    }
    if (
      r.stationIndex[s.id]?.visits &&
      !r.transitions.some((t) => t.signal === acc && (t.from === s.id || t.from === '*'))
    ) {
      err(
        'V-68',
        `${sp}/outcomeSignals`,
        `no Transition from "${s.id}" on its accepted outcome Signal "${acc}"`,
        acc,
      )
    }

    // V-47
    for (const [k, v] of Object.entries(s.budget ?? {})) {
      if (typeof v === 'number' && !(v > 0))
        err('V-47', `${sp}/budget/${k}`, 'Budget values must be positive', k)
      if (typeof v === 'string' && /^P(T)?0+[A-Z]$/.test(v))
        err('V-47', `${sp}/budget/${k}`, 'Budget values must be positive', k)
    }
    if (s.budget?.promptSize !== undefined) {
      for (const p of s.phases) {
        const a = p.worker && ctx.agents.get(p.worker.agent)
        if (a && a.ok && s.budget.promptSize > a.contextTokens) {
          err(
            'V-47',
            `${sp}/budget/promptSize`,
            `promptSize exceeds agent "${p.worker!.agent}" context (${a.contextTokens})`,
            p.worker!.agent,
          )
        }
      }
    }

    // V-54 (terminal), V-66, V-67, V-70
    if (s.eligible && isTerminal)
      err('V-54', `${sp}/eligible`, 'eligible only on a non-terminal station', s.id)
    if (rs.clarification?.mode === 'levels') {
      const asks = [...rs.effects, ...r.effects].some(
        (e) => typeof e.when === 'object' && 'onHold' in e.when && e.when.onHold === 'question',
      )
      if (!asks)
        err(
          'V-66',
          sp,
          `station "${s.id}" (clarification levels) reaches no onHold: question Effect`,
          s.id,
        )
    }
    // V-75: clarification.search names an onDemand Input of the station (the level 1 judge's search).
    const search = rs.clarification?.search
    if (
      search !== undefined &&
      !rs.inputs.some((i) => i.name === search && i.mode === 'onDemand')
    ) {
      err(
        'V-75',
        `${sp}/clarification/search`,
        `clarification.search "${search}" is not an onDemand Input of station "${s.id}"`,
        search,
      )
    }
    // V-67 (second half): an Input whose fact an onPhase Effect of this station produces (Effector
    // `factsOut`, PH) is read in a phase after that Effect's phase; an Input without `phase` is read at
    // preload, before every phase.
    const phaseIndex = new Map(s.phases.map((p, pi) => [p.name, pi]))
    const producedAt: Array<{ fact: string; phase: string; effect: string }> = []
    for (const e of s.effects ?? []) {
      if (typeof e.when !== 'object' || !('onPhase' in e.when)) continue
      const out = manifestOf(ph, e.effector.plugin)?.factsOut
      for (const f of Array.isArray(out) ? (out as Array<{ name?: unknown }>) : []) {
        if (typeof f.name === 'string')
          producedAt.push({ fact: f.name, phase: e.when.onPhase, effect: e.name })
      }
    }
    ;(s.inputs ?? []).forEach((i, k) => {
      if (i.phase !== undefined && !phaseNames.has(i.phase)) {
        err(
          'V-67',
          `${sp}/inputs/${k}/phase`,
          `Input phase "${i.phase}" is not a phase of "${s.id}"`,
          i.phase,
        )
        return
      }
      const produces = (manifestOf(ph, i.source.plugin)?.produces as { name?: unknown } | undefined)
        ?.name
      const readAt = i.phase === undefined ? -1 : (phaseIndex.get(i.phase) ?? -1)
      for (const p of producedAt) {
        if (p.fact !== produces) continue
        const at = phaseIndex.get(p.phase)
        if (at !== undefined && readAt <= at) {
          err(
            'V-67',
            `${sp}/inputs/${k}/phase`,
            `Input "${i.name}" reads ${p.fact} ${i.phase ? `in phase "${i.phase}"` : 'at preload'}, not after onPhase Effect "${p.effect}" (phase "${p.phase}") that produces it`,
            i.name,
          )
        }
      }
    })
    ;(s.failureClasses ?? []).forEach((fc, k) => {
      const p = `${sp}/failureClasses/${k}`
      if (
        fc.class === 'agent' &&
        ((fc.disposition && fc.disposition !== 'retry') ||
          (fc.counter && fc.counter !== 'agent-failure'))
      ) {
        err('V-70', p, 'class agent: disposition retry and counter agent-failure only')
      }
      if (fc.class === 'infra' && fc.disposition === 'holdAtOnce')
        err('V-70', p, 'class infra is never holdAtOnce')
      if (fc.class === 'config' && fc.disposition === 'retry')
        err('V-70', p, 'class config is never retried')
    })

    // V-27
    s.phases.forEach((p, pi) => {
      if (p.worker) {
        const want = p.worker.fanout === 'none' ? 'in-process' : 'pod'
        agentCheck(p.worker.agent, `${sp}/phases/${pi}/worker/agent`, [want])
      }
      p.gates.forEach((g, gi) => {
        g.panel?.lanes.forEach((l, li) =>
          agentCheck(l.agent, `${sp}/phases/${pi}/gates/${gi}/panel/lanes/${li}/agent`, [
            'reviewer',
          ]),
        )
        if (g.human?.assist)
          agentCheck(
            g.human.assist.agent,
            `${sp}/phases/${pi}/gates/${gi}/human/assist/agent`,
            null,
          )
      })
    })
  })

  function agentCheck(
    id: string,
    path: string,
    kinds: Array<'pod' | 'in-process' | 'reviewer'> | null,
  ): void {
    const a = ctx.agents.get(id)
    if (!a || !a.ok)
      err(
        'V-27',
        path,
        `Agent "${id}" is not admitted by AGT${a && !a.ok ? ` (${a.reason})` : ''}`,
        id,
      )
    else if (kinds && !kinds.includes(a.kind))
      err('V-27', path, `Agent "${id}" is ${a.kind}, expected ${kinds.join(' or ')}`, id)
  }

  function effectChecks(
    re: ResolvedBody['effects'][number],
    ep: string,
    routeFaults: ReadonlySet<string> | null,
  ): void {
    const fails = [re.onFail.default, ...Object.values(re.onFail.byReason)]
    if (re.target === 'internal' && fails.some((f) => f !== 'retry' && f !== 'escalate')) {
      err(
        'V-25',
        `${ep}/onFail`,
        `internal Effect "${re.name}" allows only onFail retry or escalate`,
        re.name,
      )
    }
    for (const f of fails) {
      if (typeof f === 'object') {
        const known = routeFaults
          ? routeFaults.has(f.sendback)
          : src.stations.some((s) => (s.routing ?? []).some((x) => x.fault === f.sendback))
        if (!known)
          err(
            'V-26',
            `${ep}/onFail`,
            `onFail sendback "${f.sendback}" names no Route fault`,
            f.sendback,
          )
      }
    }
    const e = ph.entry(re.effector.plugin as never)
    const declared = new Set([
      ...(e?.reasons ?? []).map((x) => x.name),
      ...((manifestOf(ph, re.effector.plugin)?.refusalReasons as string[] | undefined) ?? []),
    ])
    for (const key of Object.keys(re.onFail.byReason)) {
      const bare = key.includes(':') ? key.slice(key.lastIndexOf(':') + 1) : key
      if (NEVER_BY_REASON.has(bare))
        err(
          'V-63',
          `${ep}/onFail/byReason`,
          `"${key}" is always Hold(failure); it may not be an onFail key`,
          key,
        )
      else if (e && !declared.has(key))
        err(
          'V-63',
          `${ep}/onFail/byReason`,
          `"${key}" is not a FailureReason or refusal reason of "${re.effector.plugin}"`,
          key,
        )
    }
    if (re.throttle && !r.throttles.some((t) => t.name === re.throttle))
      err('V-43', `${ep}/throttle`, `unknown Throttle "${re.throttle}"`, re.throttle)
    if (typeof re.when === 'object' && 'onHold' in re.when) {
      if (!(HOLD_REASONS as readonly string[]).includes(re.when.onHold))
        err(
          'V-59',
          `${ep}/when/onHold`,
          `onHold names unknown Hold reason "${re.when.onHold}"`,
          re.when.onHold,
        )
      if (re.scope === 'plan')
        err('V-59', `${ep}/scope`, 'an onHold Effect may not be scope: plan', re.name)
    }
    if (re.when === 'onAct' && re.scope === 'plan' && !src.multiRepo)
      err('V-59', `${ep}/scope`, 'onAct scope: plan only in a multiRepo workflow', re.name)
    if (effectorTarget(manifestOf(ph, re.effector.plugin)) !== re.target)
      err('V-25', ep, 'Effect target disagrees with the catalogue', re.name)
  }

  function counterChecks(
    c: NonNullable<WorkflowSource['counters']>[number],
    p: string,
    station: string | null,
    keys: Set<string>,
  ): void {
    if (!COUNTER_EVENT_NAMES.has(c.event))
      err('V-32', `${p}/event`, `"${c.event}" is not a Counter event`, c.event)
    if (c.per === 'chain') {
      const chain = c.chain ?? []
      if (chain.length < 2) err('V-32', `${p}/chain`, 'per: chain lists at least two stations')
      for (let i = 0; i + 1 < chain.length; i++) {
        const [a, b] = [chain[i], chain[i + 1]]
        if (!succ.get(a)?.has(b) && !succ.get(b)?.has(a))
          err('V-32', `${p}/chain`, `chain stations "${a}" and "${b}" are not adjacent`, a)
      }
      for (const m of chain) {
        const other = src.stations.find((s) => s.id === m)
        const same = other?.counters?.some(
          (o) =>
            o.event === c.event &&
            o.per === 'chain' &&
            JSON.stringify(o.chain) === JSON.stringify(chain),
        )
        if (!same)
          err('V-32', `${p}/chain`, `chain station "${m}" does not declare the same chain`, m)
      }
    } else if (c.chain) err('V-32', `${p}/chain`, 'chain only with per: chain')
    if (c.skip?.includes('agent')) err('V-33', `${p}/skip`, 'skip never contains agent')
    if (c.limit < 1) err('V-33', `${p}/limit`, 'limit ≥ 1')
    if (c.free !== undefined && c.free >= c.limit) err('V-33', `${p}/free`, 'free < limit')
    if (
      c.dedupe !== undefined &&
      (c.event !== 'clarification' || c.dedupe !== 'questionFingerprint')
    ) {
      err('V-33', `${p}/dedupe`, 'dedupe: questionFingerprint only for clarification', c.dedupe)
    }
    if (station) {
      const k = `${c.event}\0${c.per ?? ''}\0${(c.chain ?? []).join(',')}`
      if (keys.has(k))
        err(
          'V-34',
          p,
          `two Counters for "${c.event}" with the same per/chain in "${station}"`,
          c.event,
        )
      keys.add(k)
    }
  }

  // workflow-level Effects and Counters
  {
    const acts = new Set<string>()
    const all = (p: HumanPolicy | undefined): void => {
      for (const ap of Object.values(p?.actions ?? {})) for (const a of ap?.act ?? []) acts.add(a)
    }
    all(src.manualIntervention.policy)
    for (const p of Object.values(src.holdRelease?.policies ?? {})) all(p)
    for (const a of src.dispatchHold.toggle.act ?? []) acts.add(a)
    for (const s of src.stations) {
      for (const p of s.phases) for (const g of p.gates) all(g.human)
      for (const l of s.ledgers ?? []) all(l.edit)
      for (const a of s.pendingItems?.actions ?? []) for (const x of a.act ?? []) acts.add(x)
    }
    if (src.multiRepo)
      for (const ap of Object.values(src.multiRepo.actions))
        for (const a of ap.act ?? []) acts.add(a)
    r.effects.forEach((re, k) => {
      effectChecks(re, `/effects/${k}`, null)
      if (re.when === 'onAct' && !acts.has(re.name))
        err(
          'V-59',
          `/effects/${k}/when`,
          `onAct Effect "${re.name}" is named by no act list`,
          re.name,
        )
    })
    const keys = new Set<string>()
    ;(src.counters ?? []).forEach((c, k) => counterChecks(c, `/counters/${k}`, null, keys))
  }

  // V-28, V-29, V-30, V-35, V-69 over every HumanPolicy and Deadline
  const policies: Array<{
    p: HumanPolicy
    path: string
    where: 'gate' | 'ledger' | 'question' | 'other'
  }> = []
  src.stations.forEach((s, si) => {
    s.phases.forEach((p, pi) =>
      [...p.gates, ...(p.worker?.units?.join?.gates ?? [])].forEach((g, gi) => {
        if (g.human)
          policies.push({
            p: g.human,
            path: `/stations/${si}/phases/${pi}/gates/${gi}/human`,
            where: 'gate',
          })
      }),
    )
    s.ledgers?.forEach((l, k) =>
      policies.push({ p: l.edit, path: `/stations/${si}/ledgers/${k}/edit`, where: 'ledger' }),
    )
  })
  policies.push({
    p: src.manualIntervention.policy,
    path: '/manualIntervention/policy',
    where: 'other',
  })
  for (const [k, p] of Object.entries(src.holdRelease?.policies ?? {})) {
    policies.push({
      p: p as HumanPolicy,
      path: `/holdRelease/policies/${k}`,
      where: k === 'question' ? 'question' : 'other',
    })
  }
  const deadlines: Array<{ d: NonNullable<HumanPolicy['deadline']>; path: string }> = []
  for (const { p, path, where } of policies) {
    if (p.signers.length === 0)
      err('V-28', `${path}/signers`, 'HumanPolicy signers may not be empty')
    const userIds = new Set<string>()
    for (const sg of p.signers) {
      const pr = ctx.principals.get(
        sg.trim().startsWith('email:')
          ? `email:${sg.trim().slice(6).trim().toLowerCase()}`
          : sg.trim(),
      )
      if (!pr || !pr.active)
        err('V-28', `${path}/signers`, `signer "${sg}" does not resolve to an active member`, sg)
      else if (pr.bot) err('V-28', `${path}/signers`, `signer "${sg}" is a bot`, sg)
      else for (const u of pr.userIds) userIds.add(u)
    }
    if ((p.quorum ?? 1) > Math.max(userIds.size, 0) && p.signers.length > 0) {
      err(
        'V-28',
        `${path}/quorum`,
        `quorum ${p.quorum ?? 1} exceeds the ${userIds.size} resolved signers`,
      )
    }
    if (p.excludeExecutor === false || p.excludeBot === false)
      err('V-29', path, 'excludeExecutor / excludeBot are fixed true')
    if (p.override && !p.actions.accept)
      err('V-29', `${path}/override`, 'override only together with accept')
    if (p.actions.answer && where !== 'question')
      err('V-30', `${path}/actions/answer`, 'answer only in holdRelease.policies.question')
    for (const a of ['clear', 'reopen', 'promote'] as const) {
      if (p.actions[a] && where !== 'ledger')
        err('V-69', `${path}/actions/${a}`, `${a} only in a Ledger.edit policy`, a)
    }
    if (p.deadline) deadlines.push({ d: p.deadline, path: `${path}/deadline` })
  }
  src.stations.forEach((s, si) => {
    if (s.deadline) deadlines.push({ d: s.deadline, path: `/stations/${si}/deadline` })
    if (s.pendingItems?.deadline)
      deadlines.push({ d: s.pendingItems.deadline, path: `/stations/${si}/pendingItems/deadline` })
  })
  for (const [k, d] of Object.entries(src.holdRelease?.deadline ?? {}))
    if (d) deadlines.push({ d, path: `/holdRelease/deadline/${k}` })
  for (const { d, path } of deadlines) {
    if (d.onExpire !== 'remind' && d.onExpire !== 'dispose')
      err(
        'V-35',
        `${path}/onExpire`,
        `onExpire "${d.onExpire}" must be remind or dispose`,
        d.onExpire,
      )
    if (d.onExpire === 'dispose' && !d.dispose)
      err('V-35', `${path}/dispose`, 'onExpire: dispose requires dispose')
  }

  // V-31: Effects and Inputs naming a Ledger (params.ledger, optional params.station)
  const ledgerAt = (
    station: string,
    name: string,
  ): NonNullable<WorkflowSource['stations'][number]['ledgers']>[number] | undefined =>
    src.stations.find((s) => s.id === station)?.ledgers?.find((l) => l.name === name)
  for (const u of uses) {
    const prm = u.ref.params as { ledger?: unknown; name?: unknown; station?: unknown } | undefined
    // Effectors name the Ledger in `ledger`; the core Ledger Source in `name` (PH §2.13).
    const name = u.ref.plugin === LEDGER_SOURCE ? prm?.name : prm?.ledger
    if (typeof name !== 'string') continue
    const owner = typeof prm?.station === 'string' ? prm.station : u.station
    if (!owner) continue
    const l = ledgerAt(owner, name)
    if (!l) err('V-31', u.path, `Ledger "${name}" is not declared on station "${owner}"`, name)
    else if (
      u.slot === 'Effector' &&
      u.station &&
      u.station !== owner &&
      !l.writers.includes(u.station)
    ) {
      err(
        'V-31',
        u.path,
        `station "${u.station}" writes Ledger "${owner}/${name}" but is not in its writers`,
        u.station,
      )
    }
  }

  // V-36 Repeats
  src.repeats?.forEach((rp, i) => {
    const p = `/repeats/${i}`
    for (let k = 0; k + 1 < rp.body.length; k++) {
      if (!succ.get(rp.body[k])?.has(rp.body[k + 1]))
        err(
          'V-36',
          `${p}/body`,
          `Repeat body "${rp.body[k]}" → "${rp.body[k + 1]}" has no declared Transition`,
          rp.body[k],
        )
    }
    const inside = new Set(rp.body)
    const incoming = src.transitions.some(
      (t) => t.to === rp.body[0] && t.from !== '*' && !inside.has(t.from),
    )
    if (!incoming)
      err(
        'V-36',
        `${p}/body`,
        `Repeat entry "${rp.body[0]}" has no Transition from outside the body`,
        rp.body[0],
      )
    if (
      rp.progress &&
      !src.stations.some((s) => s.ledgers?.some((l) => l.name === rp.progress!.ledger))
    ) {
      err(
        'V-36',
        `${p}/progress/ledger`,
        `progress Ledger "${rp.progress.ledger}" is not declared`,
        rp.progress.ledger,
      )
    }
    for (const id of [...rp.body, rp.next])
      if (!stationIds.has(id)) err('V-36', p, `Repeat names unknown station "${id}"`, id)
  })

  // V-38, V-65, V-73 holdRelease targets
  const nonTerminal = src.stations.filter((s) => !terminal.has(s.id)).map((s) => s.id)
  ;(src.holdRelease?.targets ?? []).forEach((row, i) => {
    const p = `/holdRelease/targets/${i}`
    if (
      typeof row.target === 'object' &&
      (!stationIds.has(row.target.station) || terminal.has(row.target.station))
    ) {
      err(
        'V-38',
        `${p}/target`,
        `release target "${row.target.station}" must be a non-terminal station`,
        row.target.station,
      )
    }
    if (row.atStation !== undefined && !stationIds.has(row.atStation))
      err('V-65', `${p}/atStation`, `unknown station "${row.atStation}"`, row.atStation)
    if (row.effect !== undefined) {
      const holders = row.atStation
        ? src.stations.filter((s) => s.id === row.atStation)
        : src.stations
      if (!holders.some((s) => s.effects?.some((e) => e.name === row.effect)))
        err('V-65', `${p}/effect`, `Effect "${row.effect}" is not declared there`, row.effect)
    }
    if (row.target === 'sendbackTarget') {
      for (const st of row.atStation ? [row.atStation] : nonTerminal) {
        const s = src.stations.find((x) => x.id === st)
        if (!s) continue
        const targets = [
          ...(s.routing ?? [])
            .filter(
              (x) =>
                x.charge &&
                target(st, x.target) !== st &&
                (!row.counter || x.counter === row.counter),
            )
            .map((x) => x.target),
          ...src.transitions
            .filter(
              (t) =>
                t.from === st && t.charge && (!row.counter || t.charge.counter === row.counter),
            )
            .map((t) => t.to),
        ]
        for (const t of targets) {
          if (
            !r.transitions.some(
              (x) =>
                x.from === st &&
                x.signal === 'sendback' &&
                x.to === t &&
                (x.origin === 'routing' || x.origin === 'manualIntervention'),
            )
          ) {
            err(
              'V-73',
              p,
              `sendbackTarget from "${st}" to "${t}" has no generated sendback Transition`,
              t,
            )
          }
        }
      }
    }
  })

  // V-39 generated manual-intervention targets
  for (const t of r.transitions) {
    if (t.origin === 'manualIntervention' && terminal.has(t.to))
      err('V-39', '/manualIntervention', `manual intervention target "${t.to}" is terminal`, t.to)
  }

  // V-40 multiRepo
  if (src.multiRepo) {
    const m = src.multiRepo
    const findEffect = (name: string) =>
      r.stations.flatMap((s) => s.effects).find((e) => e.name === name)
    const created = findEffect(m.createdBy)
    if (!created || created.target !== 'internal' || created.onFail.default !== 'escalate') {
      err(
        'V-40',
        '/multiRepo/createdBy',
        `createdBy "${m.createdBy}" must name an internal Effect with onFail escalate`,
        m.createdBy,
      )
    }
    const repoSet = findEffect(m.repoSetBy)
    if (!repoSet || repoSet.target !== 'internal')
      err(
        'V-40',
        '/multiRepo/repoSetBy',
        `repoSetBy "${m.repoSetBy}" must name an internal Effect`,
        m.repoSetBy,
      )
    const leadRoles = new Set(
      src.stationRoles
        .filter((x) => x.traits.capabilities?.includes('planLead'))
        .map((x) => x.name),
    )
    if (!src.stations.some((s) => leadRoles.has(s.role)))
      err('V-40', '/multiRepo', 'no station carries the planLead capability')
    for (const k of ['memberEntry', 'mergedAt'] as const) {
      if (!stationIds.has(m[k]) || terminal.has(m[k]))
        err('V-40', `/multiRepo/${k}`, `${k} "${m[k]}" must be a non-terminal station`, m[k])
    }
    if (stationIds.has(m.memberEntry) && !reachableFrom(m.memberEntry, allSucc).has(m.mergedAt)) {
      err(
        'V-40',
        '/multiRepo/mergedAt',
        `mergedAt "${m.mergedAt}" is not reachable from memberEntry`,
        m.mergedAt,
      )
    }
    const me = src.stations.find((s) => s.id === m.memberEntry)
    if (me && leadRoles.has(me.role))
      err('V-40', '/multiRepo/memberEntry', 'memberEntry may not carry planLead', m.memberEntry)
    if (!stationIds.has(m.actions.reselectRepoSet.target))
      err(
        'V-40',
        '/multiRepo/actions/reselectRepoSet/target',
        'unknown station',
        m.actions.reselectRepoSet.target,
      )
  }

  // V-41, V-42, V-51
  if (src.ticket.kind === 'synthetic') {
    if (src.start.by !== 'human')
      err('V-41', '/start/by', 'a synthetic ticket workflow starts only by human')
    src.stationRoles.forEach((x, i) => {
      if (x.traits.ticketProjection !== undefined)
        err(
          'V-41',
          `/stationRoles/${i}/traits/ticketProjection`,
          'a synthetic ticket has no projection',
          x.name,
        )
    })
  }
  if (src.dispatchHold.toggle.accountRoles.length === 0)
    err('V-42', '/dispatchHold/toggle/accountRoles', 'dispatchHold accountRoles may not be empty')
  {
    const seen = new Set<string>()
    src.stationRoles.forEach((x, i) => {
      const t = x.traits.ticketProjection
      if (t === undefined) return
      if (seen.has(t))
        err(
          'V-51',
          `/stationRoles/${i}/traits/ticketProjection`,
          `ticketProjection "${t}" is not unique`,
          t,
        )
      seen.add(t)
    })
  }

  // V-44 (FF-19) and V-45 reachability
  for (const s of nonTerminal) {
    const reach = reachableFrom(s, allSucc)
    if (![...reach].some((x) => terminal.has(x)))
      err('V-44', `/stations/${sIdx.get(s)}`, `no path from "${s}" to a terminal station`, s)
  }
  if (
    !src.manualIntervention.kill &&
    !nonTerminal.every((s) =>
      [...reachableFrom(s, allSucc)].some((x) => terminal.get(x) === 'success'),
    )
  ) {
    err(
      'V-44',
      '/manualIntervention/kill',
      'without kill, every station must reach a terminal-success station',
    )
  }
  if (stationIds.has(src.start.entry)) {
    const reach = reachableFrom(src.start.entry, allSucc)
    for (const s of src.stations)
      if (!reach.has(s.id))
        err(
          'V-45',
          `/stations/${sIdx.get(s.id)}`,
          `station "${s.id}" is not reachable from start.entry`,
          s.id,
        )
  }

  // V-52 deprecated names
  const names: Array<[string, string]> = [
    ...src.stationRoles.map((x, i) => [x.name, `/stationRoles/${i}/name`] as [string, string]),
    ...src.signals.map((x, i) => [x.name, `/signals/${i}/name`] as [string, string]),
    ...effectsWithPath().map(({ e, path }) => [e.name, `${path}/name`] as [string, string]),
    ...src.stations.map((s, i) => [s.id, `/stations/${i}/id`] as [string, string]),
  ]
  for (const [n, p] of names)
    if (isDeprecated(n)) err('V-52', p, `"${n}" is a retired glossary name`, n)

  // V-62 late verdicts
  for (const u of uses) {
    if (u.ref.plugin !== 'core/source/late-verdicts') continue
    const prm = (u.ref.params ?? {}) as { station?: string; gate?: string }
    const st = prm.station ? r.stations.find((s) => s.id === prm.station) : undefined
    const g = st?.phases.flatMap((p) => p.gates).find((x) => x.id === prm.gate)
    if (!g || g.kind !== 'panel' || g.panel?.lateVerdicts !== 'keep') {
      err(
        'V-62',
        u.path,
        `late-verdicts must name a panel gate with lateVerdicts: keep (${prm.station}/${prm.gate})`,
        `${prm.station}/${prm.gate}`,
      )
    }
  }

  // V-64 config
  {
    const seen = new Set<string>()
    ;(src.config ?? []).forEach((c, i) => {
      if (seen.has(c.key)) err('V-64', `/config/${i}/key`, `duplicate config key "${c.key}"`, c.key)
      seen.add(c.key)
      if (typeof c.default !== c.type)
        err('V-64', `/config/${i}/default`, `default of "${c.key}" is not a ${c.type}`, c.key)
    })
  }

  // V-74 repository binding
  {
    const want = `repoBinding:${r.start.repoBinding}`
    const matched = src.start.admit.some(
      (x) => 'plugin' in x && tagsOf(ph, x.plugin).includes(want),
    )
    if (!matched) err('V-74', '/start/admit', `start.admit has no Rule tagged ${want}`, want)
    if (r.start.repoBinding === 'absent' && ctx.origin !== 'builtin') {
      err('V-74', '/start/repoBinding', 'repoBinding: absent only in a built-in source')
    }
  }

  return errs
}
