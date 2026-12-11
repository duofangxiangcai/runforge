import { readFileSync } from 'node:fs'
import { Logger } from '@nestjs/common'
import { errorMessage } from '../../../../core/util/error-message'
import { registerSecret } from '../mask'
import { ABSENT_RESPONSE, failedRead, read, spec } from '../port-support'
import {
  ExtPortError,
  type CallContext,
  type FailureEvidence,
  type OutboundWrapper,
  type PortRead,
  type RawResponse,
  type WrapperResult,
} from '../types'
import { resolveK8sConnection, tokenReader, type K8sConnection } from './k8s-connection'
import { cpuMilli, memoryBytes } from './k8s-quantity'
import {
  createExecSocketOpener,
  createHttpsRequest,
  displayServer,
  type ExecSocket,
  type ExecSocketOpener,
  type K8sRequestFn,
} from './k8s-transport'

// ClusterPort (EXT §2.3), subject `cluster` (+ `registry` for image probes). Plain HTTP on the API
// server through the copied k8s transport (no client library, see k8s-transport.ts). CAP polls
// events instead of watching.

export type K8sObject = Record<string, unknown> & {
  apiVersion?: string
  kind?: string
  metadata?: {
    name?: string
    namespace?: string
    labels?: Record<string, string>
    [k: string]: unknown
  }
}
export type K8sEvent = K8sObject
export type ExecStream = ExecSocket

export interface NodeCapacity {
  nodes: Array<{
    name: string
    allocatable: { cpuMilli: number; memoryBytes: number }
    conditions: Record<string, string>
    nonOwnRequests: { cpuMilli: number; memoryBytes: number } // pods outside the own namespace
  }>
}

export interface ClusterPort {
  apply(obj: K8sObject, ctx: CallContext): Promise<WrapperResult<void>>
  get(kind: string, ns: string, name: string, ctx: CallContext): Promise<PortRead<K8sObject>>
  list(
    kind: string,
    ns: string,
    labels: Record<string, string>,
    ctx: CallContext,
  ): Promise<PortRead<K8sObject[]>>
  delete(kind: string, ns: string, name: string, ctx: CallContext): Promise<WrapperResult<void>>
  nodeCapacity(ctx: CallContext): Promise<PortRead<NodeCapacity>>
  events(ns: string, involvedName: string, ctx: CallContext): Promise<PortRead<K8sEvent[]>>
  podMetrics(
    ns: string,
    labels: Record<string, string>,
    ctx: CallContext,
  ): Promise<PortRead<{ name: string; workingSetMi: number }[]>>
  // tty false: a binary-safe stdin (no line discipline, no echo), for secrets handed over on stdin (CAP warm claim).
  exec(
    ns: string,
    name: string,
    cmd: string[],
    ctx: CallContext,
    opts?: { tty?: boolean },
  ): Promise<WrapperResult<ExecStream>>
  // The last `tailBytes` of a Pod container's log (K-093: saved before a Workspace is reclaimed).
  logs(
    ns: string,
    name: string,
    tailBytes: number,
    ctx: CallContext,
    container?: string,
  ): Promise<PortRead<string>>
  probeImage(ref: string, ctx: CallContext): Promise<PortRead<{ pullable: true }>>
}

export const CLUSTER_PORT = Symbol('CLUSTER_PORT')

// kind → API path and plural. Namespaced unless `cluster`.
const KINDS: Record<string, { base: string; plural: string; cluster?: true }> = {
  Pod: { base: '/api/v1', plural: 'pods' },
  ConfigMap: { base: '/api/v1', plural: 'configmaps' },
  Secret: { base: '/api/v1', plural: 'secrets' },
  Service: { base: '/api/v1', plural: 'services' },
  ServiceAccount: { base: '/api/v1', plural: 'serviceaccounts' },
  PersistentVolumeClaim: { base: '/api/v1', plural: 'persistentvolumeclaims' },
  Event: { base: '/api/v1', plural: 'events' },
  ResourceQuota: { base: '/api/v1', plural: 'resourcequotas' },
  LimitRange: { base: '/api/v1', plural: 'limitranges' },
  Namespace: { base: '/api/v1', plural: 'namespaces', cluster: true },
  Node: { base: '/api/v1', plural: 'nodes', cluster: true },
  Job: { base: '/apis/batch/v1', plural: 'jobs' },
  Deployment: { base: '/apis/apps/v1', plural: 'deployments' },
  NetworkPolicy: { base: '/apis/networking.k8s.io/v1', plural: 'networkpolicies' },
  // CAP: node-IP egress under Cilium (ipBlock does not match the host entity without policy-cidr-match-mode=nodes).
  CiliumNetworkPolicy: { base: '/apis/cilium.io/v2', plural: 'ciliumnetworkpolicies' },
}

