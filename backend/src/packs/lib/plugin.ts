// Helpers every PKD plugin uses. Plugins take their manifest from the WFR-maintained catalogue
// transcription (packs/workflows/manifests.ts), so the plugin, the catalogue and the built-in
// WorkflowSources cannot drift apart. Only the PH plugin SDK is imported here (P1).
import { PACK_MANIFESTS } from '../workflows/manifests'
import {
  makeFinding,
  type CheckInput,
  type CheckResult,
  type FactBag,
  type FactTypeName,
  type FactValue,
  type Finding,
  type JsonValue,
  type Reproduction,
  type Severity,
  type SourceRequest,
  type SourceResult,
} from '../../visit/ph/sdk'

type ManifestBySlot = (typeof PACK_MANIFESTS)[number]

export function manifestOf<M extends ManifestBySlot>(id: string): M {
  const m = PACK_MANIFESTS.find((x) => x.id === id)
  if (!m) throw new Error(`no catalogue manifest for ${id} (packs/workflows/manifests.ts)`)
  return m as M
}

// ---------- params ----------
export const isObj = (v: unknown): v is Record<string, JsonValue> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
export const str = (params: JsonValue, key: string): string | null => {
  const v = isObj(params) ? params[key] : undefined
  return typeof v === 'string' && v.length > 0 ? v : null
}
export const numParam = (params: JsonValue, key: string): number | null => {
  const v = isObj(params) ? params[key] : undefined
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}
export const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []

// ---------- facts ----------
export function contentOf<T>(facts: FactBag, type: FactTypeName): T | null {
  const f = facts.get(type)
  return f.state === 'content' ? (f.value as unknown as T) : null
}
/** The content of the core.ledger@1 Input reading Ledger `name` (several Ledger Inputs share the type). */
export function ledgerFact<T>(facts: FactBag, name: string): T | null {
  for (const f of facts.all('core.ledger@1')) {
    if (
      f.state === 'content' &&
      isObj(f.value) &&
      (f.value.name === name || f.value.ledger === name)
    )
      return f.value as unknown as T
  }
  return null
}
export const fact = (type: FactTypeName, value: JsonValue): FactValue => ({
  state: 'content',
  type,
  value,
})

/** The body of an Artifact of `type`: the Check's own artifacts first, then a pkd.artifact@1 fact. */
export function artifactBody<T>(
  input: Pick<CheckInput, 'artifacts' | 'facts'>,
  type: string,
): T | null {
  const own = input.artifacts.find((a) => a.type === type)
  if (own) return own.body as unknown as T
  if (!input.facts.types().includes('pkd.artifact@1')) return null
  const f = contentOf<{ type?: string; body?: JsonValue }>(input.facts, 'pkd.artifact@1')
  return f && f.type === type && f.body !== undefined && f.body !== null
    ? (f.body as unknown as T)
    : null
}

// ---------- EXT PortRead → Source result ----------
export type PortRead<T = unknown> =
  | { kind: 'content'; value: T }
  | { kind: 'absent'; why: string }
  | { kind: 'failed'; reason: string; evidence?: { message?: string; error?: string } }

const MESSAGE = (r: Extract<PortRead, { kind: 'failed' }>): string =>
  r.evidence?.message ?? r.evidence?.error ?? r.reason

/** A failed port read mapped onto the Source slot's standard reasons (PH §2.10). */
export function portFailed(r: Extract<PortRead, { kind: 'failed' }>): SourceResult {
  const message = MESSAGE(r)
  switch (r.reason) {
    case 'core/plugin-host:port-unconfigured':
      return { kind: 'failed', reason: 'port-unconfigured', detail: { message, raw: r.reason } }
    case 'core/external:credential-rejected':
    case 'core/external:scope-rejected':
      return { kind: 'failed', reason: 'port-auth', detail: { message, raw: r.reason } }
    case 'core/external:cut':
      return {
        kind: 'failed',
        reason: 'cut',
        detail: { message },
        cut: { what: 'port read', keptBytes: 0, totalBytes: null },
      }
    case 'core/external:malformed':
    case 'core/external:not-found':
      return { kind: 'failed', reason: 'content-invalid', detail: { message, raw: r.reason } }
    default:
      return { kind: 'failed', reason: 'port-transient', detail: { message, raw: r.reason } }
  }
}

