import { registerPlugin } from './catalogue'
import type {
  ComposerPlugin,
  FactTypeName,
  Finding,
  FindingRef,
  JsonValue,
  LocatorPlugin,
  Origin,
  Red,
  RulePlugin,
  SourcePlugin,
  SourceResult,
} from './sdk'

// The business-neutral plugins PH itself implements (PH §2.13). They use the same contract as pack
// plugins and are catalogued the same way. Sources owned by VEX/JDG register in their components.

// EXT PortRead (EXT §2.1) → Source result, mapping port reasons onto the slot's standard reasons.
type PortRead =
  | { kind: 'content'; value: JsonValue }
  | { kind: 'absent'; why: string }
  | { kind: 'failed'; reason: string; evidence?: { message?: string } }

function fromPort(r: PortRead, maxBytes: number): SourceResult {
  if (r.kind === 'absent') return { kind: 'absent', why: r.why }
  if (r.kind === 'failed') {
    const message = r.evidence?.message ?? r.reason
    const name =
      r.reason === 'core/plugin-host:port-unconfigured'
        ? 'port-unconfigured'
        : r.reason === 'core/external:credential-rejected'
          ? 'port-auth'
          : r.reason === 'core/external:cut'
            ? 'cut'
            : r.reason === 'core/external:malformed'
              ? 'content-invalid'
              : 'port-transient'
    return name === 'cut'
      ? {
          kind: 'failed',
          reason: 'cut',
          detail: { message },
          cut: { what: 'port read', keptBytes: 0, totalBytes: null },
        }
      : { kind: 'failed', reason: name, detail: { message, raw: r.reason } }
  }
  const bytes = Buffer.byteLength(JSON.stringify(r.value) ?? '')
  if (bytes > maxBytes) {
    return {
      kind: 'failed',
      reason: 'cut',
      detail: { message: `content of ${bytes} bytes over ${maxBytes}` },
      cut: { what: 'whole value', keptBytes: 0, totalBytes: bytes },
    }
  }
  return { kind: 'content', value: r.value, bytes }
}

const param = (params: JsonValue, key: string): string | null => {
  const v = params && typeof params === 'object' && !Array.isArray(params) ? params[key] : undefined
  return typeof v === 'string' && v.length > 0 ? v : null
}

const OWNER = 'plugin-host'
const MIB = 1024 * 1024

// Port contract: ledger.read.read(name) → STO LedgerReadResult ({ kind: 'content', entries } | { kind: 'failed', reason, error }),
// the STO ledger read view PKD's Sources use too; the fact is { name, entries }.
export const LEDGER_SOURCE: SourcePlugin = registerPlugin({
  manifest: {
    id: 'core/source/ledger',
    slot: 'Source',
    contractMajor: 1,
    owner: OWNER,
    describe: 'Any declared Ledger, by name, through ledger.read',
    failureReasons: [],
    paramsSchema: {
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string', minLength: 1 } },
    },
    produces: {
      name: 'core.ledger@1',
      origin: 'harness',
      schema: {
        type: 'object',
        required: ['name', 'entries'],
        properties: { name: { type: 'string' }, entries: { type: 'array' } },
      },
    },
    modes: ['preload', 'onDemand'],
    ports: ['ledger.read'],
    maxBytes: MIB,
  },
  async read(req, ports) {
    const name = param(req.params, 'name')
    if (!name)
      return {
        kind: 'failed',
        reason: 'content-invalid',
        detail: { message: 'params.name missing' },
      }
    const port = ports['ledger.read'] as {
      read(
        name: string,
      ): Promise<
        { kind: 'content'; entries: unknown[] } | { kind: 'failed'; reason: string; error: string }
      >
    }
    const r = await port.read(name)
    if (r.kind === 'failed')
      return {
        kind: 'failed',
        reason: 'port-transient',
        detail: { message: r.error, raw: r.reason },
      }
    return fromPort({ kind: 'content', value: { name, entries: r.entries } as JsonValue }, MIB)
  },
})

