import { readFileSync } from 'node:fs'
import { resolveGitLabBaseUrl } from '../../core/gitlab/gitlab-base-url'
import type { Size } from './cap.types'

// CAP §L3.2: read once at startup; only a deploy reloads. Override with CAP_CONFIG_FILE (JSON, deep
// merged over the defaults). Namespace: CAP_K8S_NAMESPACE, else EXT's (EXT_K8S_NAMESPACE), else
// 'workbench'. This object is the one source of the runner bundle image (RUNNER_BUNDLE_REF) and of
// the backend URL Pods call (CAP_BACKEND_BASE_URL, default the wb-backend Service of the namespace,
// infra/k8s/workbench.yaml); VEX and AGT read them from here, never from the env.

export interface SizeSpec {
  cpuMilli: number
  memMi: number
  memCapMi: number
  pids: number
  ephemeralMi: number
}

export interface CapConfig {
  namespace: string
  hostBudget: {
    reserveMi: { os: number; k3s: number }
    guaranteed: Record<string, { cpuMilli: number; memMi: number }>
    otherTenants: { name: string; memMi: number; cpuMilli: number }[]
    fallbackCeiling: { cpuMilli: number; memMi: number }
  }
  sizes: Record<Size, SizeSpec> & { enlargeStepMi: number }
  perRunMax: number
  backfillLockMin: number
  nonAttemptWaitLimitSec: number
  scheduleGraceSec: number
  imagePullDeadlineSec: number
  admittedClaimSec: number // a reserved (admitted, not claimed) Workspace goes back to waiting after this
  overcommit: { cap: number; step: number; stepEveryMin: number; ownPeakWindowH: number }
  shedding: {
    queueAgeMin: number
    ownPressure: { workingSetPctOfAllowance: number; oomOrEvictIn10Min: number }
  }
  warmPool: { maxWorkspaces: number; kinds: string[]; imageRefs: string[] }
  durationReaperGraceMin: number
  registries: string[]
  terminal: { sshAllow: string[] }
  dependencyCache: { maxMiPerRun: number }
  // enabled=false: sessionHost requests get a Pod of their own (same contract, FF-05). The runner
  // image has no session-host program yet (RNR), so it is off by default.
  sessionHost: {
    enabled: boolean
    slots: number
    heartbeatSec: number
    dispatchDeadlineSec: number
    args: string[]
  }
  probe: { agentClis: string[]; maxAgentClis: number; timeoutSec: number }
  // command: the runner as the image ENTRYPOINT starts it (used by warm Pods, which wait first).
  // bundleRef: the runner image copied over /harness/bundle (runner.Dockerfile). backendBaseUrl
  // includes the global prefix (RNR contract `backend.baseUrl`).
  runner: {
    uid: number
    gid: number
    imagePullSecret?: string
    bundleRef: string
    backendBaseUrl: string
    command: string[]
  }
  // Clone URL base (GitLab), the clone credential goes in as user:token (G-EXT-1: read-only).
  gitBaseUrl: string | null
  // Node IPs (Cilium host entity): egress to them is rendered as a CiliumNetworkPolicy too.
  ciliumHostIps: string[]
}