export function sized(value: JsonValue, maxBytes: number): SourceResult {
  const bytes = Buffer.byteLength(JSON.stringify(value) ?? '')
  if (bytes > maxBytes) {
    return {
      kind: 'failed',
      reason: 'cut',
      detail: { message: `content of ${bytes} bytes over ${maxBytes}` },
      cut: { what: 'whole value', keptBytes: 0, totalBytes: bytes },
    }
  }
  return { kind: 'content', value, bytes }
}

/** content → `map(value)` sized; absent → absent; failed → standard reason. */
export function fromPort<T>(
  r: PortRead<T>,
  maxBytes: number,
  map: (v: T) => JsonValue,
): SourceResult {
  if (r.kind === 'absent') return { kind: 'absent', why: r.why }
  if (r.kind === 'failed') return portFailed(r)
  return sized(map(r.value), maxBytes)
}

export const unconfigured = (what: string): SourceResult => ({
  kind: 'failed',
  reason: 'port-unconfigured',
  detail: { message: `port does not offer ${what}` },
})

/** The EXT CallContext a Source hands a port. */
export const callContext = (
  req: Pick<SourceRequest, 'meta' | 'visit' | 'deadline' | 'signal'>,
) => ({
  correlation: {
    runId: req.meta.runId ?? undefined,
    entryKey: req.visit?.entryKey ?? req.meta.entryKey ?? undefined,
    attemptId: req.meta.attemptId ?? undefined,
  },
  deadline: req.deadline,
  signal: req.signal,
})

// ---------- Findings and verdicts ----------
export interface RedSpec {
  category: string
  title: string
  detail?: string
  severity?: Severity
  path?: string
  unit?: string
  reproduction?: Reproduction
  kind?: 'question'
}

export function findingOf(source: string, fault: string, r: RedSpec): Finding {
  return makeFinding({
    source,
    fault,
    category: r.category,
    severity: r.severity ?? 'major',
    title: r.title,
    detail: r.detail ?? r.title,
    reproduction: r.reproduction ?? {
      kind: 'steps',
      steps: [`re-run ${source} on the same input`, r.title],
    },
    ...(r.path || r.unit
      ? { locus: { ...(r.path ? { path: r.path } : {}), ...(r.unit ? { unit: r.unit } : {}) } }
      : {}),
    ...(r.kind ? { kind: r.kind } : {}),
  })
}

/** A Check verdict: passed iff no red; every red carries a Finding of `fault`. */
export function verdict(
  source: string,
  fault: string,
  reds: RedSpec[],
  facts: FactValue[] = [],
  extra: {
    escalate?: { why: string }
    evidenceByBlob?: Record<string, JsonValue>
    advisory?: RedSpec[]
  } = {},
): CheckResult {
  const findings = reds.map((r) => findingOf(source, fault, r))
  const advisory = (extra.advisory ?? []).map((r) =>
    findingOf(source, fault, { severity: 'minor', ...r }),
  )
  return {
    kind: 'verdict',
    passed: reds.length === 0,
    findings: [...findings, ...advisory],
    facts,
    ...(extra.escalate ? { escalate: extra.escalate } : {}),
    ...(extra.evidenceByBlob ? { evidenceByBlob: extra.evidenceByBlob } : {}),
  }
}

/** One red sentence per entry (station 1's checkers speak whole sentences). */
export const sentences = (
  category: string,
  list: readonly string[],
  extra: Partial<RedSpec> = {},
): RedSpec[] =>
  list.map((s) => ({
    category: `${category}:${s.split(':')[0].slice(0, 80)}`,
    title: s.slice(0, 200),
    detail: s,
    ...extra,
  }))

/** Check@1 carries no params in its input; JDG passes the gate's declared params as `params`. */
export const checkParams = (input: CheckInput): JsonValue =>
  (input as CheckInput & { params?: JsonValue }).params ?? null
