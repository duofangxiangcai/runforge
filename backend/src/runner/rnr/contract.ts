import { z } from 'zod'
import type { AttemptContext, LaunchSpec, TokenUsage } from '../../runtime/agt/agt.types'

// RNR §2: the file contract between the backend (VEX builds AttemptSpec, the collector reads result.json)
// and the runner. Shared by the Pod (runner image) and the backend; no Nest, no pg imports here.

export const ATTEMPT_SPEC_VERSION = 3
export const RESULT_VERSION = 3 // N; the collector also accepts N-1 (FF-15)

// ---------- runner.json (RNR L3.2): bundle constants; a change is a bundle change (FF-12) ----------
export const RUNNER_CONFIG = {
  heartbeatSec: 60,
  checkpointSec: 60,
  gitRetrySec: [10, 30],
  upload: { minBackoffSec: 5, maxBackoffSec: 30, maxTries: 10, maxElapsedSec: 240 },
  resume: { max: 3, minRemainingSec: 60 },
  innerRevisionLimit: 5,
  reviewRecordMaxBytes: 1_048_576,
  lingerProbeSec: 60,
  stopBeforeDeadlineSec: 30,
  verdictKeyTimeoutSec: 10,
  sigtermCheckpointSec: 10,
} as const

// The PH reasons the runner may report (core-reasons.ts `core/runner`, `core/agent`, K-001).
export const RUNNER_FAILURE_REASONS = [
  'core/runner:spec-invalid',
  'core/runner:clone-transient',
  'core/runner:install-transient',
  'core/runner:ref-missing',
  'core/runner:clone-auth-rejected',
  'core/runner:harness-var-override',
  'core/runner:egress-policy',
  'core/runner:lockfile-unparsable',
  'core/runner:uid-switch-failed',
  'core/agent:cli-error',
  'core/agent:no-commit',
  'core/agent:no-journal',
  'core/agent:no-traffic',
  'core/agent:stream-cut',
] as const
export type RunnerFailureReason = (typeof RUNNER_FAILURE_REASONS)[number]

export const RUNNER_MARKERS = [
  'evicted-sigterm',
  'upload-exhausted',
  'gate-oom',
  'zero-traffic',
  'stream-cut',
] as const
export type RunnerMarker = (typeof RUNNER_MARKERS)[number]

export type RunnerPhase =
  | 'boot'
  | 'cloning'
  | 'installing'
  | 'mounting'
  | 'probing'
  | 'agent'
  | 'resuming'
  | 'manual'
  | 'post-agent'
  | 'checks'
  | 'uploading'
  | 'done'
  | 'lingering'
  | 'terminating'

// ---------- AttemptSpec ----------
const launchSchema = z.object({
  argv: z.array(z.string()).min(1),
  env: z.record(z.string(), z.string()),
  files: z.array(z.object({ path: z.string(), content: z.string() })),
  sessionIdShape: z.string(),
  modelAlias: z.string(),
})

const relPath = z
  .string()
  .min(1)
  .refine(
    (p) => !p.startsWith('/') && !p.split('/').includes('..'),
    'must be a relative path inside its root',
  )

const workspaceCheckSchema = z.object({
  gateId: z.string().min(1),
  profileKey: z.string().min(1), // RuntimeProfileFact.commands key; JDG CommandRecord.profileKey
  command: z.array(z.string()).min(1),
  configPaths: z.array(z.string()),
  timeoutSec: z.number().int().positive(),
  treeScope: z.enum(['whole', 'code', 'none']),
  baseline: z.boolean(),
  rerunRedsOnce: z.boolean(),
  // Files the command writes, relative to its cwd (PKD manifests: `outputs: ['report.json']`); each one found
  // after the run becomes a CommandRecord output under that path. The printed output is always recorded.
  outputs: z.array(relPath).optional(),
})

