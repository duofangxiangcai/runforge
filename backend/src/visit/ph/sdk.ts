// The plugin contract (PH.md §2) — what a pack (PKD, PKT, core) implements. This file is the
// `@workbench/plugin-sdk` of the design: a business plugin imports only this module plus allow-listed
// pure libraries (P1). No store/DB/PH handle appears in any signature (P4); only Source and
// Effector are async and receive a PortSet (P3). Every slot is at contract major 1.
import { canonicalJson } from '../../core/util/canonical-json'
import { sha256Hex } from '../../core/util/sha256'

// ---------- identities ----------
export const SLOT_NAMES = [
  'Source',
  'Compiler',
  'Check',
  'Rule',
  'Composer',
  'Locator',
  'Effector',
  'Deriver',
] as const
export type SlotName = (typeof SLOT_NAMES)[number]
export type PackName = 'core' | 'pkd' | 'pkt' | (string & {})
export type PluginId = `${PackName}/${Lowercase<SlotName>}/${string}`
export type Fingerprint = `fp1:${string}`
export type Iso = string
export type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue }
export type JsonSchema = { [k: string]: JsonValue }

// ---------- counters and failure declarations ----------
export const COUNTER_EVENTS = [
  'agent-failure',
  'downstream-sendback',
  'readiness-sendback',
  'escalation',
  'panel-round',
  'clarification',
  'lane-no-verdict',
  'budget-kill',
  'inner-revision',
  'infra-retry',
  'pressure-requeue',
  'takeover',
  'input-read',
  'effect-retry',
] as const
export type CounterEvent = (typeof COUNTER_EVENTS)[number]

export type Persistence = 'transient' | 'permanent'
export type FailureClassName = 'agent' | 'infra' | 'infra-resumable' | 'config'

export interface FailureReasonDecl {
  name: string
  persistence: Persistence
  failureClass: FailureClassName
  counter: CounterEvent | null
  awaits?: AwaitedFact
  outageSubjects?: OutageSubjectKind[]
  describe: string
}
export type OutageSubjectKind =
  | 'database'
  | 'cluster'
  | 'backend'
  | 'gitlab-git'
  | 'registry'
  | 'provider'
export interface AwaitedFact {
  fact: FactTypeName
  rule: PluginId
  describe: string
  request?: AwaitedRequest
}
export interface AwaitedRequest {
  source: PluginId
  repo: string
  ref: SourceRequest['ref']
  unit: string | null
  params: JsonValue
}
export type ElementId = PluginId | `core/${string}`
export interface ReasonRef {
  element: ElementId
  name: string
}

export interface Failed {
  kind: 'failed'
  reason: string
  detail: Evidence
}
export interface Evidence {
  message: string
  raw?: string
  data?: JsonValue
}

// ---------- facts ----------
export type FactTypeName = `${PackName}.${string}@${number}`
export interface FactTypeDecl {
  name: FactTypeName
  schema: JsonSchema
  origin: 'external' | 'harness' | 'agent'
}
export type FactValue<T extends JsonValue = JsonValue> =
  | { state: 'content'; type: FactTypeName; value: T }
  | { state: 'absent'; type: FactTypeName; why: string }
  | { state: 'notApplicable'; type: FactTypeName }
  | {
      state: 'failed'
      type: FactTypeName
      reason: ReasonRef
      persistence: Persistence
      failureClass: FailureClassName
      cut?: CutNote
      detail: Evidence
    }
export interface FactBag {
  get<T extends JsonValue = JsonValue>(type: FactTypeName): FactValue<T> // the first value of the type
  // Every value of the type, in Input order: several Inputs may produce one type (two Ledgers read as
  // core.ledger@1). Empty for a type the plugin did not declare. Additive (D-06).
  all<T extends JsonValue = JsonValue>(type: FactTypeName): ReadonlyArray<FactValue<T>>
  types(): readonly FactTypeName[]
}
export interface CutNote {
  what: string
  keptBytes: number
  totalBytes: number | null
}

// ---------- Findings ----------
export type Severity = 'blocker' | 'major' | 'minor'
export type FaultName = string
export type FindingRef = `fr1:${string}`
export type Reproduction =
  | { kind: 'command'; command: string[]; ref: string; expect: string }
  | { kind: 'citation'; artifact: string; path: string; lines?: [number, number]; quote: string }
  | { kind: 'steps'; steps: string[] }