export interface ClusterConfig {
  conn: K8sConnection
  request: K8sRequestFn
  openExec: ExecSocketOpener
  registry?: { username: string; password: string }
}

const logger = new Logger('ClusterPort')

export function readClusterConfig(env: Record<string, string | undefined>): ClusterConfig | null {
  const namespace = env.EXT_K8S_NAMESPACE ?? env.HARNESS_K8S_NAMESPACE
  const kubeconfig = env.EXT_K8S_KUBECONFIG ?? env.HARNESS_K8S_KUBECONFIG
  if (!namespace || (!kubeconfig && !env.KUBERNETES_SERVICE_HOST)) return null
  const readFile = (p: string): string => readFileSync(p, 'utf8')
  try {
    const conn = resolveK8sConnection(
      { namespace, ...(kubeconfig ? { kubeconfig } : {}) },
      env,
      readFile,
    )
    registerSecret(conn.token)
    const token = tokenReader(conn, readFile)
    const user = env.EXT_REGISTRY_USERNAME?.trim()
    const pass = env.EXT_REGISTRY_PASSWORD
    registerSecret(pass)
    logger.log(`cluster ${displayServer(conn.server)}, own namespace ${namespace}`)
    return {
      conn,
      request: createHttpsRequest(conn, undefined, undefined, token),
      openExec: createExecSocketOpener(conn, undefined, token),
      ...(user && pass ? { registry: { username: user, password: pass } } : {}),
    }
  } catch (err) {
    logger.error(`cluster port unconfigured: ${errorMessage(err)}`)
    return null
  }
}

