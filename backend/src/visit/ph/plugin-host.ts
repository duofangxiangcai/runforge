import { Logger } from '@nestjs/common'
import type { Pool } from 'pg'
import { errorMessage } from '../../core/util/error-message'
import {
  ALWAYS_PRODUCED,
  Catalogue,
  compileSchema,
  registeredPlugins,
  SLOT_CONTRACTS,
} from './catalogue'
import type { CatalogReason, CatalogueEntry, PhIssue } from './catalogue'
import {
  FindingContractError,
  type AnyPlugin,
  type CheckInput,
  type CheckPlugin,
  type CheckResult,
  type CompilerInput,
  type CompilerPlugin,
  type CompilerResult,
  type ComposerInput,
  type ComposerPlugin,
  type ComposerResult,
  type ConfirmResult,
  type DeriverInput,
  type DeriverPlugin,
  type DeriverResult,
  type EffectorPlugin,
  type EffectRequest,
  type EffectResult,
  type Evidence,
  type FactBag,
  type FactTypeDecl,
  type FactTypeName,
  type FactValue,
  type Failed,
  type Finding,
  type Fingerprint,
  type JsonValue,
  type LocatorInput,
  type LocatorPlugin,
  type LocatorResult,
  type PluginId,
  type PortName,
  type PortSet,
  type ReasonRef,
  type RulePlugin,
  type SlotName,
  type SourcePlugin,
  type SourceRequest,
  type SourceResult,
  type WritePortName,
} from './sdk'
import { isRecord } from '../../core/util/is-record'

// The host (PH §3, §9.1). Runs plugins as functions over pre-fetched, deep-frozen facts; maps throws
// and undeclared failures to config reasons; never calls a pure plugin on a failed fact; hands ports
// only to Source and Effector. Stateless at run time apart from the catalogue loaded at boot.

export type { PhIssue, CatalogReason, CatalogueEntry }

// Every failure the host returns names its catalogue row, so callers never parse reason strings.
export type HostFailed = Failed & { reasonRef: ReasonRef }
export type Hosted<T> = Exclude<T, Failed> | HostFailed
export type CheckOutcome =
  | Hosted<CheckResult>
  | { kind: 'notRun'; reason: 'threw'; detail: Evidence }
export type RuleOutcome =
  | { kind: 'value'; value: boolean }
  | { kind: 'failed'; fact: FactTypeName; reason: ReasonRef }
  | { kind: 'error'; reason: ReasonRef; detail: Evidence }

export interface CallerViews {
  artifactRead?: unknown
  ledgerRead?: unknown
  ledgerWrite?: unknown // ENG only: STO in-tx writer bound to the move transaction (internal Effects, ENG §5.1 step 5)
  runRead?: unknown // core pack only
}
export interface StationWiring {
  station: string
  sources: Array<{ input: string; plugin: PluginId; mode: 'preload' | 'onDemand' }>
  consumers: Array<{ at: string; plugin: PluginId; factsFrom: string[] }>
}

// WFR §5.17 RuleFacts, as PH needs it. `inputs` are the Input facts the caller pre-fetched, by type.
export interface RuleFacts {
  run: JsonValue
  hold?: JsonValue
  counters: JsonValue
  plan?: JsonValue
  action?: JsonValue
  config: JsonValue
  inputs?: Readonly<Partial<Record<FactTypeName, FactValue>>>
}

// Bound by EXT.ports (port handles) and HLT (alerts) from a @Global module that exports them; PH runs
// without them (unconfigured ports answer failed{unconfigured}; alerts are logged).
export const PH_PORTS = 'PH_PORTS'
export const PH_HEALTH = 'PH_HEALTH'

export type PortHandles = Partial<Record<PortName | WritePortName, unknown>>
export interface PhHealthSink {
  raise(subject: string, cause: string, evidence: Record<string, unknown>): Promise<unknown>
}

export class PhMissing extends Error {
  constructor(readonly id: string) {
    super(`plugin "${id}" is not in the catalogue`)
  }
}