export const attemptSpecSchema = z.object({
  schemaVersion: z.literal(ATTEMPT_SPEC_VERSION),
  attemptId: z.string().min(1),
  runId: z.string().min(1),
  entryKey: z.string().min(1),
  unit: z.string().min(1),
  n: z.number().int().nonnegative(),
  repo: z.object({
    cloneUrl: z.string().min(1),
    ref: z.string().min(1), // the Unit branch (agent/**)
    targetRef: z.string().min(1),
    // Pinned target head (VEX attempt.ref_sha): new Unit branches start here, the baseline and workspace
    // Check config are read from this exact sha, and CommandRecord.configRef reports it (D-13.4).
    targetSha: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/)
      .optional(),
    peerRepos: z.array(z.object({ url: z.string(), ref: z.string() })),
  }),
  launch: launchSchema,
  // What the adapter's resumeSpec needs (AGT AttemptContext); built by VEX with the LaunchSpec.
  context: z.custom<AttemptContext>((v) => typeof v === 'object' && v !== null),
  adapter: z.object({ cliFamily: z.string(), module: z.string() }),
  mounts: z.array(z.object({ path: relPath, content: z.string() })), // placed under worktree/.harness/
  worktreeDeliverables: z.array(z.object({ path: relPath, artifactRef: z.string() })), // content via GET …/mount
  workspaceChecks: z.array(workspaceCheckSchema),
  install: z
    .object({ command: z.array(z.string()).min(1), lockfiles: z.array(relPath) })
    .optional(),
  budgets: z.object({
    durationSec: z.number().int().positive(),
    tokens: z.number().int().nonnegative(),
  }),
  innerLoop: z.enum(['none', 'single-reviewer', 'panel-lanes']),
  subscriptionLogin: z.boolean(),
  egressProbe: z.object({ allow: z.array(z.string()), canary: z.string() }),
  depCache: z.object({ volumePath: z.string(), key: z.string() }).optional(),
  mode: z.enum(['agent', 'checks-only', 'manual']), // manual: idle until a human's admitted manual.done (VEX §9.12)
  // The change under test (S3 qa, PKD commit-tests): a new Unit branch starts at its head, and it is echoed
  // into result.json so the Effector can push the Unit branch with `expect` = that head.
  change: z
    .object({
      project: z.string(),
      sourceBranch: z.string(),
      headSha: z.string().regex(/^[0-9a-f]{7,64}$/),
    })
    .optional(),
  integrate: z.object({ unitRefs: z.array(z.string()).min(1) }).optional(),
  backend: z.object({ baseUrl: z.string().min(1) }), // includes the global prefix, e.g. http://backend:3002/api
})
export type AttemptSpec = Omit<z.infer<typeof attemptSpecSchema>, 'launch' | 'context'> & {
  launch: LaunchSpec
  context: AttemptContext
}
export type WorkspaceCheck = z.infer<typeof workspaceCheckSchema>

export function parseAttemptSpec(
  raw: unknown,
): { ok: true; spec: AttemptSpec } | { ok: false; error: string } {
  const r = attemptSpecSchema.safeParse(raw)
  return r.success
    ? { ok: true, spec: r.data as AttemptSpec }
    : { ok: false, error: r.error.message }
}

// ---------- :3002 bodies ----------
export interface Heartbeat {
  at: string
  phase: RunnerPhase
  tokensMetered: number
  innerRevisions: number
  progressSeq: number
  checkpointSeq: number
  checkpointRef?: string
  spoolDepth: number
}
export interface ResultCall {
  schemaVersion: number
  artifactRef: string
  sha256: string
}
export interface VerdictKeyRequest {
  schemaVersion: number
  treeHashes: ResultJson['treeHashes']
  peerHeads: { url: string; head: string }[]
  fresh: boolean
}
export interface VerdictKeyAnswer {
  reused: string[]
  baselineReused: string[]
}
/** GET …/mount: the worktree deliverables' content (mountAt: worktree). */
export interface MountPlan {
  worktree: { path: string; contentBase64: string }[]
}

// ---------- result.json ----------
// JDG.md §2 CommandRecord; `notRun` added: a crashed command or unreadable output is not a red (RNR L3.3).
export interface CommandRecord {
  gateId: string
  profileKey: string
  side: 'change' | 'baseline'
  exitCode: number | null
  outputs: { path: string; artifactRef: string; bytes: number }[]
  oom: boolean
  evicted: boolean
  configRef: string
  configHash: string
  rerun?: { firstExitCode: number }
  skipped?: 'reused'
  notRun?: string
}
export interface JournalEntry {
  kind: string
  at?: string
  [k: string]: unknown
}

