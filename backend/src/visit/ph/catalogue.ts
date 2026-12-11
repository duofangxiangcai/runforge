import { z } from 'zod'
import {
  CORE_REASONS,
  EFFECT_RETRY_ROWS,
  STANDARD_REASONS,
  type CoreReasonDecl,
} from './core-reasons'
import { pluginFingerprint } from './fingerprint'
import {
  COUNTER_EVENTS,
  SLOT_NAMES,
  type AnyPlugin,
  type CounterEvent,
  type ElementId,
  type FactTypeDecl,
  type FactTypeName,
  type FailureReasonDecl,
  type Fingerprint,
  type JsonSchema,
  type JsonValue,
  type PackName,
  type PluginId,
  type ReasonRef,
  type SlotContract,
  type SlotName,
} from './sdk'

// Plugin registry and catalogue (PH §1.2–1.3, §3, §9.2). Packs register their plugins at module top
// level (`registerPlugin`), like schema units; PluginHost.loadCatalogue builds the catalogue from
// them once at boot. Building is pure, so selfchecks run it without Nest or a database.

export type PhIssue = {
  code:
    | 'plugin-missing'
    | 'slot-mismatch'
    | 'major-not-live'
    | 'params-invalid'
    | 'fact-unwired'
    | 'fact-from-agent-in-rule'
    | 'mode-ambiguous'
    | 'reason-inconsistent'
  at: string
  message: string
}

export interface CatalogReason extends FailureReasonDecl {
  element: ElementId
  visibleToNext: boolean // class === 'agent'
  standard: boolean // added by PH (§2.10)
  outOfVisit: boolean
}
export interface CatalogueEntry {
  id: PluginId
  slot: SlotName
  contractMajor: number
  fingerprint: Fingerprint
  pack: PackName
  owner: string
  manifest: JsonValue
  reasons: CatalogReason[]
  plugin: AnyPlugin
}

// Today every slot has exactly one live major, owner null (§2.11).
export const SLOT_CONTRACTS: readonly SlotContract[] = SLOT_NAMES.map((slot) => ({
  slot,
  major: 1,
  status: 'live',
  owner: null,
}))

// Core rule facts (§2.10, G-12) and the PH clock fact: produced on every station.
export const CORE_RULE_FACTS: readonly FactTypeName[] = [
  'core.run@1',
  'core.hold@1',
  'core.counters@1',
  'core.plan@1',
  'core.action@1',
  'core.config@1',
]
export const ALWAYS_PRODUCED: ReadonlySet<FactTypeName> = new Set([
  ...CORE_RULE_FACTS,
  'core.clock@1',
])

const registered = new Map<string, { plugin: AnyPlugin; deps: readonly string[] }>()

export function registerPlugin<P extends AnyPlugin>(plugin: P, opts: { deps?: string[] } = {}): P {
  const id = plugin.manifest.id
  if (registered.has(id)) throw new Error(`plugin "${id}" registered twice`)
  registered.set(id, { plugin, deps: opts.deps ?? [] })
  return plugin
}

export function registeredPlugins(): Array<{ plugin: AnyPlugin; deps: readonly string[] }> {
  return [...registered.values()]
}

const ID =
  /^([a-z][a-z0-9-]*)\/(source|compiler|check|rule|composer|locator|effector|deriver)\/[a-z0-9][a-z0-9-]*$/

const AUTHOR_EVENTS = new Set<CounterEvent>([
  'agent-failure',
  'escalation',
  'clarification',
  'budget-kill',
])
const INFRA_EVENTS = new Set<CounterEvent>([
  'infra-retry',
  'pressure-requeue',
  'takeover',
  'input-read',
])

const SCHEMA_CACHE = new WeakMap<object, z.ZodType>()
export function compileSchema(schema: JsonSchema): z.ZodType {
  let s = SCHEMA_CACHE.get(schema)
  if (!s) {
    s = z.fromJSONSchema(schema as never, { defaultTarget: 'draft-2020-12' })
    SCHEMA_CACHE.set(schema, s)
  }
  return s
}

// §9.2. Returns null when consistent, else why not.
export function reasonInconsistency(
  r: FailureReasonDecl,
  ctx: { element: string; slot: SlotName | null; outOfVisit: boolean },
): string | null {
  if (r.counter !== null && !(COUNTER_EVENTS as readonly string[]).includes(r.counter)) {
    return `unknown counter "${r.counter}"`
  }
  if (r.failureClass === 'infra-resumable') {
    if (r.persistence !== 'permanent') return 'infra-resumable must be permanent'
    if (r.counter !== null) return 'infra-resumable carries no counter'
    if (!r.awaits) return 'infra-resumable requires awaits'
    return null
  }
  if (r.awaits) return 'awaits only on infra-resumable'
  switch (r.failureClass) {
    case 'agent':
      if (r.persistence !== 'permanent') return 'agent must be permanent'
      if (!r.counter || !AUTHOR_EVENTS.has(r.counter)) return 'agent needs an author-loop counter'
      return null
    case 'config':
      if (r.persistence !== 'permanent') return 'config must be permanent'
      if (r.counter !== null) return 'config carries no counter'
      return null
    case 'infra': {
      if (r.persistence !== 'transient') return 'infra must be transient'
      const c = r.counter
      if (c === null) return ctx.outOfVisit ? null : 'infra counter may be null only out of Visit'
      if (INFRA_EVENTS.has(c)) return null
      if (
        c === 'effect-retry' &&
        (ctx.slot === 'Effector' || EFFECT_RETRY_ROWS.has(`${ctx.element}:${r.name}`))
      ) {
        return null
      }
      if (c === 'lane-no-verdict' && ctx.element === 'core/panel') return null
      return `counter "${c}" not allowed on infra here`
    }
  }
  return `unknown class "${String(r.failureClass)}"`
}