const PH = 'core/plugin-host'
const ref = (name: string): ReasonRef => ({ element: PH, name })
const hostFailed = (name: string, detail: Evidence): HostFailed => ({
  kind: 'failed',
  reason: name,
  reasonRef: ref(name),
  detail,
})
const RAW_MAX = 8 * 1024
const evidenceOf = (err: unknown, message?: string): Evidence => ({
  message: message ?? errorMessage(err).split('\n')[0].slice(0, 300),
  raw: (err instanceof Error ? (err.stack ?? err.message) : String(err)).slice(0, RAW_MAX),
})

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value)
    if (value instanceof AbortSignal) return value
    Object.freeze(value)
    for (const v of Object.values(value)) deepFreeze(v, seen)
  }
  return value
}

// A fact bag holding exactly `declared`; a declared type the caller did not supply is 'absent'.
export function makeFactBag(
  values: Iterable<FactValue> | Readonly<Partial<Record<FactTypeName, FactValue>>>,
  declared?: readonly FactTypeName[],
): FactBag {
  const map = new Map<FactTypeName, FactValue[]>()
  const list: Iterable<FactValue> =
    Symbol.iterator in Object(values)
      ? (values as Iterable<FactValue>)
      : (Object.values(values) as FactValue[])
  for (const v of list) if (v) map.set(v.type, [...(map.get(v.type) ?? []), v])
  const types = declared ?? [...map.keys()]
  const bag = new Map<FactTypeName, readonly FactValue[]>()
  for (const t of types) {
    const vs = map.get(t) ?? [{ state: 'absent', type: t, why: 'not-supplied' } as FactValue]
    for (const v of vs) deepFreeze(v)
    bag.set(t, Object.freeze(vs))
  }
  return Object.freeze({
    get<T extends JsonValue = JsonValue>(type: FactTypeName): FactValue<T> {
      const v = bag.get(type)
      if (!v) throw new Error(`fact ${type} was not declared in factsIn`)
      return v[0] as FactValue<T>
    },
    all<T extends JsonValue = JsonValue>(type: FactTypeName): ReadonlyArray<FactValue<T>> {
      return (bag.get(type) ?? []) as ReadonlyArray<FactValue<T>>
    },
    types: () => Object.freeze([...bag.keys()]),
  })
}

function findingIssue(f: unknown): string | null {
  if (!isRecord(f)) return 'finding is not an object'
  if (typeof f.ref !== 'string' || !f.ref.startsWith('fr1:'))
    return 'finding not built with makeFinding'
  if (!f.fault) return 'finding without fault'
  if (!isRecord(f.reproduction)) return 'finding without reproduction'
  if (!['blocker', 'major', 'minor'].includes(f.severity as string))
    return 'finding severity invalid'
  return null
}

const failedShape = (o: Record<string, unknown>): string | null =>
  typeof o.reason === 'string' &&
  o.reason &&
  isRecord(o.detail) &&
  typeof o.detail.message === 'string'
    ? null
    : 'failed result needs reason and detail.message'

