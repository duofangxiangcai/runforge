import type { K8sObject } from '../../edges/ext/ports/cluster/cluster.port'
import { memoryBytes } from '../../edges/ext/ports/cluster/k8s-quantity'
import type { CapConfig } from './cap.config'
import type { OobEvidence, Resources, WorkspaceKind } from './cap.types'
import { sha256Hex } from '../../core/util/sha256'

// Manifests CAP applies through ClusterPort, and the reading of a Pod back into CAP's terms. Pure.
// Adapted from the old harness/workspace k8s-job.pod-spec.ts (security context, bundle init
// container, termination grace) and k8s-api.adapter.ts (Pod status reading); the Job wrapper is
// gone (a bare Pod, restartPolicy Never: one Attempt = one Pod, K-082).

// ---------- the file contract with RNR (RNR.md §2, §L3.1; runner.Dockerfile) ----------
// The runner image is the toolchain image: its ENTRYPOINT (tini -> node /app/dist/runner/rnr/main.js run)
// starts the runner; /harness/bundle/tools ships in the image. CAP mounts, from the Workspace Secret:
// /harness/token and /harness/model-token (both 0400, root: the runner alone reads them; the model token
// reaches the CLI only through its launch env, so Checks running as the Agent uid 1000 read neither, D-13.1),
// /harness/attempt.json (0400; the clone credential is in repo.cloneUrl, so it is a Secret, not a
// ConfigMap). emptyDirs: /work, /home/agent, /spool, /tmp, /harness/target-config. A separate bundle
// image (bundleRef ≠ imageRef) is copied over /harness/bundle by an init container.
export const BUNDLE_DIR = '/harness/bundle'
export const WORKSPACE_CONTAINER = 'workspace'
export const DEPS_CACHE_DIR = '/deps-cache'
export const WARM_HARNESS_DIR = '/harness-live'
export const RUNNER_TERMINATION_GRACE_SECONDS = 30

export const LABEL_MANAGED = 'app.kubernetes.io/managed-by'
export const MANAGED_BY = 'wb-cap'
export const LABEL_SCHEMA = 'wb-cap/schema'
export const LABEL_WORKSPACE = 'wb-cap/workspace'
export const LABEL_KIND = 'wb-cap/kind'

// Never rendered into a NetworkPolicy, whatever the guardrail says (K-131, D-13.3, FF-23): model
// vendors are reached only through MGW; registries only pull through the kubelet, never from the Pod.
export const VENDOR_HOSTS = [
  'api.anthropic.com',
  'api.openai.com',
  'openrouter.ai',
  'generativelanguage.googleapis.com',
  'api.deepseek.com',
  'api.moonshot.cn',
  'dashscope.aliyuncs.com',
]

const DNS_1123 = /[^a-z0-9-]/g

// Workspace name = f(schema, id, impl) (K-082): deterministic, DNS-1123, ≤ 63 chars.
export function workspaceName(
  schema: string,
  id: string,
  impl: 'pod' | 'sessionhost-slot' | 'host',
): string {
  const prefix = impl === 'pod' ? 'ws' : impl === 'host' ? 'wsh' : 'wss'
  const s = schema.toLowerCase().replace(DNS_1123, '-').slice(0, 12)
  const idPart = id.toLowerCase().replace(DNS_1123, '')
  const name = `${prefix}-${s}-${idPart}`
  return name.length <= 63 ? name : `${prefix}-${s}-${sha256Hex(id).slice(0, 40)}`
}

export function ownLabels(schema: string): Record<string, string> {
  return {
    [LABEL_MANAGED]: MANAGED_BY,
    [LABEL_SCHEMA]: schema.toLowerCase().replace(DNS_1123, '-').slice(0, 63),
  }
}

function labels(
  schema: string,
  name: string,
  kind: WorkspaceKind | 'host',
): Record<string, string> {
  return { ...ownLabels(schema), [LABEL_WORKSPACE]: name, [LABEL_KIND]: kind }
}

// ---------- NetworkPolicy (D-13.3) ----------

export interface EgressTarget {
  host: string
  port: number
  ips: string[] // resolved at render time; a NetworkPolicy knows ipBlocks, not host names
}

export function isForbiddenEgress(host: string, cfg: CapConfig): boolean {
  const h = host.toLowerCase()
  const registryHosts = cfg.registries.map((r) => r.split('/')[0].toLowerCase())
  const under = (base: string) => h === base || h.endsWith(`.${base}`)
  return VENDOR_HOSTS.some(under) || registryHosts.some(under)
}