export class K8sClusterPort implements ClusterPort {
  constructor(
    private readonly cfg: ClusterConfig | null,
    private readonly w: OutboundWrapper,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async apply(obj: K8sObject, ctx: CallContext): Promise<WrapperResult<void>> {
    const kind = obj.kind ?? ''
    const ns = obj.metadata?.namespace ?? ''
    const path = this.collection(kind, ns)
    if (typeof path !== 'string') return path
    return this.w.call(
      spec('cluster', 'apply', 'write', async () => {
        const r = await this.cfg!.request({ method: 'POST', path, body: obj })
        // create is idempotent by name: AlreadyExists = done.
        if (r.status === 409 || ok(r.status)) return { ok: true, value: undefined }
        return fail(r)
      }),
      ctx,
    )
  }

  get(kind: string, ns: string, name: string, ctx: CallContext): Promise<PortRead<K8sObject>> {
    const path = this.collection(kind, ns)
    if (typeof path !== 'string') return Promise.resolve(asRead(path))
    return read(
      this.w,
      spec('cluster', 'get', 'read', async () => {
        const r = await this.cfg!.request({ method: 'GET', path: `${path}/${seg(name)}` })
        if (r.status === 404) return ABSENT_RESPONSE
        return ok(r.status) ? { ok: true, value: JSON.parse(r.body) as K8sObject } : fail(r)
      }),
      ctx,
    )
  }

  // A 404 on a list means the namespace or API group is missing, never "no items": it fails.
  list(
    kind: string,
    ns: string,
    labels: Record<string, string>,
    ctx: CallContext,
  ): Promise<PortRead<K8sObject[]>> {
    const path = this.collection(kind, ns)
    if (typeof path !== 'string') return Promise.resolve(asRead(path))
    return read(
      this.w,
      spec('cluster', 'list', 'read', async () => this.items(`${path}${selector(labels)}`)),
      ctx,
    )
  }

  async delete(
    kind: string,
    ns: string,
    name: string,
    ctx: CallContext,
  ): Promise<WrapperResult<void>> {
    const path = this.collection(kind, ns)
    if (typeof path !== 'string') return path
    return this.w.call(
      spec('cluster', 'delete', 'write', async () => {
        // Background propagation: an orphaned Pod of a deleted Job would keep holding node quota.
        const r = await this.cfg!.request({
          method: 'DELETE',
          path: `${path}/${seg(name)}?propagationPolicy=Background`,
        })
        return r.status === 404 || ok(r.status) ? { ok: true, value: undefined } : fail(r)
      }),
      ctx,
    )
  }

  nodeCapacity(ctx: CallContext): Promise<PortRead<NodeCapacity>> {
    if (!this.cfg) return Promise.resolve(unconfigured('nodeCapacity'))
    const own = this.cfg.conn.namespace
    return read(
      this.w,
      spec('cluster', 'nodeCapacity', 'read', async () => {
        const nodes = await this.items('/api/v1/nodes')
        if (!nodes.ok) return nodes
        const pods = await this.items(
          `/api/v1/pods?fieldSelector=${encodeURIComponent('status.phase!=Succeeded,status.phase!=Failed')}`,
        )
        if (!pods.ok) return pods
        const req = new Map<string, { cpuMilli: number; memoryBytes: number }>()
        for (const p of pods.value) {
          if (p.metadata?.namespace === own) continue
          const specP = (
            p as {
              spec?: {
                nodeName?: string
                containers?: Array<{ resources?: { requests?: Record<string, string> } }>
              }
            }
          ).spec
          const node = specP?.nodeName
          if (!node) continue
          const acc = req.get(node) ?? { cpuMilli: 0, memoryBytes: 0 }
          for (const c of specP?.containers ?? []) {
            acc.cpuMilli += cpuMilli(c.resources?.requests?.cpu) ?? 0
            acc.memoryBytes += memoryBytes(c.resources?.requests?.memory) ?? 0
          }
          req.set(node, acc)
        }
        return {
          ok: true,
          value: {
            nodes: nodes.value.map((n) => {
              const st = (
                n as {
                  status?: {
                    allocatable?: Record<string, string>
                    conditions?: Array<{ type?: string; status?: string }>
                  }
                }
              ).status
              const name = n.metadata?.name ?? ''
              return {
                name,
                allocatable: {
                  cpuMilli: cpuMilli(st?.allocatable?.cpu) ?? 0,
                  memoryBytes: memoryBytes(st?.allocatable?.memory) ?? 0,
                },
                conditions: Object.fromEntries(
                  (st?.conditions ?? []).map((c) => [c.type ?? '', c.status ?? '']),
                ),
                nonOwnRequests: req.get(name) ?? { cpuMilli: 0, memoryBytes: 0 },
              }
            }),
          },
        }
      }),
      ctx,
    )
  }

  events(ns: string, involvedName: string, ctx: CallContext): Promise<PortRead<K8sEvent[]>> {
    if (!this.cfg) return Promise.resolve(unconfigured('events'))
    return read(
      this.w,
      spec('cluster', 'events', 'read', async () =>
        this.items(
          `/api/v1/namespaces/${seg(ns)}/events?fieldSelector=${encodeURIComponent(`involvedObject.name=${involvedName}`)}`,
        ),
      ),
      ctx,
    )
  }

  podMetrics(
    ns: string,
    labels: Record<string, string>,
    ctx: CallContext,
  ): Promise<PortRead<{ name: string; workingSetMi: number }[]>> {
    if (!this.cfg) return Promise.resolve(unconfigured('podMetrics'))
    return read(
      this.w,
      spec('cluster', 'podMetrics', 'read', async () => {
        const path = `/apis/metrics.k8s.io/v1beta1/namespaces/${seg(ns)}/pods${selector(labels)}`
        // No metrics API served (k3s started with --disable metrics-server): absent, not a cluster failure,
        // so it neither trips the cluster breaker nor logs every tick; CAP then sizes without working sets.
        const res = await this.cfg!.request({ method: 'GET', path })
        if (res.status === 404) return ABSENT_RESPONSE
        if (!ok(res.status)) return fail(res)
        const list = JSON.parse(res.body) as { items?: unknown }
        const items = Array.isArray(list.items) ? (list.items as K8sObject[]) : []
        return {
          ok: true,
          value: items.map((m) => {
            const cs =
              (m as { containers?: Array<{ usage?: { memory?: string } }> }).containers ?? []
            const bytes = cs.reduce((s, c) => s + (memoryBytes(c.usage?.memory) ?? 0), 0)
            return { name: m.metadata?.name ?? '', workingSetMi: Math.round(bytes / 2 ** 20) }
          }),
        }
      }),
      ctx,
    )
  }

  async exec(
    ns: string,
    name: string,
    cmd: string[],
    ctx: CallContext,
    opts?: { tty?: boolean },
  ): Promise<WrapperResult<ExecStream>> {
    if (!this.cfg)
      return {
        ok: false,
        reason: 'core/plugin-host:port-unconfigured',
        evidence: ev('exec', 'cluster is not configured'),
        maybeApplied: false,
      }
    const q = [
      'stdin=true',
      'stdout=true',
      'stderr=true',
      `tty=${opts?.tty ?? true}`,
      ...cmd.map((c) => `command=${encodeURIComponent(c)}`),
    ].join('&')
    return this.w.call(
      spec('cluster', 'exec', 'write', async () => ({
        ok: true,
        value: this.cfg!.openExec(`/api/v1/namespaces/${seg(ns)}/pods/${seg(name)}/exec?${q}`),
      })),
      ctx,
    )
  }

  logs(
    ns: string,
    name: string,
    tailBytes: number,
    ctx: CallContext,
    container?: string,
  ): Promise<PortRead<string>> {
    if (!this.cfg) return Promise.resolve(unconfigured('logs'))
    const q = [
      `tailLines=${LOG_TAIL_LINES}`,
      ...(container ? [`container=${encodeURIComponent(container)}`] : []),
    ].join('&')
    return read(
      this.w,
      spec('cluster', 'logs', 'read', async () => {
        const r = await this.cfg!.request({
          method: 'GET',
          path: `/api/v1/namespaces/${seg(ns)}/pods/${seg(name)}/log?${q}`,
        })
        if (r.status === 404) return ABSENT_RESPONSE
        if (!ok(r.status)) return fail(r)
        return { ok: true, value: tailOf(r.body, tailBytes) }
      }),
      ctx,
    )
  }

  // Registry v2 manifest HEAD; a Bearer challenge is answered with the registry's token endpoint.
  // Missing (404) / auth (401/403) → config; 5xx → transient (EXT §4.2 registry row).
  probeImage(ref: string, ctx: CallContext): Promise<PortRead<{ pullable: true }>> {
    const p = parseImageRef(ref)
    if (!p)
      return Promise.resolve(
        failedRead(
          'registry',
          'probeImage',
          'core/external:malformed',
          `not an image reference: ${ref}`,
        ),
      )
    const creds = this.cfg?.registry
    return read(
      this.w,
      spec(
        'registry',
        'probeImage',
        'probe',
        async (signal): Promise<RawResponse<{ pullable: true }>> => {
          const url = `https://${p.host}/v2/${p.repo}/manifests/${p.reference}`
          const accept = [
            'application/vnd.oci.image.index.v1+json',
            'application/vnd.oci.image.manifest.v1+json',
            'application/vnd.docker.distribution.manifest.list.v2+json',
            'application/vnd.docker.distribution.manifest.v2+json',
          ].join(', ')
          const basic = creds
            ? `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}`
            : undefined
          let res = await this.fetchFn(url, {
            method: 'HEAD',
            headers: { Accept: accept, ...(basic ? { Authorization: basic } : {}) },
            signal,
          })
          const challenge = res.headers.get('www-authenticate')
          if (res.status === 401 && challenge && /^bearer/i.test(challenge)) {
            const params = Object.fromEntries(
              [...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]),
            )
            if (!params.realm)
              throw new ExtPortError(
                'core/external:malformed',
                'registry bearer challenge without realm',
              )
            const tokUrl = new URL(params.realm)
            if (params.service) tokUrl.searchParams.set('service', params.service)
            tokUrl.searchParams.set('scope', params.scope ?? `repository:${p.repo}:pull`)
            const tr = await this.fetchFn(tokUrl, {
              headers: basic ? { Authorization: basic } : {},
              signal,
            })
            if (!tr.ok)
              return {
                ok: false,
                status: tr.status,
                error: `registry token endpoint answered ${tr.status}`,
              }
            const tj = (await tr.json()) as { token?: string; access_token?: string }
            const bearer = tj.token ?? tj.access_token ?? ''
            registerSecret(bearer)
            res = await this.fetchFn(url, {
              method: 'HEAD',
              headers: { Accept: accept, Authorization: `Bearer ${bearer}` },
              signal,
            })
          }
          if (res.ok) return { ok: true, value: { pullable: true } }
          return {
            ok: false,
            status: res.status,
            error: `registry answered ${res.status} for ${ref}`,
          }
        },
      ),
      ctx,
    )
  }