const usage = z.object({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
})
const treeHash = z.object({ whole: z.string(), codeNoCi: z.string() })
const commandRecord = z.object({
  gateId: z.string(),
  profileKey: z.string(),
  side: z.enum(['change', 'baseline']),
  exitCode: z.number().int().nullable(),
  outputs: z.array(z.object({ path: z.string(), artifactRef: z.string(), bytes: z.number() })),
  oom: z.boolean(),
  evicted: z.boolean(),
  configRef: z.string(),
  configHash: z.string(),
  rerun: z.object({ firstExitCode: z.number() }).optional(),
  skipped: z.literal('reused').optional(),
  notRun: z.string().optional(),
})

const resultBase = {
  attemptId: z.string().min(1),
  bundleDigest: z.string(),
  outcome: z.enum(['completed', 'cli-failed', 'provision-failed', 'escalated']),
  failureReason: z.enum(RUNNER_FAILURE_REASONS).optional(),
  budgetStop: z.literal('duration').optional(),
  evidence: z.object({ kind: z.string(), detail: z.string() }).optional(),
  unitBranch: z.object({
    ref: z.string(),
    head: z.string(),
    commits: z.number().int(),
    bundleRef: z.string(),
  }),
  change: z
    .object({ project: z.string(), sourceBranch: z.string(), headSha: z.string() })
    .optional(),
  treeHashes: treeHash.extend({ baseline: treeHash.optional() }),
  deliverables: z.array(z.object({ path: z.string(), sha256: z.string() })),
  journal: z.array(z.object({ kind: z.string() }).passthrough()),
  rejections: z.array(z.object({ findingId: z.string(), reason: z.string() })).optional(),
  checkRuns: z.array(commandRecord),
  escalate: z
    .object({
      questions: z.array(z.object({ text: z.string(), about: z.string() })),
      environment: z.boolean().optional(),
    })
    .optional(),
  integration: z
    .object({
      status: z.enum(['merged', 'conflict', 'target-moved', 'fetch-failed']),
      conflicts: z.array(z.string()).optional(),
    })
    .optional(),
  usage: z.object({ sessionReported: usage, metered: usage }),
  innerLoop: z.object({
    revisions: z.number().int(),
    handedToGates: z.boolean(),
    reviewRecord: z.enum(['ok', 'dropped']).optional(),
  }),
  timings: z.object({
    cloneMs: z.number(),
    installMs: z.number(),
    agentMs: z.number(),
    checksMs: z.number(),
    uploadMs: z.number(),
  }),
  oob: z.array(z.enum(RUNNER_MARKERS)),
}
export const resultJsonSchema = z
  .object({ schemaVersion: z.literal(RESULT_VERSION), ...resultBase })
  .strict()
// N-1: version 2 carried no treeHashes.baseline and no integration; its shape is otherwise the same.
const resultJsonV2Schema = z.object({ schemaVersion: z.literal(2), ...resultBase }).strip()

export type ResultJson = Omit<
  z.infer<typeof resultJsonSchema>,
  'checkRuns' | 'journal' | 'usage'
> & {
  checkRuns: CommandRecord[]
  journal: JournalEntry[]
  usage: { sessionReported: TokenUsage; metered: TokenUsage }
}

/** The collector's reader (FF-15): N and N-1 parse; an N-1 file is lifted to N. */
export function parseResultJson(
  raw: unknown,
): { ok: true; result: ResultJson } | { ok: false; error: string } {
  const v = (raw as { schemaVersion?: unknown } | null)?.schemaVersion
  const r = v === 2 ? resultJsonV2Schema.safeParse(raw) : resultJsonSchema.safeParse(raw)
  if (!r.success) return { ok: false, error: r.error.message }
  return {
    ok: true,
    result: { ...(r.data as unknown as ResultJson), schemaVersion: RESULT_VERSION },
  }
}

export const ZERO_USAGE: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