// An empty (or fully filtered) list renders deny-all: no egress rule at all, not even DNS.
export function networkPolicy(
  name: string,
  namespace: string,
  schema: string,
  egress: EgressTarget[],
  cfg: CapConfig,
): K8sObject {
  const allowed = egress.filter((e) => !isForbiddenEgress(e.host, cfg) && e.ips.length > 0)
  const rules = allowed.map((e) => ({
    to: e.ips.map((ip) => ({ ipBlock: { cidr: ip.includes(':') ? `${ip}/128` : `${ip}/32` } })),
    ports: [{ protocol: 'TCP', port: e.port }],
  }))
  const dns =
    rules.length > 0
      ? [
          {
            to: [
              { namespaceSelector: {}, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } },
            ],
            ports: [
              { protocol: 'UDP', port: 53 },
              { protocol: 'TCP', port: 53 },
            ],
          },
        ]
      : []
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name, namespace, labels: { ...ownLabels(schema), [LABEL_WORKSPACE]: name } },
    spec: {
      podSelector: { matchLabels: { [LABEL_WORKSPACE]: name } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [...dns, ...rules],
    },
  }
}

// Cilium does not match a node's own IP with ipBlock (it is the `host` / `remote-node` entity unless
// policy-cidr-match-mode=nodes). Targets on those IPs (backend :3002, GitLab on the node) get a
// CiliumNetworkPolicy allowing exactly their ports to those entities; additive to the NetworkPolicy.
export function fencePolicies(
  name: string,
  namespace: string,
  schema: string,
  egress: EgressTarget[],
  cfg: CapConfig,
): K8sObject[] {
  const np = networkPolicy(name, namespace, schema, egress, cfg)
  const ports = [
    ...new Set(
      egress
        .filter(
          (e) =>
            !isForbiddenEgress(e.host, cfg) && e.ips.some((ip) => cfg.ciliumHostIps.includes(ip)),
        )
        .map((e) => e.port),
    ),
  ]
  if (ports.length === 0) return [np]
  return [
    np,
    {
      apiVersion: 'cilium.io/v2',
      kind: 'CiliumNetworkPolicy',
      metadata: { name, namespace, labels: { ...ownLabels(schema), [LABEL_WORKSPACE]: name } },
      spec: {
        endpointSelector: { matchLabels: { [LABEL_WORKSPACE]: name } },
        egress: [
          {
            toEntities: ['host', 'remote-node'],
            toPorts: [{ ports: ports.map((p) => ({ port: String(p), protocol: 'TCP' })) }],
          },
        ],
      },
    },
  ]
}

// ---------- Pod, Secret ----------

// The runner starts as root and drops the Agent CLI to uid 1000 (RNR inv 5): CHOWN, SETUID, SETGID
// and nothing else; no privilege escalation, read-only root filesystem.
function runnerSecurity(): Record<string, unknown> {
  return {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    runAsUser: 0,
    runAsNonRoot: false,
    capabilities: { drop: ['ALL'], add: ['CHOWN', 'SETUID', 'SETGID'] },
  }
}

// Probe and bundle-copy containers need no root at all.
function plainSecurity(cfg: CapConfig): Record<string, unknown> {
  return {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    runAsNonRoot: true,
    runAsUser: cfg.runner.uid,
    capabilities: { drop: ['ALL'] },
  }
}

function podBase(cfg: CapConfig, activeDeadlineSec: number): Record<string, unknown> {
  return {
    restartPolicy: 'Never',
    terminationGracePeriodSeconds: RUNNER_TERMINATION_GRACE_SECONDS,
    activeDeadlineSeconds: activeDeadlineSec,
    // An agent with a shell must never hold the namespace's ServiceAccount token.
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    securityContext: { seccompProfile: { type: 'RuntimeDefault' } },
    ...(cfg.runner.imagePullSecret
      ? { imagePullSecrets: [{ name: cfg.runner.imagePullSecret }] }
      : {}),
  }
}

function resourcesBlock(r: Resources): Record<string, unknown> {
  return {
    requests: {
      cpu: `${r.cpuRequestMilli}m`,
      memory: `${r.memRequestMi}Mi`,
      'ephemeral-storage': `${r.ephemeralRequestMi}Mi`,
    },
    limits: {
      cpu: `${r.cpuLimitMilli}m`,
      memory: `${r.memLimitMi}Mi`,
      'ephemeral-storage': `${r.ephemeralLimitMi}Mi`,
    },
  }
}