// §9.1 step 5 per slot: returns why the result violates the contract, or null.
function resultIssue(e: CatalogueEntry, out: unknown): string | null {
  if (!isRecord(out)) return `result is ${out === null ? 'null' : typeof out}`
  const m = e.plugin.manifest
  if (out.kind === 'failed') return failedShape(out)
  switch (m.slot) {
    case 'Source':
      if (out.kind === 'content') {
        if (out.value === undefined) return 'content without value'
        if (typeof out.bytes !== 'number') return 'content without bytes'
        if (out.bytes > m.maxBytes) return 'content over maxBytes must be failed cut'
        return null
      }
      if (out.kind === 'absent') return typeof out.why === 'string' ? null : 'absent without why'
      return out.kind === 'notApplicable' ? null : `unknown Source result kind ${String(out.kind)}`
    case 'Compiler':
      if (out.kind !== 'compiled') return `unknown Compiler result kind ${String(out.kind)}`
      if (!Array.isArray(out.artifacts) || !Array.isArray(out.refusals))
        return 'compiled needs artifacts and refusals'
      for (const a of out.artifacts as Array<{ type?: string }>) {
        if (!m.produces.some((p) => p.name === a.type))
          return `artifact type ${a.type} not in produces`
      }
      return null
    case 'Check': {
      if (out.kind === 'notRun') {
        return ['unparsable', 'undecided', 'not-implemented'].includes(out.reason as string) &&
          isRecord(out.detail)
          ? null
          : 'notRun reason must be unparsable | undecided | not-implemented with detail'
      }
      if (out.kind !== 'verdict') return `unknown Check result kind ${String(out.kind)}`
      if (
        typeof out.passed !== 'boolean' ||
        !Array.isArray(out.findings) ||
        !Array.isArray(out.facts)
      ) {
        return 'verdict needs passed, findings, facts'
      }
      for (const f of out.findings) {
        const why = findingIssue(f)
        if (why) return why
      }
      const findings = out.findings as Finding[]
      if (!out.passed && !findings.some((f) => f.severity !== 'minor')) {
        return 'a red verdict needs a blocker or major Finding with reproduction'
      }
      for (const fv of out.facts as FactValue[]) {
        if (!m.factsOut.some((d) => d.name === fv?.type)) return `fact ${fv?.type} not in factsOut`
      }
      return null
    }
    case 'Composer': {
      if (out.kind !== 'concluded' || !isRecord(out.conclusion))
        return 'Composer must return concluded'
      const c = out.conclusion
      if (typeof c.passed !== 'boolean' || !Array.isArray(c.reds) || !Array.isArray(c.advisory)) {
        return 'conclusion needs passed, reds, advisory'
      }
      return null
    }
    case 'Locator':
      if (out.kind === 'located') return Array.isArray(out.origins) ? null : 'located needs origins'
      if (out.kind === 'undeterminable')
        return typeof out.why === 'string' ? null : 'undeterminable needs why'
      return `unknown Locator result kind ${String(out.kind)}`
    case 'Effector':
      if (out.kind === 'done')
        return typeof out.externalRef === 'string' ? null : 'done needs externalRef'
      if (out.kind === 'unknown') return isRecord(out.detail) ? null : 'unknown needs detail'
      if (out.kind === 'expectMismatch')
        return typeof out.observed === 'string' ? null : 'expectMismatch needs observed'
      if (out.kind === 'refused') {
        if (out.reason !== undefined && !(m.refusalReasons ?? []).includes(out.reason as string)) {
          return `refusal reason ${String(out.reason)} not in refusalReasons`
        }
        return typeof out.message === 'string' ? null : 'refused needs message'
      }
      return `unknown Effector result kind ${String(out.kind)}`
    case 'Deriver': {
      if (out.kind === 'none') return null
      const sigs: Array<{ signal?: unknown; eventKey?: unknown }> =
        out.kind === 'signal'
          ? [out]
          : out.kind === 'signals' && Array.isArray(out.signals)
            ? out.signals
            : []
      if (out.kind !== 'signal' && out.kind !== 'signals')
        return `unknown Deriver result kind ${String(out.kind)}`
      if (sigs.length === 0) return 'signals must not be empty'
      const keys = new Set<string>()
      for (const s of sigs) {
        if (typeof s.signal !== 'string' || !m.signals.includes(s.signal))
          return `signal ${String(s.signal)} not declared`
        if (typeof s.eventKey !== 'string' || !s.eventKey.startsWith(`${s.signal}:`)) {
          return `eventKey must start with "${String(s.signal)}:"`
        }
        if (keys.has(s.eventKey)) return 'two equal eventKeys in one result'
        keys.add(s.eventKey)
      }
      return null
    }
    default:
      return null
  }
}

// Any method on an unconfigured port answers failed{unconfigured} without I/O (§2.12, K-031).
function unconfiguredPort(name: string): unknown {
  return new Proxy(
    {},
    {
      get: (_t, prop) =>
        prop === 'then'
          ? undefined
          : async () => ({
              kind: 'failed',
              reason: 'core/plugin-host:port-unconfigured',
              evidence: { message: `port ${name} is not configured` },
            }),
    },
  )
}

export class PluginHost {
  private readonly logger = new Logger('PluginHost')
  private catalogue: Catalogue | null = null