  private collection(kind: string, ns: string): string | WrapperResult<never> {
    if (!this.cfg)
      return {
        ok: false,
        reason: 'core/plugin-host:port-unconfigured',
        evidence: ev(kind, 'cluster is not configured'),
        maybeApplied: false,
      }
    const k = KINDS[kind]
    if (!k)
      return {
        ok: false,
        reason: 'core/external:malformed',
        evidence: ev(kind, `unsupported kind ${kind}`),
        maybeApplied: false,
      }
    if (k.cluster) return `${k.base}/${k.plural}`
    if (!ns)
      return {
        ok: false,
        reason: 'core/external:malformed',
        evidence: ev(kind, `${kind} needs a namespace`),
        maybeApplied: false,
      }
    return `${k.base}/namespaces/${seg(ns)}/${k.plural}`
  }

  private async items(path: string): Promise<RawResponse<K8sObject[]>> {
    const r = await this.cfg!.request({ method: 'GET', path })
    if (!ok(r.status)) return fail(r)
    const list = JSON.parse(r.body) as { items?: unknown }
    return { ok: true, value: Array.isArray(list.items) ? (list.items as K8sObject[]) : [] }
  }
}

export function parseImageRef(
  ref: string,
): { host: string; repo: string; reference: string } | null {
  const m =
    /^(?:([^/]+[.:][^/]*|localhost)\/)?([a-z0-9._/-]+?)(?::([\w.-]+))?(?:@(sha256:[a-f0-9]{64}))?$/.exec(
      ref.trim(),
    )
  if (!m || (!m[3] && !m[4] && !m[2])) return null
  const host = m[1] ?? 'registry-1.docker.io'
  const repo = !m[1] && !m[2].includes('/') ? `library/${m[2]}` : m[2]
  return { host, repo, reference: m[4] ?? m[3] ?? 'latest' }
}