// Copies the bundle image's /harness/bundle entries into the shared emptyDir (old bundleInitContainer:
// copies the entries, not the directory, so the non-root init never touches the emptyDir root's times).
function bundleInit(bundleRef: string, cfg: CapConfig): Record<string, unknown> {
  return {
    name: 'harness-bundle',
    image: bundleRef,
    imagePullPolicy: 'IfNotPresent',
    command: [
      'sh',
      '-c',
      `find ${BUNDLE_DIR} -mindepth 1 -maxdepth 1 -exec cp -a -t /bundle/ {} +`,
    ],
    volumeMounts: [{ name: 'harness-bundle', mountPath: '/bundle' }],
    resources: {
      requests: { cpu: '100m', memory: '64Mi' },
      limits: { cpu: '500m', memory: '256Mi' },
    },
    securityContext: plainSecurity(cfg),
  }
}

export function hasSeparateBundle(imageRef: string, bundleRef: string): boolean {
  return bundleRef !== '' && bundleRef !== imageRef
}

export interface PodInput {
  name: string
  namespace: string
  schema: string
  kind: WorkspaceKind | 'host'
  imageRef: string
  bundleRef: string
  resources: Resources
  durationBudgetSec: number
  enlargeStep: number
  attemptId?: string
  depCache?: { claim: string; readOnly: boolean }
  // Warm Pod (K-084): no Secret; the runner waits for CAP to write its files into WARM_HARNESS_DIR.
  warm?: boolean
  command?: string[]
}

export const MAX_SPEC_BYTES = 900_000

// The warm Pod's entrypoint: wait for the claim (CAP writes token, model-token, attempt.json, .start
// by exec), then exec the runner exactly as the image's ENTRYPOINT would.
export function warmCommand(cfg: CapConfig): string[] {
  const run = cfg.runner.command.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ')
  const d = WARM_HARNESS_DIR
  return [
    '/usr/bin/tini',
    '--',
    'sh',
    '-c',
    `chmod 0755 ${d} && mkdir -p ${d}/target-config && ln -sfn ${BUNDLE_DIR} ${d}/bundle && while [ ! -f ${d}/.start ]; do sleep 1; done && exec ${run}`,
  ]
}

export function workspacePod(i: PodInput, cfg: CapConfig): K8sObject {
  const deadline = i.warm
    ? 7 * 24 * 3600
    : i.durationBudgetSec + cfg.durationReaperGraceMin * 60 + 600
  const host = i.kind === 'host'
  const credItems = host
    ? [{ key: 'host-token', path: 'host-token', mode: 0o400 }]
    : [
        { key: 'token', path: 'token', mode: 0o400 },
        { key: 'model-token', path: 'model-token', mode: 0o400 },
        { key: 'attempt.json', path: 'attempt.json', mode: 0o400 },
      ]
  const bundle = hasSeparateBundle(i.imageRef, i.bundleRef)
  const empty = ['work', 'home', 'spool', 'tmp', 'target-config', ...(i.warm ? ['live'] : [])]
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: i.name,
      namespace: i.namespace,
      labels: labels(i.schema, i.name, i.kind),
      annotations: {
        'wb-cap/mem-limit-mi': String(i.resources.memLimitMi),
        'wb-cap/enlarge-step': String(i.enlargeStep),
        // Kubernetes has no per-Pod pids field: the node's podPidsLimit enforces it; RNR may apply
        // HARNESS_PIDS_LIMIT to the CLI as well (D-13.9).
        'wb-cap/pids-limit': String(i.resources.pidsLimit),
      },
    },
    spec: {
      ...podBase(cfg, deadline),
      ...(bundle ? { initContainers: [bundleInit(i.bundleRef, cfg)] } : {}),
      containers: [
        {
          name: WORKSPACE_CONTAINER,
          image: i.imageRef,
          imagePullPolicy: 'IfNotPresent',
          ...(i.command
            ? { command: i.command }
            : i.warm
              ? { command: warmCommand(cfg) }
              : host
                ? { args: cfg.sessionHost.args }
                : {}),
          env: [
            { name: 'HOME', value: '/home/agent' },
            { name: 'TMPDIR', value: '/tmp' },
            { name: 'HARNESS_WORKSPACE', value: i.name },
            { name: 'HARNESS_PIDS_LIMIT', value: String(i.resources.pidsLimit) },
            // RNR inv 5: the uid the runner (root) drops the Agent CLI to; without it the runner refuses to start.
            { name: 'RNR_AGENT_UID', value: String(cfg.runner.uid) },
            { name: 'RNR_AGENT_GID', value: String(cfg.runner.gid) },
            ...(i.warm ? [{ name: 'RNR_HARNESS_DIR', value: WARM_HARNESS_DIR }] : []),
            ...(i.attemptId ? [{ name: 'HARNESS_ATTEMPT_ID', value: i.attemptId }] : []),
          ],
          resources: resourcesBlock(i.resources),
          securityContext: runnerSecurity(),
          volumeMounts: [
            ...(bundle ? [{ name: 'harness-bundle', mountPath: BUNDLE_DIR, readOnly: true }] : []),
            ...(i.warm
              ? []
              : credItems.map((c) => ({
                  name: 'cred',
                  mountPath: `/harness/${c.path}`,
                  subPath: c.path,
                  readOnly: true,
                }))),
            { name: 'work', mountPath: '/work' },
            { name: 'home', mountPath: '/home/agent' },
            { name: 'spool', mountPath: '/spool' },
            { name: 'tmp', mountPath: '/tmp' },
            { name: 'target-config', mountPath: '/harness/target-config' },
            ...(i.warm ? [{ name: 'live', mountPath: WARM_HARNESS_DIR }] : []),
            ...(i.depCache
              ? [{ name: 'deps-cache', mountPath: DEPS_CACHE_DIR, readOnly: i.depCache.readOnly }]
              : []),
          ],
        },
      ],
      volumes: [
        ...(bundle ? [{ name: 'harness-bundle', emptyDir: {} }] : []),
        ...(i.warm
          ? []
          : [
              {
                name: 'cred',
                secret: { secretName: `${i.name}-cred`, defaultMode: 0o400, items: credItems },
              },
            ]),
        ...empty.map((n) => ({
          name: n,
          emptyDir: n === 'live' ? { medium: 'Memory', sizeLimit: '16Mi' } : {},
        })),
        ...(i.depCache
          ? [
              {
                name: 'deps-cache',
                persistentVolumeClaim: {
                  claimName: i.depCache.claim,
                  readOnly: i.depCache.readOnly,
                },
              },
            ]
          : []),
      ],
    },
  }
}