export interface Finding {
  ref: FindingRef
  severity: Severity
  source: string
  fault: FaultName
  reproduction: Reproduction
  title: string
  detail: string
  locus?: { path?: string; symbol?: string; unit?: string }
  kind?: 'question'
}

// Canonical JSON (keys sorted, no whitespace): Finding refs and fingerprints. One implementation in core/util.
export { canonicalJson }

export class FindingContractError extends Error {}

function reproductionPresent(r: Reproduction | undefined): boolean {
  if (!r) return false
  if (r.kind === 'command') return r.command.length > 0
  if (r.kind === 'citation') return r.quote.length > 0 && r.path.length > 0
  if (r.kind === 'steps') return r.steps.length > 0
  return false
}

// PH §9.4. The only way to build a Finding; a missing fault or reproduction throws, which the
// invocation wrapper maps to core/plugin-host:contract-violation (I7).
export function makeFinding(f: Omit<Finding, 'ref'> & { category: string }): Finding {
  if (!f.fault) throw new FindingContractError('Finding without fault')
  if (!reproductionPresent(f.reproduction))
    throw new FindingContractError('Finding without reproduction')
  if (!f.source || !f.category) throw new FindingContractError('Finding without source or category')
  const ref = `fr1:${sha256Hex(
    canonicalJson({
      source: f.source,
      category: f.category,
      path: f.locus?.path ?? null,
      symbol: f.locus?.symbol ?? null,
      unit: f.locus?.unit ?? null,
    }),
  ).slice(0, 32)}` as FindingRef
  const { category: _category, ...rest } = f
  return { ref, ...rest }
}

// ---------- common manifest ----------
export interface ManifestBase<S extends SlotName> {
  id: PluginId
  slot: S
  contractMajor: number
  owner: string
  describe: string
  failureReasons: FailureReasonDecl[]
  paramsSchema?: JsonSchema
}
export interface InvocationMeta {
  runId: string | null
  entryKey: string | null
  attemptId: string | null
  correlationId: string
  now: Iso
}

// ---------- Source@1 ----------
export type PortName =
  | 'gitHost.read'
  | 'ticket.read'
  | 'deployObservation.read'
  | 'wiki.read'
  | 'configRepo.read'
  | 'artifact.read'
  | 'ledger.read'
  | 'usage.read'
  | 'ciCause.read'
  | 'run.read'
export interface SourceManifest extends ManifestBase<'Source'> {
  produces: FactTypeDecl
  modes: Array<'preload' | 'onDemand'>
  ports: PortName[]
  maxBytes: number
}
export interface SourceRequest {
  meta: InvocationMeta
  run: { id: string; ticket: { system: string; key: string }; repo: string; planId: string | null }
  visit: { entryKey: string; station: string; n: number; reentry: boolean } | null
  unit: string | null
  ref: { kind: 'change' | 'mergeBase' | 'merged'; sha: string | null }
  params: JsonValue
  deadline: Iso
  signal: AbortSignal
}
export type SourceResult =
  | { kind: 'content'; value: JsonValue; bytes: number }
  | { kind: 'absent'; why: string }
  | { kind: 'notApplicable' }
  | (Failed & { cut?: CutNote })
export interface SourcePlugin {
  manifest: SourceManifest
  read(req: SourceRequest, ports: PortSet): Promise<SourceResult>
}

// ---------- Compiler@1 ----------
export type ArtifactTypeName = `${PackName}.${string}@${number}`
export interface ArtifactTypeDecl {
  name: ArtifactTypeName
  schema: JsonSchema
}
export interface DeliverableView {
  files: ReadonlyMap<string, Uint8Array>
  tree: { hash: string }
  resultJson: JsonValue
}
export interface CompilerManifest extends ManifestBase<'Compiler'> {
  reads: string[]
  maxInputBytes: number
  produces: ArtifactTypeDecl[]
  factsIn?: FactTypeName[] // optional (D-06 additive): facts the Compiler reads, e.g. a command run or Source facts
}
export interface ArtifactDraft {
  type: ArtifactTypeName
  body: JsonValue
  files?: string[]
}
export interface Refusal {
  entry: string
  reason: string
}
export type CompilerResult =
  | { kind: 'compiled'; artifacts: ArtifactDraft[]; refusals: Refusal[] }
  | Failed