  constructor(
    private readonly ports: PortHandles = {},
    private readonly health: PhHealthSink | null = null,
  ) {}

  // ---- startup ----
  // Builds the catalogue from the registered plugins (refused ≠ [] ⇒ the caller fails the boot) and,
  // given a pool, mirrors it into plugin_catalogue / failure_reason / fact_type / slot_contract.
  async loadCatalogue(
    opts: {
      pool?: Pool | null
      imageTag?: string
      plugins?: ReturnType<typeof registeredPlugins>
    } = {},
  ): Promise<{ plugins: number; reasons: number; refused: PhIssue[] }> {
    const { catalogue, refused } = Catalogue.build(opts.plugins ?? registeredPlugins())
    const reasons =
      catalogue.coreReasonList().length + catalogue.all().reduce((n, e) => n + e.reasons.length, 0)
    if (refused.length > 0) {
      await this.alert('plugin-catalogue', 'catalogue-refused', { refused })
      return { plugins: catalogue.all().length, reasons, refused }
    }
    this.catalogue = catalogue
    if (opts.pool) await this.mirror(opts.pool, catalogue, opts.imageTag ?? 'dev')
    return { plugins: catalogue.all().length, reasons, refused }
  }

  private async mirror(pool: Pool, cat: Catalogue, imageTag: string): Promise<void> {
    const tx = await pool.connect()
    try {
      await tx.query('begin')
      for (const c of SLOT_CONTRACTS) {
        await tx.query(
          `insert into slot_contract (slot, major, status, owner, introduced_in) values ($1, $2, $3, $4, $5)
           on conflict (slot, major) do update set status = excluded.status, owner = excluded.owner`,
          [c.slot, c.major, c.status, c.owner, imageTag],
        )
      }
      for (const e of cat.all()) {
        await tx.query(
          `insert into plugin_catalogue (plugin_id, fingerprint, slot, contract_major, pack, owner, manifest,
             first_image, last_image) values ($1, $2, $3, $4, $5, $6, $7, $8, $8)
           on conflict (plugin_id, fingerprint) do update set last_image = excluded.last_image`,
          [
            e.id,
            e.fingerprint,
            e.slot,
            e.contractMajor,
            e.pack,
            e.owner,
            JSON.stringify(e.manifest),
            imageTag,
          ],
        )
        for (const r of e.reasons) await insertReason(tx, r, e.fingerprint)
      }
      for (const r of cat.coreReasonList()) await insertReason(tx, r, `core:${imageTag}`)
      for (const { decl, producer } of cat.factTypes()) {
        await tx.query(
          `insert into fact_type (name, producer, fingerprint, origin, schema) values ($1, $2, $3, $4, $5)
           on conflict (name, fingerprint) do nothing`,
          [
            decl.name,
            producer,
            this.fingerprint(producer),
            decl.origin,
            JSON.stringify(decl.schema),
          ],
        )
      }
      await tx.query('commit')
      tx.release()
    } catch (err) {
      await tx.query('rollback').catch(() => undefined)
      tx.release(err instanceof Error ? err : true)
      throw err
    }
  }

  private cat(): Catalogue {
    if (!this.catalogue) throw new Error('PluginHost: catalogue not loaded')
    return this.catalogue
  }

  private async alert(
    subject: string,
    cause: string,
    evidence: Record<string, unknown>,
  ): Promise<void> {
    this.logger.warn(`${subject} ${cause}: ${JSON.stringify(evidence).slice(0, 2000)}`)
    if (this.health) await this.health.raise(subject, cause, evidence).catch(() => undefined)
  }

  // ---- catalogue reads ----
  entry(id: PluginId): CatalogueEntry | null {
    return this.cat().entry(id)
  }

  fingerprint(id: PluginId): Fingerprint {
    const e = this.cat().entry(id)
    if (!e) throw new PhMissing(id)
    return e.fingerprint
  }

  reason(r: ReasonRef): CatalogReason | null {
    return this.cat().reason(r)
  }

  producerOf(fact: FactTypeName, stationSources?: readonly PluginId[]): PluginId | null {
    return this.cat().producerOf(fact, stationSources)
  }