export const DEFAULT_CAP_CONFIG: CapConfig = {
  namespace: 'workbench',
  hostBudget: {
    reserveMi: { os: 1024, k3s: 1536 },
    guaranteed: {
      postgres: { cpuMilli: 1000, memMi: 2048 },
      backend: { cpuMilli: 1000, memMi: 2048 },
    },
    otherTenants: [
      { name: 'gitlab', memMi: 3584, cpuMilli: 2000 },
      { name: 'kb-tei', memMi: 6144, cpuMilli: 2000 },
    ],
    fallbackCeiling: { cpuMilli: 6000, memMi: 10240 },
  },
  sizes: {
    light: { cpuMilli: 1000, memMi: 2048, memCapMi: 4096, pids: 2048, ephemeralMi: 4096 },
    heavy: { cpuMilli: 2000, memMi: 4096, memCapMi: 6144, pids: 4096, ephemeralMi: 8192 },
    enlargeStepMi: 1024,
  },
  perRunMax: 2,
  backfillLockMin: 15,
  nonAttemptWaitLimitSec: 120,
  scheduleGraceSec: 180,
  imagePullDeadlineSec: 180,
  admittedClaimSec: 600,
  overcommit: { cap: 1.25, step: 0.05, stepEveryMin: 10, ownPeakWindowH: 24 },
  shedding: {
    queueAgeMin: 10,
    ownPressure: { workingSetPctOfAllowance: 90, oomOrEvictIn10Min: 1 },
  },
  warmPool: { maxWorkspaces: 0, kinds: ['attempt'], imageRefs: [] }, // > 0 with imageRefs: K-084 warm Pods
  durationReaperGraceMin: 10,
  registries: ['registry.example.com/platform', 'registry.example.com:8443/workbench'],
  terminal: { sshAllow: [] },
  dependencyCache: { maxMiPerRun: 4096 },
  sessionHost: {
    enabled: false,
    slots: 3,
    heartbeatSec: 60,
    dispatchDeadlineSec: 120,
    args: ['session-host'],
  },
  // The runner image carries claude-code and opencode (RNR): K-099's "exactly one" is relaxed to ≤ 2.
  probe: { agentClis: ['claude', 'opencode', 'codex'], maxAgentClis: 2, timeoutSec: 180 },
  // backendBaseUrl '' = the namespace's wb-backend Service (readCapConfig fills it in).
  runner: {
    uid: 1000,
    gid: 1000,
    bundleRef: '',
    backendBaseUrl: '',
    command: ['node', '/app/dist/runner/rnr/main.js', 'run'],
  },
  gitBaseUrl: null,
  ciliumHostIps: [],
}

function merge<T>(base: T, over: unknown): T {
  if (
    over === null ||
    typeof over !== 'object' ||
    Array.isArray(over) ||
    typeof base !== 'object' ||
    base === null ||
    Array.isArray(base)
  ) {
    return (over === undefined ? base : over) as T
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) out[k] = merge(out[k], v)
  return out as T
}

export function readCapConfig(env: Record<string, string | undefined>): CapConfig {
  const file = env.CAP_CONFIG_FILE
  const over = file ? (JSON.parse(readFileSync(file, 'utf8')) as unknown) : {}
  const cfg = merge(structuredClone(DEFAULT_CAP_CONFIG), over) // the clone: the env overrides below must not mutate the defaults
  cfg.namespace = env.CAP_K8S_NAMESPACE ?? env.EXT_K8S_NAMESPACE ?? cfg.namespace
  if (env.CAP_REGISTRIES)
    cfg.registries = env.CAP_REGISTRIES.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  if (env.CAP_IMAGE_PULL_SECRET) cfg.runner.imagePullSecret = env.CAP_IMAGE_PULL_SECRET
  if (env.CAP_BACKEND_BASE_URL?.trim()) cfg.runner.backendBaseUrl = env.CAP_BACKEND_BASE_URL.trim()
  if (!cfg.runner.backendBaseUrl)
    cfg.runner.backendBaseUrl = `http://wb-backend.${cfg.namespace}.svc:3002/api`
  if (env.RUNNER_BUNDLE_REF?.trim()) cfg.runner.bundleRef = env.RUNNER_BUNDLE_REF.trim()
  cfg.gitBaseUrl =
    env.CAP_GIT_BASE_URL ?? resolveGitLabBaseUrl(env, 'WORKFLOW_GITLAB_BASE_URL') ?? cfg.gitBaseUrl
  if (env.CAP_CILIUM_HOST_IPS)
    cfg.ciliumHostIps = env.CAP_CILIUM_HOST_IPS.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  if (env.CAP_WARM_IMAGES) {
    cfg.warmPool.imageRefs = env.CAP_WARM_IMAGES.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    cfg.warmPool.maxWorkspaces = Number(env.CAP_WARM_MAX ?? 1)
  }
  validateCapConfig(cfg)
  // PKT binds toolchain images to TOOLCHAIN_IMAGE_REGISTRY; one outside the pull allow-list would be
  // refused at every Attempt (K-099), so it is refused here, at boot.
  const toolchain = env.TOOLCHAIN_IMAGE_REGISTRY?.trim()
  if (toolchain && !cfg.registries.some((r) => toolchain === r || toolchain.startsWith(`${r}/`))) {
    throw new Error(
      `TOOLCHAIN_IMAGE_REGISTRY ${toolchain} is outside capacity.registries (CAP_REGISTRIES)`,
    )
  }
  return cfg
}