export class Catalogue {
  private readonly entries = new Map<string, CatalogueEntry>()
  private readonly coreReasons = new Map<string, CatalogReason>()
  private readonly facts = new Map<string, { decl: FactTypeDecl; producer: PluginId }>()

  private constructor() {}

  static build(
    plugins: ReadonlyArray<{ plugin: AnyPlugin; deps: readonly string[] }>,
    core: Record<string, CoreReasonDecl[]> = CORE_REASONS,
  ): { catalogue: Catalogue; refused: PhIssue[] } {
    const cat = new Catalogue()
    const refused: PhIssue[] = []
    const refuse = (code: PhIssue['code'], at: string, message: string): void => {
      refused.push({ code, at, message })
    }

    // I9: at most two live majors per slot.
    for (const slot of SLOT_NAMES) {
      const live = SLOT_CONTRACTS.filter((c) => c.slot === slot && c.status === 'live').length
      if (live > 2) refuse('major-not-live', slot, `slot ${slot} has ${live} live majors`)
    }

    for (const [element, list] of Object.entries(core)) {
      const names = new Set<string>()
      for (const r of list) {
        if (names.has(r.name))
          refuse('reason-inconsistent', `${element}:${r.name}`, 'duplicate reason name')
        names.add(r.name)
        const why = reasonInconsistency(r, { element, slot: null, outOfVisit: !!r.outOfVisit })
        if (why) refuse('reason-inconsistent', `${element}:${r.name}`, why)
        cat.coreReasons.set(`${element}:${r.name}`, toCatalog(r, element as ElementId, false))
      }
    }

    for (const { plugin, deps } of plugins) {
      const m = plugin.manifest
      const at = String(m.id)
      const idMatch = ID.exec(m.id)
      if (!idMatch) {
        refuse('slot-mismatch', at, 'plugin id must be <pack>/<slot>/<name>')
        continue
      }
      if (idMatch[2] !== m.slot.toLowerCase()) {
        refuse('slot-mismatch', at, `id names slot ${idMatch[2]}, manifest says ${m.slot}`)
        continue
      }
      if (!SLOT_CONTRACTS.some((c) => c.slot === m.slot && c.major === m.contractMajor)) {
        refuse('major-not-live', at, `${m.slot}@${m.contractMajor} is not a live contract`)
        continue
      }
      const slotIssue = slotManifestIssue(plugin)
      if (slotIssue) {
        refuse(slotIssue.code, at, slotIssue.message)
        continue
      }
      if (m.paramsSchema) {
        try {
          compileSchema(m.paramsSchema)
        } catch (err) {
          refuse('params-invalid', at, `paramsSchema does not compile: ${(err as Error).message}`)
          continue
        }
      }
      const standard = STANDARD_REASONS[m.slot] ?? []
      const reasons: CatalogReason[] = []
      const names = new Set<string>()
      const outOfVisitSlot = m.slot === 'Deriver' // Derivers run only in the sweep (§9.2)
      let bad = false
      for (const r of [...m.failureReasons, ...standard]) {
        const isStandard = standard.includes(r as CoreReasonDecl)
        if (names.has(r.name)) {
          refuse(
            'reason-inconsistent',
            `${at}:${r.name}`,
            'reason name declared twice (or shadows a standard reason)',
          )
          bad = true
        }
        names.add(r.name)
        const oov = outOfVisitSlot || !!(r as CoreReasonDecl).outOfVisit
        const why = reasonInconsistency(r, { element: at, slot: m.slot, outOfVisit: oov })
        if (why) {
          refuse('reason-inconsistent', `${at}:${r.name}`, why)
          bad = true
        }
        reasons.push({ ...toCatalog(r, m.id, isStandard), outOfVisit: oov })
      }
      if (bad) continue
      const fingerprint = pluginFingerprint(plugin, deps)
      cat.entries.set(m.id, {
        id: m.id,
        slot: m.slot,
        contractMajor: m.contractMajor,
        fingerprint,
        pack: idMatch[1],
        owner: m.owner,
        manifest: JSON.parse(JSON.stringify(m)) as JsonValue,
        reasons,
        plugin,
      })
      const produced: FactTypeDecl[] =
        m.slot === 'Source' ? [m.produces] : m.slot === 'Check' ? m.factsOut : []
      for (const f of produced) {
        // Several plugins may produce one type (station Inputs choose); the default producer kept here
        // prefers a Source over a Check, and the core pack over other packs.
        const prev = cat.facts.get(f.name)
        const prevIsSource = prev && cat.entries.get(prev.producer)?.slot === 'Source'
        if (prev && !(m.slot === 'Source' && (!prevIsSource || m.id.startsWith('core/')))) continue
        try {
          compileSchema(f.schema)
        } catch (err) {
          refuse(
            'params-invalid',
            `${at}:${f.name}`,
            `fact schema does not compile: ${(err as Error).message}`,
          )
        }
        cat.facts.set(f.name, { decl: f, producer: m.id })
      }
    }

    // §9.6 (4): every awaited fact has a producing Source and its Rule exists.
    const allReasons = [
      ...cat.coreReasons.values(),
      ...[...cat.entries.values()].flatMap((e) => e.reasons),
    ]
    for (const r of allReasons) {
      if (!r.awaits) continue
      const at = `${r.element}:${r.name}`
      const producer = cat.facts.get(r.awaits.fact)?.producer
      if (!producer || cat.entries.get(producer)?.slot !== 'Source') {
        refuse('fact-unwired', at, `no Source produces awaited fact ${r.awaits.fact}`)
      }
      if (cat.entries.get(r.awaits.rule)?.slot !== 'Rule') {
        refuse('fact-unwired', at, `awaits rule ${r.awaits.rule} is not a catalogued Rule`)
      }
    }
    return { catalogue: cat, refused }
  }