  factType(name: FactTypeName): FactTypeDecl | null {
    return this.cat().factType(name)
  }

  census(): ReturnType<Catalogue['census']> {
    return this.cat().census()
  }

  // ---- publish-time validation (WFR) ----
  validateBinding(b: { slot: SlotName; plugin: PluginId; params: JsonValue }): PhIssue[] {
    const e = this.cat().entry(b.plugin)
    if (!e) return [{ code: 'plugin-missing', at: b.plugin, message: 'not in the catalogue' }]
    if (e.slot !== b.slot) {
      return [
        {
          code: 'slot-mismatch',
          at: b.plugin,
          message: `bound as ${b.slot}, catalogued as ${e.slot}`,
        },
      ]
    }
    const schema = e.plugin.manifest.paramsSchema
    if (schema) {
      const r = compileSchema(schema).safeParse(b.params)
      if (!r.success)
        return [{ code: 'params-invalid', at: b.plugin, message: r.error.message.slice(0, 500) }]
    }
    return []
  }

  // §9.6
  validateWiring(w: StationWiring): PhIssue[] {
    const issues: PhIssue[] = []
    const cat = this.cat()
    const sourceFacts = new Map<string, FactTypeName>() // input name → fact
    for (const s of w.sources) {
      const e = cat.entry(s.plugin)
      if (!e) {
        issues.push({ code: 'plugin-missing', at: `${w.station}/${s.input}`, message: s.plugin })
        continue
      }
      if (e.plugin.manifest.slot !== 'Source') {
        issues.push({
          code: 'slot-mismatch',
          at: `${w.station}/${s.input}`,
          message: `${s.plugin} is not a Source`,
        })
        continue
      }
      if (!e.plugin.manifest.modes.includes(s.mode)) {
        issues.push({
          code: 'mode-ambiguous',
          at: `${w.station}/${s.input}`,
          message: `${s.plugin} does not support mode ${s.mode}`,
        })
      }
      sourceFacts.set(s.input, e.plugin.manifest.produces.name)
    }
    const fromChecks = new Set<FactTypeName>()
    for (const c of w.consumers) {
      const at = `${w.station}/${c.at}`
      const e = cat.entry(c.plugin)
      if (!e) {
        issues.push({ code: 'plugin-missing', at, message: c.plugin })
        continue
      }
      const m = e.plugin.manifest
      const factsIn: FactTypeName[] = ('factsIn' in m ? m.factsIn : undefined) ?? []
      const inputs = c.factsFrom.length > 0 ? c.factsFrom : [...sourceFacts.keys()]
      const available = new Set<FactTypeName>([...ALWAYS_PRODUCED, ...fromChecks])
      for (const i of inputs) {
        const f = sourceFacts.get(i)
        if (f) available.add(f)
      }
      for (const f of factsIn) {
        if (!available.has(f))
          issues.push({
            code: 'fact-unwired',
            at,
            message: `${c.plugin} reads ${f}, nothing produces it`,
          })
        if (m.slot === 'Rule' && cat.factType(f)?.origin === 'agent') {
          issues.push({
            code: 'fact-from-agent-in-rule',
            at,
            message: `${c.plugin} reads agent-written ${f}`,
          })
        }
      }
      if (m.slot === 'Check') for (const d of m.factsOut) fromChecks.add(d.name)
    }
    return issues
  }

  // ---- invocation ----
  private resolve(id: PluginId): CatalogueEntry | HostFailed {
    const e = this.cat().entry(id)
    return e ?? hostFailed('plugin-missing', { message: `plugin ${id} is not in the catalogue` })
  }

  // §9.1 step 3: the first declared fact that failed, if any.
  private failedFact(
    e: CatalogueEntry,
    facts: FactBag,
  ): Extract<FactValue, { state: 'failed' }> | null {
    const m = e.plugin.manifest
    for (const t of ('factsIn' in m ? m.factsIn : undefined) ?? []) {
      for (const f of facts.all(t)) if (f.state === 'failed') return f
    }
    return null
  }