export function credentialSecret(
  name: string,
  namespace: string,
  schema: string,
  data: Record<string, string>,
): K8sObject {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'Opaque',
    metadata: {
      name: `${name}-cred`,
      namespace,
      labels: { ...ownLabels(schema), [LABEL_WORKSPACE]: name },
    },
    stringData: data,
  }
}

// Per-Run dependency cache volume (K-098): one PVC per Run, deleted when the Run ends.
export function depCacheClaimName(schema: string, runId: string): string {
  return workspaceName(schema, runId, 'pod').replace(/^ws-/, 'deps-')
}

export function depCachePvc(
  schema: string,
  runId: string,
  namespace: string,
  sizeMi: number,
): K8sObject {
  const name = depCacheClaimName(schema, runId)
  return {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: { name, namespace, labels: { ...ownLabels(schema), [LABEL_WORKSPACE]: name } },
    spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: `${sizeMi}Mi` } } },
  }
}

// The image probe (K-100): the image itself, no bundle, no credentials, deny-all egress, pulled only
// if not present on the node. Exits 0 iff git is present and 1..maxAgentClis Agent CLIs are on PATH.
export function probeCommand(cfg: CapConfig): string[] {
  const clis = cfg.probe.agentClis.map((c) => c.replace(/[^a-zA-Z0-9_-]/g, '')).join(' ')
  const max = Math.max(1, Math.floor(cfg.probe.maxAgentClis))
  return [
    'sh',
    '-c',
    `command -v git >/dev/null || { echo 'git missing'; exit 2; }; n=0; for c in ${clis}; do command -v "$c" >/dev/null && n=$((n+1)); done; [ "$n" -ge 1 ] && [ "$n" -le ${max} ] || { echo "agent CLIs on PATH: $n"; exit 3; }`,
  ]
}

export function probePod(
  name: string,
  namespace: string,
  schema: string,
  imageRef: string,
  cfg: CapConfig,
): K8sObject {
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name, namespace, labels: labels(schema, name, 'probe') },
    spec: {
      ...podBase(cfg, cfg.probe.timeoutSec + 60),
      containers: [
        {
          name: WORKSPACE_CONTAINER,
          image: imageRef,
          imagePullPolicy: 'IfNotPresent',
          command: probeCommand(cfg),
          resources: {
            requests: { cpu: '100m', memory: '128Mi' },
            limits: { cpu: '500m', memory: '512Mi', 'ephemeral-storage': '256Mi' },
          },
          securityContext: plainSecurity(cfg),
          terminationMessagePolicy: 'FallbackToLogsOnError',
        },
      ],
    },
  }
}