export interface CompilerInput {
  meta: InvocationMeta
  deliverable: DeliverableView
  facts: FactBag
}
export interface CompilerPlugin {
  manifest: CompilerManifest
  compile(input: CompilerInput): CompilerResult
}

// ---------- Check@1 ----------
export type TreeScope = 'whole' | 'code-no-ci' | 'none'
export interface CheckManifest extends ManifestBase<'Check'> {
  runsIn: Array<'backend' | 'workspace'>
  command?: { profileKey: string; outputs: string[]; timeoutS: number; configFrom: 'target-ref' }
  evidence: 'evidence' | 'opinion'
  factsIn: FactTypeName[]
  factsOut: FactTypeDecl[]
  incremental?: { by: 'blob' }
}
export interface CheckInput {
  meta: InvocationMeta
  artifacts: ReadonlyArray<{
    type: ArtifactTypeName
    version: number
    hash: string
    body: JsonValue
  }>
  facts: FactBag
  tree: { hash: string; scope: TreeScope }
  incremental?: { changedBlobs: ReadonlySet<string>; priorEvidence: ReadonlyMap<string, JsonValue> }
}
export type NotRunReturn = 'unparsable' | 'undecided' | 'not-implemented'
export type CheckResult =
  | {
      kind: 'verdict'
      passed: boolean
      findings: Finding[]
      facts: FactValue[]
      escalate?: { why: string }
      evidenceByBlob?: Record<string, JsonValue>
    }
  | { kind: 'notRun'; reason: NotRunReturn; detail: Evidence }
  | Failed
export interface CheckPlugin {
  manifest: CheckManifest
  evaluate(input: CheckInput): CheckResult
}

// ---------- Rule@1 ----------
export interface RuleManifest extends ManifestBase<'Rule'> {
  factsIn: FactTypeName[]
  tags?: Array<'eligibility' | 'configSwitch'>
}
export interface RulePlugin {
  manifest: RuleManifest
  test(facts: FactBag, params: JsonValue): boolean
}

// ---------- Composer@1 ----------
export interface Red {
  gateId: string
  finding: Finding
  unit: string | null
}
export interface Verdict {
  gateId: string
  pluginFingerprint: Fingerprint
  verdictKey: string | null
  outcome: 'passed' | 'red' | 'notRun'
  notRun?: 'threw' | 'unparsable' | 'undecided' | 'no-verdict' | 'not-implemented' | 'input-absent'
  findings: Finding[]
  facts: FactValue[]
  force: 'gating' | 'advisory'
}
export interface Conclusion {
  passed: boolean
  reds: Red[]
  advisory: Finding[]
  questions: Finding[]
  demotions: Array<{ findingRef: FindingRef; basis: string; ledgerEntry: string }>
  flippedAttempts: string[]
  escalate?: { why: string; findingRefs: FindingRef[] }
  skipped?: { why: string }
}
export interface ComposerManifest extends ManifestBase<'Composer'> {
  factsIn: FactTypeName[]
}
export type ComposerResult = { kind: 'concluded'; conclusion: Conclusion } | Failed
export interface ComposerInput {
  meta: InvocationMeta
  verdicts: Verdict[]
  facts: FactBag
  attempts: ReadonlyArray<{ id: string; unit: string; state: 'passed' | 'failed' }>
}
export interface ComposerPlugin {
  manifest: ComposerManifest
  compose(input: ComposerInput): ComposerResult
}

// ---------- Locator@1 ----------
export type Origin =
  | { kind: 'author' }
  | { kind: 'self' }
  | { kind: 'upstream'; fault: FaultName }
  | { kind: 'environment' }
export interface LocatorManifest extends ManifestBase<'Locator'> {
  factsIn: FactTypeName[]
}
export type LocatorResult =
  | { kind: 'located'; origins: Array<{ findingRef: FindingRef; origin: Origin }> }
  | { kind: 'undeterminable'; why: string; findingRefs: FindingRef[] }
  | Failed
export interface LocatorInput {
  meta: InvocationMeta
  reds: Red[]
  facts: FactBag
  station: { id: string; layer: FaultName; selfFaults?: readonly FaultName[] }
  faults: readonly FaultName[]
}
export interface LocatorPlugin {
  manifest: LocatorManifest
  locate(input: LocatorInput): LocatorResult
}

// ---------- Effector@1 ----------
export type WritePortName =
  | 'gitHost.write'
  | 'gitHost.git'
  | 'ticket.write'
  | 'wiki.write'
  | 'configRepo.write'
  | 'notify.send'
  | 'ledger.write'