  private bagFor(e: CatalogueEntry, facts: FactBag): FactBag {
    const m = e.plugin.manifest
    const declared = ('factsIn' in m ? m.factsIn : undefined) ?? []
    const values: FactValue[] = []
    for (const t of declared) values.push(...facts.all(t)) // none supplied: the bag reports it 'absent'
    return makeFactBag(values, declared)
  }

  // §9.1 steps 5–6 for a returned value; undefined when it is fine.
  private checkReturned(e: CatalogueEntry, out: unknown): HostFailed | undefined {
    const why = resultIssue(e, out)
    if (why) return this.violation(e, why, out)
    const o = out as Record<string, unknown>
    if (o.kind === 'failed') {
      if (o.reason === 'port-unconfigured')
        return hostFailed('port-unconfigured', o.detail as Evidence)
      if (!e.reasons.some((r) => r.name === o.reason))
        return this.undeclared(e, `returned undeclared reason "${String(o.reason)}"`, out)
    }
    return undefined
  }

  private violation(e: CatalogueEntry, why: string, out: unknown): HostFailed {
    this.logger.warn(`${e.id} contract-violation: ${why}`)
    return {
      ...hostFailed('contract-violation', { message: `${e.id}: ${why}`, raw: safeRaw(out) }),
    }
  }

  private undeclared(e: CatalogueEntry, why: string, raw: unknown): HostFailed {
    void this.alert(`plugin:${e.id}`, 'undeclared-failure', { why })
    return hostFailed('undeclared', {
      message: `${e.id}: ${why}`,
      raw: raw instanceof Error ? evidenceOf(raw).raw : safeRaw(raw),
    })
  }

  private ownFailed(e: CatalogueEntry, out: Failed): HostFailed {
    return { ...out, reasonRef: { element: e.id, name: out.reason } }
  }

  private propagate(f: Extract<FactValue, { state: 'failed' }>): HostFailed {
    return { kind: 'failed', reason: f.reason.name, reasonRef: f.reason, detail: f.detail }
  }

  private portsFor(e: CatalogueEntry, views: CallerViews): PortSet {
    const m = e.plugin.manifest
    const wanted = m.slot === 'Source' || m.slot === 'Effector' ? m.ports : []
    const handles: Record<string, unknown> = {
      ...this.ports,
      ...(views.artifactRead !== undefined ? { 'artifact.read': views.artifactRead } : {}),
      ...(views.ledgerRead !== undefined ? { 'ledger.read': views.ledgerRead } : {}),
      ...(views.ledgerWrite !== undefined ? { 'ledger.write': views.ledgerWrite } : {}),
    }
    if (e.pack === 'core' && views.runRead !== undefined) handles['run.read'] = views.runRead
    if (e.pack !== 'core') delete handles['run.read']
    const set: Record<string, unknown> = {}
    for (const p of wanted) set[p] = handles[p] ?? unconfiguredPort(p)
    return Object.freeze(set)
  }

  async invokeSource(
    id: PluginId,
    req: SourceRequest,
    views: CallerViews = {},
  ): Promise<FactValue> {
    const e = this.resolve(id)
    const type =
      (e as CatalogueEntry).plugin?.manifest.slot === 'Source'
        ? ((e as CatalogueEntry).plugin as SourcePlugin).manifest.produces.name
        : ('core.unknown@1' as FactTypeName)
    const failedFact = (f: HostFailed, cut?: SourceResult & { cut?: unknown }): FactValue => {
      const row = this.reason(f.reasonRef)
      return {
        state: 'failed',
        type,
        reason: f.reasonRef,
        persistence: row?.persistence ?? 'permanent',
        failureClass: row?.failureClass ?? 'config',
        // OSS-DEBT: CutNote comes from plugin JSON; needs a runtime shape guard before narrowing to CutNote.
        ...(cut && isRecord(cut) && cut.cut ? { cut: cut.cut as never } : {}),
        detail: f.detail,
      }
    }
    if ('kind' in e) return failedFact(e)
    if (e.plugin.manifest.slot !== 'Source') {
      return failedFact(hostFailed('contract-violation', { message: `${id} is not a Source` }))
    }
    const plugin = e.plugin as SourcePlugin
    let out: SourceResult
    try {
      out = await plugin.read(deepFreeze(req), this.portsFor(e, views))
    } catch (err) {
      return failedFact(this.undeclared(e, 'threw', err))
    }
    const bad = this.checkReturned(e, out)
    if (bad) return failedFact(bad)
    if (out.kind === 'failed') {
      if (out.reason === 'cut' && !out.cut)
        return failedFact(this.violation(e, 'failed cut without CutNote', out))
      return failedFact(this.ownFailed(e, out), out)
    }
    if (out.kind === 'content') {
      const parsed = compileSchema(plugin.manifest.produces.schema).safeParse(out.value)
      if (!parsed.success) {
        return failedFact({
          ...hostFailed('content-invalid', {
            message: `${type} schema: ${parsed.error.message.slice(0, 300)}`,
          }),
          reasonRef: { element: id, name: 'content-invalid' },
        })
      }
      return deepFreeze({ state: 'content', type, value: out.value })
    }
    if (out.kind === 'absent') return { state: 'absent', type, why: out.why }
    return { state: 'notApplicable', type }
  }