  entry(id: PluginId): CatalogueEntry | null {
    return this.entries.get(id) ?? null
  }

  all(): CatalogueEntry[] {
    return [...this.entries.values()]
  }

  reason(ref: ReasonRef): CatalogReason | null {
    if (ref.element.startsWith('core/') && this.coreReasons.has(`${ref.element}:${ref.name}`)) {
      return this.coreReasons.get(`${ref.element}:${ref.name}`) ?? null
    }
    return this.entries.get(ref.element)?.reasons.find((r) => r.name === ref.name) ?? null
  }

  coreReasonList(): CatalogReason[] {
    return [...this.coreReasons.values()]
  }

  factType(name: FactTypeName): FactTypeDecl | null {
    return this.facts.get(name)?.decl ?? null
  }

  factTypes(): Array<{ decl: FactTypeDecl; producer: PluginId }> {
    return [...this.facts.values()]
  }

  // The station's Input Source for this fact when given, else the catalogued (core-first) producer.
  producerOf(fact: FactTypeName, stationSources: readonly PluginId[] = []): PluginId | null {
    for (const id of stationSources) {
      const e = this.entries.get(id)
      if (e?.plugin.manifest.slot === 'Source' && e.plugin.manifest.produces.name === fact)
        return id
    }
    const p = this.facts.get(fact)?.producer
    return p && this.entries.get(p)?.slot === 'Source' ? p : null
  }

  census(): Array<{ slot: SlotName; major: number; plugins: number; owner: string | null }> {
    return SLOT_CONTRACTS.map((c) => ({
      slot: c.slot,
      major: c.major,
      owner: c.owner,
      plugins: this.all().filter((e) => e.slot === c.slot && e.contractMajor === c.major).length,
    }))
  }
}

function toCatalog(r: FailureReasonDecl, element: ElementId, standard: boolean): CatalogReason {
  const { outOfVisit, ...decl } = r as CoreReasonDecl
  return {
    ...decl,
    element,
    visibleToNext: r.failureClass === 'agent',
    standard,
    outOfVisit: !!outOfVisit,
  }
}

function slotManifestIssue(p: AnyPlugin): { code: PhIssue['code']; message: string } | null {
  const m = p.manifest
  switch (m.slot) {
    case 'Source':
      if (m.modes.length === 0)
        return { code: 'mode-ambiguous', message: 'Source declares no mode' }
      if (!(m.maxBytes > 0))
        return { code: 'params-invalid', message: 'Source maxBytes must be > 0' }
      return null
    case 'Check': {
      const ws = m.runsIn.includes('workspace')
      if (ws !== !!m.command) {
        return {
          code: 'params-invalid',
          message: 'Check command is required iff runsIn includes workspace',
        }
      }
      return null
    }
    case 'Rule':
      if (m.failureReasons.length > 0) {
        return { code: 'reason-inconsistent', message: 'a Rule declares no failure reasons' }
      }
      return null
    case 'Effector':
      if (m.confirm && typeof (p as { confirm?: unknown }).confirm !== 'function') {
        return {
          code: 'slot-mismatch',
          message: 'manifest.confirm is true but confirm() is missing',
        }
      }
      return null
    default:
      return null
  }
}