export interface EffectorManifest extends ManifestBase<'Effector'> {
  ports: Array<PortName | WritePortName>
  confirm: boolean
  expect: boolean
  compensate?: PluginId
  refusalReasons?: string[]
  // optional (D-06 additive): fact types this Effect makes observable (e.g. an opened MR → pkd.mr-state@1).
  // WFR V-67: an Input reading one of them must read it in a phase after the onPhase Effect's phase.
  factsOut?: FactTypeDecl[]
}
export interface EffectRequest {
  meta: InvocationMeta
  idempotencyKey: string
  subject: { runId: string | null; planId: string | null }
  entryKey: string
  conclusion: Conclusion | null
  artifact: { hash: string; type: ArtifactTypeName; body: JsonValue } | null
  params: JsonValue
  expectVersion: string | null
  deadline: Iso
  signal: AbortSignal
}
export type EffectResult =
  | { kind: 'done'; externalRef: string; version?: string }
  | { kind: 'unknown'; detail: Evidence }
  | { kind: 'expectMismatch'; observed: string }
  | { kind: 'refused'; message: string; needsRebase: boolean; reason?: string }
  | Failed
export type ConfirmResult =
  | { kind: 'applied'; externalRef: string }
  | { kind: 'notApplied' }
  | { kind: 'unreadable'; detail: Evidence }
export interface EffectorPlugin {
  manifest: EffectorManifest
  apply(req: EffectRequest, ports: PortSet): Promise<EffectResult>
  confirm?(req: EffectRequest, ports: PortSet): Promise<ConfirmResult>
}

// ---------- Deriver@1 ----------
export type SignalName = string
export interface DeriverManifest extends ManifestBase<'Deriver'> {
  factsIn: FactTypeName[]
  signals: SignalName[]
}
export interface SignalOut {
  signal: SignalName
  eventKey: string
}
export type DeriverResult =
  | { kind: 'signal'; signal: SignalName; eventKey: string }
  | { kind: 'signals'; signals: SignalOut[] }
  | { kind: 'none' }
  | Failed
export interface DeriverInput {
  meta: InvocationMeta
  facts: FactBag
  run: { id: string; station: string; lastEventKey: string | null }
}
export interface DeriverPlugin {
  manifest: DeriverManifest
  derive(input: DeriverInput): DeriverResult
}

// ---------- contract majors, ports ----------
export interface SlotContract {
  slot: SlotName
  major: number
  status: 'live' | 'retiring'
  owner: string | null
}

// A capability object: only manifest.ports are present (§2.12). Typed per port by EXT.
export interface PortSet {
  readonly [name: string]: unknown
}

// The one runtime-profile shape (§2.13, fix-5 NEW-9).
export interface RuntimeProfileFact {
  profileKey: string
  commands: Record<string, string[]>
  image: string
  credentialAllow: Array<{ path: string; pattern?: string }>
  source: { configRev: string; declPath: string; declSha: string }
}

export type AnyPlugin =
  | SourcePlugin
  | CompilerPlugin
  | CheckPlugin
  | RulePlugin
  | ComposerPlugin
  | LocatorPlugin
  | EffectorPlugin
  | DeriverPlugin

// ---------- `ledger.write` port (ENG in-tx writer, CallerViews.ledgerWrite) ----------
// Bound by ENG to the move transaction, the writer station, the declared writers, the Effect's
// idempotency key and the Run. The key is composed from the Ledger's declared `key` columns: `repo`
// and `ticket` from the Run, the rest from `keyParts`. Two reserved names route to ENG's own records
// (STO InTxWriter writePlan / writeRepositorySet): `plan` (only from the workflow's
// `multiRepo.createdBy` Effect; payload {groups, units?, relay?}) and `repo-set` (only from
// `multiRepo.repoSetBy`; payload {repos, decidedBy?}). `expect`: null = write over whatever is there,
// 'absent' = only if no entry exists, a decimal version string = only if the entry is at that version
// (the same string form as EffectRequest.expectVersion).
export interface LedgerWritePort {
  write(w: {
    ledger: string
    station?: string
    keyParts: Record<string, string>
    payload: JsonValue
    schemaVersion: number
    expect: string | null
  }): Promise<
    | { outcome: 'written'; key: string; version: number }
    | { outcome: 'version-mismatch'; current: { version: number } | null }
  >
}