  // Shared path for the synchronous slots (Compiler, Composer, Locator, Deriver).
  private invokePure<R>(
    id: PluginId,
    slot: SlotName,
    input: { facts: FactBag },
    call: (p: AnyPlugin, input: never) => R,
  ): Hosted<R> {
    const e = this.resolve(id)
    if ('kind' in e) return e
    if (e.slot !== slot) return this.violation(e, `bound as ${slot}`, null)
    const failed = this.failedFact(e, input.facts)
    if (failed) return this.propagate(failed)
    let out: R
    try {
      // OSS-DEBT: call() takes a never-typed input so each slot's plugin input can be passed through;
      // a typed dispatcher keyed by SlotName would remove this assertion.
      out = call(e.plugin, deepFreeze({ ...input, facts: this.bagFor(e, input.facts) }) as never)
    } catch (err) {
      if (err instanceof FindingContractError) return this.violation(e, err.message, null)
      return this.undeclared(e, 'threw', err)
    }
    const bad = this.checkReturned(e, out)
    if (bad) return bad
    const o = out as { kind: string }
    return (o.kind === 'failed' ? this.ownFailed(e, out as Failed) : out) as Hosted<R>
  }

  invokeCompiler(id: PluginId, input: CompilerInput): Hosted<CompilerResult> {
    return this.invokePure(id, 'Compiler', input, (p, i) => (p as CompilerPlugin).compile(i))
  }

  invokeComposer(id: PluginId, input: ComposerInput): Hosted<ComposerResult> {
    return this.invokePure(id, 'Composer', input, (p, i) => (p as ComposerPlugin).compose(i))
  }

  invokeLocator(id: PluginId, input: LocatorInput): Hosted<LocatorResult> {
    return this.invokePure(id, 'Locator', input, (p, i) => (p as LocatorPlugin).locate(i))
  }

  invokeDeriver(id: PluginId, input: DeriverInput): Hosted<DeriverResult> {
    return this.invokePure(id, 'Deriver', input, (p, i) => (p as DeriverPlugin).derive(i))
  }

  invokeCheck(id: PluginId, input: CheckInput): CheckOutcome {
    const e = this.resolve(id)
    if ('kind' in e) return e
    if (e.slot !== 'Check') return this.violation(e, 'bound as Check', null)
    const failed = this.failedFact(e, input.facts)
    if (failed) return this.propagate(failed)
    let out: CheckResult
    try {
      out = (e.plugin as CheckPlugin).evaluate(
        deepFreeze({ ...input, facts: this.bagFor(e, input.facts) }),
      )
    } catch (err) {
      if (err instanceof FindingContractError) return this.violation(e, err.message, null)
      return { kind: 'notRun', reason: 'threw', detail: evidenceOf(err) } // K-009, C3
    }
    const bad = this.checkReturned(e, out)
    if (bad) return bad
    return out.kind === 'failed' ? this.ownFailed(e, out) : out
  }