// Port contract: usage.read.purposeAdmission(purpose) → PortRead<{ purpose, admitted }> (MGW view
// v_purpose_admission, read, never called).
export const PURPOSE_ADMISSION_SOURCE: SourcePlugin = registerPlugin({
  manifest: {
    id: 'core/source/purpose-admission',
    slot: 'Source',
    contractMajor: 1,
    owner: OWNER,
    describe: 'Whether the gateway admits a purpose (awaited by core/gateway:purpose-not-admitted)',
    failureReasons: [],
    paramsSchema: {
      type: 'object',
      required: ['purpose'],
      properties: { purpose: { type: 'string', minLength: 1 } },
    },
    produces: {
      name: 'core.purpose-admission@1',
      origin: 'harness',
      schema: {
        type: 'object',
        required: ['purpose', 'admitted'],
        properties: { purpose: { type: 'string' }, admitted: { type: 'boolean' } },
      },
    },
    modes: ['preload'],
    ports: ['usage.read'],
    maxBytes: 64 * 1024,
  },
  async read(req, ports) {
    const purpose = param(req.params, 'purpose')
    if (!purpose)
      return {
        kind: 'failed',
        reason: 'content-invalid',
        detail: { message: 'params.purpose missing' },
      }
    const port = ports['usage.read'] as { purposeAdmission(purpose: string): Promise<PortRead> }
    return fromPort(await port.purposeAdmission(purpose), 64 * 1024)
  },
})

const contentRule = (id: `core/rule/${string}`, fact: FactTypeName, describe: string): RulePlugin =>
  registerPlugin({
    manifest: {
      id,
      slot: 'Rule',
      contractMajor: 1,
      owner: OWNER,
      describe,
      failureReasons: [],
      factsIn: [fact],
    },
    test: (facts) => facts.get(fact).state === 'content',
  })

export const PROFILE_BOUND_RULE = contentRule(
  'core/rule/profile-bound',
  'core.runtime-profile@1',
  'True iff the runtime profile resolves (content)',
)
export const BRANCH_EXISTS_RULE = contentRule(
  'core/rule/branch-exists',
  'core.unit-branch@1',
  'True iff the Unit branch exists (content)',
)

export const PURPOSE_ADMITTED_RULE: RulePlugin = registerPlugin({
  manifest: {
    id: 'core/rule/purpose-admitted',
    slot: 'Rule',
    contractMajor: 1,
    owner: OWNER,
    describe: 'True iff core.purpose-admission@1 says admitted',
    failureReasons: [],
    factsIn: ['core.purpose-admission@1'],
  },
  test(facts) {
    const f = facts.get<{ admitted: boolean }>('core.purpose-admission@1')
    return f.state === 'content' && f.value.admitted === true
  },
})

export const ALL_GATING_COMPOSER: ComposerPlugin = registerPlugin({
  manifest: {
    id: 'core/composer/all-gating',
    slot: 'Composer',
    contractMajor: 1,
    owner: OWNER,
    describe: 'Passed iff no gating red',
    failureReasons: [],
    factsIn: [],
  },
  compose({ verdicts }) {
    const reds: Red[] = []
    const advisory: Finding[] = []
    const questions: Finding[] = []
    for (const v of verdicts) {
      for (const f of v.findings) {
        if (f.kind === 'question') questions.push(f)
        else if (v.force === 'advisory') advisory.push(f)
        else if (v.outcome === 'red')
          reds.push({ gateId: v.gateId, finding: f, unit: f.locus?.unit ?? null })
      }
    }
    return {
      kind: 'concluded',
      conclusion: {
        passed: reds.length === 0,
        reds,
        advisory,
        questions,
        demotions: [],
        flippedAttempts: [],
      },
    }
  },
})

// §2.7: author and the station's own layer → author; faults the station routes to self → self;
// environment → environment; another declared fault → upstream; anything else → undeterminable.
export const BY_FAULT_LOCATOR: LocatorPlugin = registerPlugin({
  manifest: {
    id: 'core/locator/by-fault',
    slot: 'Locator',
    contractMajor: 1,
    owner: OWNER,
    describe: 'Origin of each red from Finding.fault',
    failureReasons: [],
    factsIn: [],
  },
  locate({ reds, station, faults }) {
    const origins: Array<{ findingRef: FindingRef; origin: Origin }> = []
    const unknown: FindingRef[] = []
    for (const { finding } of reds) {
      const fault = finding.fault
      const origin: Origin | null =
        fault === 'author' || fault === station.layer
          ? { kind: 'author' }
          : station.selfFaults?.includes(fault)
            ? { kind: 'self' }
            : fault === 'environment'
              ? { kind: 'environment' }
              : faults.includes(fault)
                ? { kind: 'upstream', fault }
                : null
      if (origin) origins.push({ findingRef: finding.ref, origin })
      else unknown.push(finding.ref)
    }
    return unknown.length > 0
      ? {
          kind: 'undeterminable',
          why: 'fault not declared by the workflow version',
          findingRefs: unknown,
        }
      : { kind: 'located', origins }
  },
})