const LOG_TAIL_LINES = 5_000

// The last `max` bytes of `text`, cut at a character boundary.
export function tailOf(text: string, max: number): string {
  const b = Buffer.from(text, 'utf8')
  if (b.length <= max) return text
  return b
    .subarray(b.length - max)
    .toString('utf8')
    .replace(/^\uFFFD+/, '')
}

function ok(status: number): boolean {
  return status >= 200 && status < 300
}

function fail(r: { status: number; body: string }): RawResponse<never> {
  let msg = r.body.slice(0, 300)
  try {
    msg = String((JSON.parse(r.body) as { message?: unknown }).message ?? msg)
  } catch {
    // not JSON
  }
  return { ok: false, status: r.status, error: msg }
}

function seg(s: string): string {
  return encodeURIComponent(s)
}

function selector(labels: Record<string, string>): string {
  const sel = Object.entries(labels)
    .map(([k, v]) => `${k}=${v}`)
    .join(',')
  return sel ? `?labelSelector=${encodeURIComponent(sel)}` : ''
}

function ev(op: string, error: string): FailureEvidence {
  return {
    subject: 'cluster',
    op,
    error,
    tries: 0,
    at: new Date().toISOString() as FailureEvidence['at'],
  }
}

function asRead<T>(w: WrapperResult<never>): PortRead<T> {
  return w.ok ? unconfigured('?') : { kind: 'failed', reason: w.reason, evidence: w.evidence }
}

function unconfigured<T>(op: string): PortRead<T> {
  return failedRead(
    'cluster',
    op,
    'core/plugin-host:port-unconfigured',
    'cluster is not configured',
  )
}