  evalRule(id: PluginId, facts: FactBag, params: JsonValue): RuleOutcome {
    const e = this.resolve(id)
    if ('kind' in e) return { kind: 'error', reason: e.reasonRef, detail: e.detail }
    if (e.slot !== 'Rule')
      return {
        kind: 'error',
        reason: ref('contract-violation'),
        detail: { message: `${id} is not a Rule` },
      }
    const failed = this.failedFact(e, facts)
    if (failed) return { kind: 'failed', fact: failed.type, reason: failed.reason }
    let value: unknown
    try {
      value = (e.plugin as RulePlugin).test(this.bagFor(e, facts), deepFreeze(params))
    } catch (err) {
      const f = this.undeclared(e, 'threw', err)
      return { kind: 'error', reason: f.reasonRef, detail: f.detail }
    }
    if (typeof value !== 'boolean') {
      const f = this.undeclared(e, `returned ${typeof value}, not boolean`, value)
      return { kind: 'error', reason: f.reasonRef, detail: f.detail }
    }
    return { kind: 'value', value }
  }

  // G-12: the core rule facts plus the pre-fetched Inputs; missing optional sections are notApplicable.
  ruleFactBag(rf: RuleFacts): FactBag {
    const section = (type: FactTypeName, v: JsonValue | undefined): FactValue =>
      v === undefined ? { state: 'notApplicable', type } : { state: 'content', type, value: v }
    const values: FactValue[] = [
      section('core.run@1', rf.run),
      section('core.hold@1', rf.hold),
      section('core.counters@1', rf.counters),
      section('core.plan@1', rf.plan),
      section('core.action@1', rf.action),
      section('core.config@1', rf.config),
      ...(Object.values(rf.inputs ?? {}).filter(Boolean) as FactValue[]),
    ]
    return makeFactBag(values)
  }

  async invokeEffector(
    id: PluginId,
    req: EffectRequest,
    views: CallerViews = {},
  ): Promise<Hosted<EffectResult>> {
    const e = this.resolve(id)
    if ('kind' in e) return e
    if (e.slot !== 'Effector') return this.violation(e, 'bound as Effector', null)
    let out: EffectResult
    try {
      out = await (e.plugin as EffectorPlugin).apply(deepFreeze(req), this.portsFor(e, views))
    } catch (err) {
      return this.undeclared(e, 'threw', err)
    }
    const bad = this.checkReturned(e, out)
    if (bad) return bad
    return out.kind === 'failed' ? this.ownFailed(e, out) : out
  }

  async confirmEffect(
    id: PluginId,
    req: EffectRequest,
    views: CallerViews = {},
  ): Promise<ConfirmResult> {
    const e = this.resolve(id)
    if ('kind' in e) return { kind: 'unreadable', detail: e.detail }
    const plugin = e.plugin as EffectorPlugin
    if (e.slot !== 'Effector' || !plugin.confirm) {
      return { kind: 'unreadable', detail: { message: `${id} has no confirm()` } }
    }
    try {
      const out = await plugin.confirm(deepFreeze(req), this.portsFor(e, views))
      if (isRecord(out) && ['applied', 'notApplied', 'unreadable'].includes(out.kind)) return out
      return {
        kind: 'unreadable',
        detail: { message: `${id}: confirm returned an invalid result`, raw: safeRaw(out) },
      }
    } catch (err) {
      return { kind: 'unreadable', detail: evidenceOf(err) }
    }
  }
}

function safeRaw(v: unknown): string | undefined {
  if (v === undefined) return undefined
  try {
    return JSON.stringify(v)?.slice(0, RAW_MAX)
  } catch {
    return String(v).slice(0, RAW_MAX)
  }
}

async function insertReason(
  tx: { query: (sql: string, params: unknown[]) => Promise<unknown> },
  r: CatalogReason,
  fingerprint: string,
): Promise<void> {
  await tx.query(
    `insert into failure_reason (element, fingerprint, name, persistence, failure_class, counter, awaits, standard, describe)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (element, fingerprint, name) do nothing`,
    [
      r.element,
      fingerprint,
      r.name,
      r.persistence,
      r.failureClass,
      r.counter,
      r.awaits ? JSON.stringify(r.awaits) : null,
      r.standard,
      r.describe,
    ],
  )
}