// Startup validation (§L3.2): the fallback ceiling must hold the largest size; overcommit cap ≤ 1.25.
// The warm pool needs RNR's claim/reset protocol, which does not exist: refuse to start with one.
// The runner bundle and the clone base are required: without them every Attempt Pod would start
// without /harness/bundle tools or fail its clone, long after a green boot. Node IPs (Cilium host
// entity) are required when Pods reach the backend at a literal IP: when the backend runs on a node,
// Cilium matches the node's own IP only as the host entity, never by ipBlock.
export function validateCapConfig(cfg: CapConfig): void {
  const largest = Math.max(cfg.sizes.light.memCapMi, cfg.sizes.heavy.memCapMi)
  if (cfg.hostBudget.fallbackCeiling.memMi < largest) {
    throw new Error(
      `capacity.fallbackCeiling.memMi ${cfg.hostBudget.fallbackCeiling.memMi} < largest size cap ${largest}`,
    )
  }
  const cpu = Math.max(cfg.sizes.light.cpuMilli, cfg.sizes.heavy.cpuMilli)
  if (cfg.hostBudget.fallbackCeiling.cpuMilli < cpu)
    throw new Error('capacity.fallbackCeiling.cpuMilli below the largest size')
  if (cfg.overcommit.cap > 1.25 || cfg.overcommit.cap < 1)
    throw new Error('capacity.overcommit.cap must be within [1, 1.25] (K-298)')
  if (cfg.warmPool.maxWorkspaces < 0 || !Number.isInteger(cfg.warmPool.maxWorkspaces))
    throw new Error('capacity.warmPool.maxWorkspaces must be an integer ≥ 0')
  for (const r of cfg.warmPool.imageRefs) {
    if (!cfg.registries.some((g) => r.startsWith(`${g}/`)))
      throw new Error(`warm image ${r} is outside capacity.registries (K-099)`)
  }
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(cfg.namespace))
    throw new Error(`invalid namespace ${cfg.namespace}`)
  if (!cfg.runner.bundleRef)
    throw new Error(
      'RUNNER_BUNDLE_REF is not set (the runner image Attempt Pods copy /harness/bundle from)',
    )
  if (!cfg.registries.some((g) => cfg.runner.bundleRef.startsWith(`${g}/`))) {
    throw new Error(
      `RUNNER_BUNDLE_REF ${cfg.runner.bundleRef} is outside capacity.registries (CAP_REGISTRIES)`,
    )
  }
  if (!cfg.gitBaseUrl) throw new Error('no clone base URL: set CAP_GIT_BASE_URL or GITLAB_BASE_URL')
  let backendHost: string
  try {
    backendHost = new URL(cfg.runner.backendBaseUrl).hostname
  } catch {
    throw new Error(`CAP_BACKEND_BASE_URL is not a URL: ${cfg.runner.backendBaseUrl}`)
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(backendHost) && !cfg.ciliumHostIps.includes(backendHost)) {
    throw new Error(
      `the backend is reached at node IP ${backendHost}: list it in CAP_CILIUM_HOST_IPS`,
    )
  }
}

/** The backend endpoint as host + port, for AGT's `backend` platformEgress entry. */
export function backendEndpoint(cfg: Pick<CapConfig, 'runner'>): { host: string; port: number } {
  const u = new URL(cfg.runner.backendBaseUrl)
  return { host: u.hostname, port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)) }
}