export const PROBE_RESOURCES: Resources = {
  cpuRequestMilli: 100,
  cpuLimitMilli: 500,
  memRequestMi: 128,
  memLimitMi: 512,
  pidsLimit: 256,
  ephemeralRequestMi: 0,
  ephemeralLimitMi: 256,
}

// ---------- reading a Pod back ----------

export interface PodObservation {
  phase: string
  unschedulableSinceMs: number | null
  waitingReason: string | null
  terminated: { reason: string; exitCode: number; message: string } | null
  oomKilled: boolean
  evicted: boolean
  memLimitMi: number | null
  createdAtMs: number | null
  deleting: boolean
}

type ContainerStatus = {
  name?: string
  state?: {
    waiting?: { reason?: string }
    terminated?: { reason?: string; exitCode?: number; message?: string }
  }
  lastState?: { terminated?: { reason?: string; exitCode?: number; message?: string } }
}

export function observePod(pod: K8sObject): PodObservation {
  const status = (pod.status ?? {}) as {
    phase?: string
    reason?: string
    conditions?: Array<{
      type?: string
      status?: string
      reason?: string
      lastTransitionTime?: string
    }>
    containerStatuses?: ContainerStatus[]
    initContainerStatuses?: ContainerStatus[]
  }
  const spec = (pod.spec ?? {}) as {
    containers?: Array<{ name?: string; resources?: { limits?: Record<string, string> } }>
  }
  const meta = (pod.metadata ?? {}) as { creationTimestamp?: string; deletionTimestamp?: string }
  const unsched = (status.conditions ?? []).find(
    (c) => c.type === 'PodScheduled' && c.status === 'False' && c.reason === 'Unschedulable',
  )
  const all = [...(status.initContainerStatuses ?? []), ...(status.containerStatuses ?? [])]
  const main = (status.containerStatuses ?? []).find((c) => c.name === WORKSPACE_CONTAINER)
  const waiting = all.map((c) => c.state?.waiting?.reason).find((r) => r) ?? null
  const term = main?.state?.terminated ?? main?.lastState?.terminated
  const oomKilled = all.some(
    (c) => (c.state?.terminated ?? c.lastState?.terminated)?.reason === 'OOMKilled',
  )
  const lim = spec.containers?.find((c) => c.name === WORKSPACE_CONTAINER)?.resources?.limits
    ?.memory
  const limBytes = memoryBytes(lim)
  return {
    phase: status.phase ?? 'Unknown',
    unschedulableSinceMs: unsched ? Date.parse(unsched.lastTransitionTime ?? '') || null : null,
    waitingReason: waiting,
    terminated: term
      ? { reason: term.reason ?? '', exitCode: term.exitCode ?? -1, message: term.message ?? '' }
      : null,
    oomKilled,
    evicted: status.reason === 'Evicted',
    memLimitMi: limBytes === null ? null : Math.round(limBytes / 2 ** 20),
    createdAtMs: meta.creationTimestamp ? Date.parse(meta.creationTimestamp) : null,
    deleting: !!meta.deletionTimestamp,
  }
}

// ---------- image pull classification (K-297, Q-006): structured event reasons only, never text ----------

export type PullCause = 'registry-5xx' | 'missing' | 'auth' | 'stalled'

export function pullFailing(obs: PodObservation, eventReasons: readonly string[]): boolean {
  const bad = ['ErrImagePull', 'ImagePullBackOff', 'InvalidImageName']
  return (
    (obs.waitingReason !== null && bad.includes(obs.waitingReason)) ||
    eventReasons.some((r) => bad.includes(r))
  )
}

// The registry's answer decides: 404 -> missing, 401/403 -> auth, anything transient -> registry-5xx.
export function classifyPull(probeReason: string | null): PullCause {
  if (probeReason === null) return 'registry-5xx' // registry says pullable: node-side, transient
  if (probeReason === 'core/external:not-found' || probeReason === 'core/external:malformed')
    return 'missing'
  if (
    probeReason === 'core/external:credential-rejected' ||
    probeReason === 'core/external:scope-rejected'
  )
    return 'auth'
  return 'registry-5xx'
}

export function pullStalled(
  eventReasons: readonly string[],
  pendingForSec: number,
  deadlineSec: number,
): boolean {
  return (
    pendingForSec > deadlineSec &&
    eventReasons.includes('Pulling') &&
    !eventReasons.includes('Pulled')
  )
}

export function pullOob(cause: PullCause): OobEvidence {
  return { kind: 'image-pull', cause }
}
