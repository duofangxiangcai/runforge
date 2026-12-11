// Public contract of AGT (components/AGT.md §2). Types only: no imports, so any component can import
// them without a cycle.

export type AgentKind = 'pod' | 'in-process' | 'reviewer'
export type CliFamily = string // CLI name without version: 'claude-code', 'opencode'
export type ModelTier = 'flash' | 'standard' | 'strong' // abstract strength; rows of the tier table
export type Exemption = 'grader' | 'local-session' | 'mock-cli' | 'legacy'
export type InnerLoopShape = 'none' | 'single-reviewer' | 'panel-lanes'
export type AgentUsage = 'attempt' | 'lane' | 'assist' | 'advisor' | 'judge' | 'textgen'

/** FailureReason names AGT contributes to PH's core catalogue (element `core/agent`). */
export const AGT_FAILURE_REASONS = [
  'core/agent:unregistered',
  'core/agent:cli-not-allowed',
  'core/agent:unknown-tier',
  'core/agent:config-contradiction',
  'core/agent:registry-unreadable',
  'core/agent:no-owner',
  'core/agent:same-model',
  'core/agent:purpose-unregistered',
  'core/agent:guardrail-missing',
  'core/agent:root-user',
  'core/agent:undeclared-tool',
  'core/agent:undeclared-host',
  'core/agent:empty-egress',
  'core/agent:egress-unresolvable',
  'core/agent:blind-run',
  'core/agent:inprocess-transient',
] as const
export type AgtFailureReason = (typeof AGT_FAILURE_REASONS)[number]

export interface AgentOwner {
  person: string
  failureOwners: { business: string; harness: string }
}

export interface GuardrailDecl {
  egress: string[] // names of platformEgress entries
  push: string[]
  tools: string[]
  writableScope: string[]
  user: string // 'uid' or 'uid:gid'
}

export interface AgentTuning {
  modelTier: ModelTier
  tools: string[]
  mcp: string[]
  budget: { durationSec: number; tokens: number }
  guide: string // path of the guide file (hashed into the version)
  prompts?: string[] // prompt template files (hashed)
  variant?: string
  innerLoop: InnerLoopShape
  subagents: boolean
  innerReviewerTier?: ModelTier
  contextTokens?: number // context window budget for mounts (WFR V-27/V-47); default 200000
}

/** One row of agents/registry.yaml. There is no `version` key: it is derived (K-117). */
export interface AgentRow {
  id: string
  kind: AgentKind
  agentRole: string
  owner: AgentOwner
  cli: CliFamily[]
  failureModes: string[]
  purposes: string[]
  tuning?: AgentTuning
  guardrail?: GuardrailDecl
  sources?: string[]
  sessionHostCapable?: boolean
  exemption?: { kind: Exemption; reason: string }
}

export interface GuardrailProfile {
  egress: { host: string; port: number }[]
  runAsUser: number
  runAsGroup: number
  readOnlyRoot: true
  tools: string[]
  mcp: string[]
  writableScope: string[]
  pushRefPatterns: ['agent/**']
  fenceUntrusted: true
}

export interface LaunchSpec {
  argv: string[]
  /** Never a credential: credential variables carry a reference the runner resolves (see cli/launch-refs.ts). */
  env: Record<string, string>
  files: { path: string; content: string }[]
  sessionIdShape: string
  modelAlias: string
}

export interface AdmitRequest {
  agentId: string
  cliFamily?: CliFamily
  usage: AgentUsage
  authorAgentId?: string // reviewers and inner reviewers: whom they judge
  correlation: { runId?: string; entryKey?: string; attemptId?: string }
  // Inputs of the LaunchSpec that only the caller (VEX) knows; all optional.
  prompt?: string // the composed attempt prompt; goes into LaunchSpec.files (stdin of the CLI)
  lanes?: { name: string; prompt: string }[] // innerLoop panel-lanes: one reviewer per lane
  panelCommand?: string // innerLoop panel-lanes on claude-code: the command the review agent runs
  subscriptionLogin?: boolean
}

export type AdmitResult =
  | {
      status: 'registered' | 'exempt'
      agentId: string
      version: string
      fingerprint: string
      model: string
      innerReviewerModel?: string
      purpose: string
      guardrail?: GuardrailProfile
      launch?: LaunchSpec
      auditId: string
    }
  | {
      status: 'refused'
      reason: AgtFailureReason
      detail: string
      auditId: string
      owner?: AgentOwner
    }

export type ResolveResult =
  | { ok: true; version: string; kind: AgentKind; contextTokens: number }
  | { ok: false; reason: AgtFailureReason }

export interface AgentRegistry {
  admit(req: AdmitRequest): Promise<AdmitResult>
  resolveIds(ids: string[]): Promise<Record<string, ResolveResult>>
  version(agentId: string): Promise<{ version: string; fingerprint: string }>
}

// ---------- CLI adapter port ----------

export interface AttemptContext {
  prompt: string
  tools: string[]
  mcp: string[]
  budget: { tokens: number; durationSec: number }
  modelAlias: string
  innerLoop: InnerLoopShape
  innerReviewerAlias?: string
  variant?: string
  subagents: boolean
  // Resolved by AGT from the registry before the adapter runs (the adapter itself is pure).
  mcpServers?: Record<string, { url: string; tools: string[] }>
  // panel-lanes: one reviewer per lane, and the command the Pod runs for the whole panel.
  lanes?: { name: string; prompt: string }[]
  panelCommand?: string
  subscriptionLogin?: boolean // named exception (K-119): the model token is a CLI login's subscription token
}

export interface TokenUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type UnifiedEvent =
  | { type: 'usage-delta'; messageId: string; usage: TokenUsage }
  | { type: 'result-total'; usage: TokenUsage }
  | { type: 'turn-start' }
  | { type: 'turn-end' }
  | { type: 'stream-cut' }
  | { type: 'inner-revision'; n: number }
  | { type: 'subagent'; name: string }
  | { type: 'cli-event'; name: string; data: unknown }

export interface AgentCliPort {
  readonly cliFamily: CliFamily
  /** Environment variables of which one must carry the model-token reference, else the launch is blind. */
  readonly credentialEnv: readonly string[]
  buildLaunch(ctx: AttemptContext): LaunchSpec | { refused: 'core/agent:blind-run' }
  parseEvent(line: string): UnifiedEvent[]
  resumeSpec(sessionId: string, ctx: AttemptContext): LaunchSpec
  stopInnerLoop(): { signal: 'SIGINT' | 'stdin'; payload?: string }
  stopSequence(): { signal: string; afterMs: number }[]
}

// ---------- in-process calls ----------

export interface FileChange {
  path: string
  content: string
}
export type UndoLog = { path: string; before: string | null }[]

export interface InProcessRequest {
  agentId: string
  usage: 'assist' | 'judge' | 'advisor' | 'textgen'
  input: unknown // { system: string; user: string } for plain calls
  attribution: { runId?: string; ticketId?: string; actionId?: string }
  withFileTools?: { repoRef: string }
}

export type InProcessResult =
  | {
      status: 'ok'
      runRecordId: string
      output: unknown
      changes?: { applied: FileChange[]; undo: UndoLog }
    }
  | { status: 'refused'; runRecordId: string; reasons: string[] }
  | { status: 'failed'; runRecordId: string; reason: AgtFailureReason }
  | { status: 'busy' }
