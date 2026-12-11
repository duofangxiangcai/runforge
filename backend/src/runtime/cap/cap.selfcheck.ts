// CAP selfcheck. Run from backend/ with required env/DB:
//   set -a && . ./.env && set +a && npx ts-node --transpile-only src/runtime/cap/cap.selfcheck.ts
// Part 1 is pure (pool math, overcommit, shed, OOM, NetworkPolicy, pull classifier). Part 2 runs the
// service against the dev Postgres in a throw-away schema (sc_*, withScratchSchema) with a fake ClusterPort.
// Invariants covered (CAP component file):
//   pool math: host budget before overcommit (D-13.9), Σ lim <= level × allowance (inv 4), admitNext order,
//     perRunMax, Run-holding-nothing first (K-300), admission property under random arrivals (Q-003)
//   overcommit (K-298, K-295), shed level (P4), OOM enlarge once per re-entry (K-063, K-064)
//   NetworkPolicy deny-all default and no vendor/registry host (D-13.3, FF-23); NetworkPolicy before the Pod
//     (inv 10), hardened Pod (inv 9), only CHOWN/SETUID/SETGID added
//   service (Part 2): queueing counts nothing (K-290), oversize refused with an alert (CP7), unreadable cluster
//     guesses nothing (K-072/K-073), revokeRun clears every Workspace + grant (FF-22, inv 13), transient
//     provision failure (W2), dependency cache RW/RO/cold (K-098), warm pool claim + cold fallback (K-084, W23)
//   Part 3 (CAP_E2E=1 + CAP_E2E_APP_SCHEMA=1): real runner Workspace on k3s; DB_HOST is deployer-configured;
//     writing the live app schema requires the explicit opt-in; own rows removed
// Miscellaneous checks (names K-082, terminal targets K-097, pull classifier K-297) close Part 1.
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { applySchemas } from '../../engine/shell'
import { skipPart, withScratchSchema } from '../../engine/shell/scratch-schema'
import type { ClusterPort, K8sObject } from '../../edges/ext/ports/cluster/cluster.port'
import {
  DEFAULT_CAP_CONFIG,
  backendEndpoint,
  readCapConfig,
  validateCapConfig,
  type CapConfig,
} from './cap.config'
import { CapLoops } from './cap-loops'
import './cap.schema'
import type { WorkspaceRequest } from './cap.types'
import { CapacityService } from './capacity.service'
import { Retention } from '../../edges/sto/retention'
import { forbiddenAddress } from './debug-terminal'
import { K8sClusterPort, readClusterConfig } from '../../edges/ext/ports/cluster/cluster.port'
import { OutboundWrapperService } from '../../edges/ext/ports/outbound-wrapper'
import {
  classifyPull,
  networkPolicy,
  LABEL_WORKSPACE,
  ownLabels,
  probePod,
  pullStalled,
  workspaceName,
  warmCommand,
  fencePolicies,
} from './pod-manifest'
import { exportDeps, installDeps } from '../../runner/rnr/deps'
import { AttemptTokens } from '../../runner/rnr/server/attempt-tokens'
import { GitLabGitHost, readGitLabBotConfig } from '../../edges/ext/ports/gitlab/gitlab-git-host'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  admitNext,
  allowanceOf,
  EMPTY_HELD,
  fits,
  maxAdmissible,
  nextShedLevel,
  proposeOom,
  resourcesFor,
  stepOvercommit,
  type Candidate,
} from './pool'

const MI = 2 ** 20
const cfg: CapConfig = JSON.parse(JSON.stringify(DEFAULT_CAP_CONFIG))
cfg.registries = ['reg.test/platform']
cfg.gitBaseUrl = 'http://git.test'
cfg.runner.bundleRef = 'reg.test/platform/bundle:1'
cfg.runner.backendBaseUrl = 'http://backend.test:3002/api'
// Allocatable that leaves an own allowance of exactly 5000 Mi / 8000 m (tenants 9728 + guaranteed
// 4096 + reserve 2560 Mi; tenants 4000 + guaranteed 2000 m are subtracted first).
const NODE = {
  allocCpuMilli: 14000,
  allocMemBytes: (5000 + 9728 + 4096 + 2560) * MI,
  nonOwnCpuMilli: 0,
  nonOwnMemBytes: 0,
}

function probeCommandText(): string {
  return (
    probePod('p', 'ns', 'app', 'i', cfg).spec as { containers: Array<{ command: string[] }> }
  ).containers[0].command.join(' ')
}

function part1(): void {
  validateCapConfig(cfg)
  // Required runner wiring fails at boot, not in the first Attempt Pod.
  const broken = (patch: (c: CapConfig) => void): void => {
    const c: CapConfig = JSON.parse(JSON.stringify(cfg))
    patch(c)
    assert.throws(() => validateCapConfig(c))
  }
  broken((c) => (c.runner.bundleRef = ''))
  broken((c) => (c.runner.bundleRef = 'elsewhere.test/runner:1'))
  broken((c) => (c.gitBaseUrl = null))
  broken((c) => (c.runner.backendBaseUrl = 'http://10.0.0.5:3002/api'))
  validateCapConfig({
    ...cfg,
    runner: { ...cfg.runner, backendBaseUrl: 'http://10.0.0.5:3002/api' },
    ciliumHostIps: ['10.0.0.5'],
  })
  assert.deepEqual(backendEndpoint(cfg), { host: 'backend.test', port: 3002 })
  assert.throws(() =>
    readCapConfig({
      CAP_REGISTRIES: 'reg.test/platform',
      RUNNER_BUNDLE_REF: 'reg.test/platform/r:1',
      CAP_GIT_BASE_URL: 'http://git.test',
      TOOLCHAIN_IMAGE_REGISTRY: 'other.test/tc',
    }),
  )
  const rc = readCapConfig({
    CAP_REGISTRIES: 'reg.test/platform',
    RUNNER_BUNDLE_REF: 'reg.test/platform/r:1',
    CAP_GIT_BASE_URL: 'http://git.test',
    TOOLCHAIN_IMAGE_REGISTRY: 'reg.test/platform/tc',
    CAP_K8S_NAMESPACE: 'ns1',
  })
  assert.equal(
    rc.runner.backendBaseUrl,
    'http://wb-backend.ns1.svc:3002/api',
    'default backend = the namespace wb-backend Service',
  )
  // Host budget: subtracted before overcommit (D-13.9); unreadable -> fallbackCeiling (K-294).
  const a = allowanceOf(NODE, cfg)
  assert.deepEqual(a, { cpuMilli: 8000, memMi: 5000, fallback: false })
  assert.deepEqual(allowanceOf(null, cfg), { ...cfg.hostBudget.fallbackCeiling, fallback: true })
  const light = resourcesFor(cfg, 'light', 0, null)
  assert.equal(light.memRequestMi, 1024)
  assert.equal(light.memLimitMi, 2048)
  assert.equal(
    resourcesFor(cfg, 'light', 0, 1500).memRequestMi,
    1500,
    'learned p95 raises the request (K-298)',
  )
  assert.equal(resourcesFor(cfg, 'light', 9, null).memLimitMi, 4096, 'enlarge capped at memCapMi')
  // Σ lim ≤ level × allowance (inv 4): two lights fit at 1.00, a third only at 1.25.
  const two = { cpuReq: 1000, memReq: 2048, memLim: 4096 }
  assert.equal(fits(two, light, a, 1), false)
  assert.equal(fits(two, light, a, 1.25), true)
  assert.equal(maxAdmissible(cfg, a, 1)?.memLimitMi, 4096)
  assert.equal(maxAdmissible(cfg, { cpuMilli: 8000, memMi: 1000, fallback: false }, 1), null)

  // admitNext: attempt before other kinds, perRunMax, image-unprobed, shed busy, backfill lock.
  const c = (id: string, over: Partial<Candidate> = {}): Candidate => ({
    id,
    kind: 'attempt',
    kindRank: 0,
    runId: id[0],
    enteredAtMs: 0,
    deadlineAtMs: null,
    resources: light,
    imageOk: true,
    ...over,
  })
  const ctx = {
    nowMs: 60_000,
    held: EMPTY_HELD,
    allowance: a,
    level: 1,
    shedLevel: 0,
    perRunMax: 2,
    backfillLockMs: 15 * 60_000,
    runHeld: new Map<string, number>(),
    runLastAdmittedMs: new Map<string, number>(),
  }
  assert.equal(
    admitNext([c('Xadv', { kind: 'advisor', kindRank: 1, enteredAtMs: -1 }), c('A1')], ctx).admit,
    'A1',
  )
  const prm = admitNext([c('A1')], { ...ctx, runHeld: new Map([['A', 2]]) })
  assert.equal(prm.admit, null)
  assert.equal(prm.causes.get('A1'), 'per-run-max')
  assert.equal(admitNext([c('A1', { imageOk: false })], ctx).causes.get('A1'), 'image-unprobed')
  const shed = admitNext([c('Xd', { kind: 'docs-run', kindRank: 1, deadlineAtMs: 1 })], {
    ...ctx,
    shedLevel: 2,
  })
  assert.deepEqual(shed.busy, ['Xd'])
  // A Run holding nothing goes before a Run that already holds one (K-300).
  assert.equal(
    admitNext([c('A2', { enteredAtMs: 0 }), c('B1', { enteredAtMs: 10 })], {
      ...ctx,
      runHeld: new Map([['A', 1]]),
    }).admit,
    'B1',
  )
  const heavy = resourcesFor(cfg, 'heavy', 1, null) // 5120 lim: does not fit beside one light
  const lock = admitNext(
    [c('Ahead', { resources: heavy, enteredAtMs: 0 }), c('Bsmall', { enteredAtMs: 100 })],
    {
      ...ctx,
      nowMs: 16 * 60_000,
      held: { cpuReq: 500, memReq: 1024, memLim: 2048 },
    },
  )
  assert.equal(lock.admit, null, 'backfill lock: nothing jumps a head waiting > 15 min')
  assert.equal(lock.causes.get('Bsmall'), 'backfill-lock')

  // Admission property (Q-003, K-300): random arrivals/releases across 3 Runs; Σ within allowance,
  // perRunMax holds, and every request is admitted eventually.
  let seed = 7
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31
  const waiting: Candidate[] = []
  const running: Candidate[] = []
  const admittedAfterReleases = new Map<string, number>()
  let releases = 0
  for (let t = 0; t < 400; t++) {
    if (rnd() < 0.5)
      waiting.push(c(`${'ABC'[Math.floor(rnd() * 3)]}${t}`, { enteredAtMs: t * 1000 }))
    if (running.length > 0 && rnd() < 0.4) {
      running.splice(Math.floor(rnd() * running.length), 1)
      releases++
    }
    for (;;) {
      const held = running.reduce(
        (h, r) => ({
          cpuReq: h.cpuReq + r.resources.cpuRequestMilli,
          memReq: h.memReq + r.resources.memRequestMi,
          memLim: h.memLim + r.resources.memLimitMi,
        }),
        EMPTY_HELD,
      )
      const runHeld = new Map<string, number>()
      for (const r of running) runHeld.set(r.runId!, (runHeld.get(r.runId!) ?? 0) + 1)
      const d = admitNext(waiting, { ...ctx, nowMs: t * 1000, held, runHeld })
      if (!d.admit) break
      const i = waiting.findIndex((w) => w.id === d.admit)
      running.push(waiting.splice(i, 1)[0])
      admittedAfterReleases.set(d.admit, releases)
      assert.ok(held.memLim + light.memLimitMi <= a.memMi)
      assert.ok((runHeld.get(d.admit[0]) ?? 0) < 2)
    }
  }
  while (waiting.length > 0) {
    running.length = 0
    const d = admitNext(waiting, { ...ctx, nowMs: 1e9 })
    assert.ok(d.admit, 'a waiting request is admitted once there is room')
    waiting.splice(
      waiting.findIndex((w) => w.id === d.admit),
      1,
    )
  }

  // Overcommit (K-298, K-295): off -> stepping only with a known peak, +0.05 / 10 min, cap 1.25,
  // pressure or unreadable -> 1.00.
  let oc = { level: 1, state: 'off' as const as 'off' | 'stepping' | 'capped', changedAtMs: 0 }
  assert.equal(stepOvercommit(oc, false, false, 11 * 60_000, cfg), oc)
  for (let i = 1; i <= 6; i++) oc = stepOvercommit(oc, false, true, i * 11 * 60_000, cfg)
  assert.deepEqual([oc.level, oc.state], [1.25, 'capped'])
  assert.equal(stepOvercommit(oc, true, true, 1e9, cfg).level, 1)
  assert.equal(stepOvercommit(oc, null, true, 1e9, cfg).level, 1)

  // Shed level (P4): own signals only; one level down per 10 quiet minutes.
  const quiet = {
    oldestAttemptWaitMin: 0,
    workingSetPct: 10,
    ownOomOrEvict10m: 0,
    nodePressure: false,
  }
  assert.equal(
    nextShedLevel({ level: 0, sinceMs: 0 }, { ...quiet, oldestAttemptWaitMin: 11 }, 0, cfg).level,
    1,
  )
  assert.equal(
    nextShedLevel(
      { level: 0, sinceMs: 0 },
      { ...quiet, ownOomOrEvict10m: 1, workingSetPct: 96 },
      0,
      cfg,
    ).level,
    4,
  )
  assert.equal(nextShedLevel({ level: 3, sinceMs: 0 }, quiet, 5 * 60_000, cfg).level, 3)
  assert.equal(nextShedLevel({ level: 3, sinceMs: 0 }, quiet, 10 * 60_000, cfg).level, 2)

  // OOM enlarge (K-063, K-064): unreadable / at cap -> config; else one step for that re-entry.
  const oom = (memLimitMi: number | null, step: number) =>
    proposeOom(
      { memLimitMi, step, size: 'light', container: 'workspace', largestAdmissibleMemMi: 4096 },
      cfg,
    )
  assert.deepEqual([oom(null, 0).canEnlarge, oom(null, 0).reason], [false, 'mem-unreadable'])
  assert.deepEqual([oom(2048, 0).nextStep, oom(2048, 0).nextMemLimitMi], [1, 3072])
  assert.equal(oom(3072, 1).nextMemLimitMi, 4096)
  assert.equal(oom(4096, 2).reason, 'at-cap')
  assert.equal(
    proposeOom(
      { memLimitMi: 2048, step: 0, size: 'light', container: 'gate', largestAdmissibleMemMi: 2500 },
      cfg,
    ).reason,
    'at-cap',
  )

  // NetworkPolicy (D-13.3, FF-23): empty = deny-all; vendor and registry hosts never rendered.
  const np = (e: { host: string; port: number; ips: string[] }[]) =>
    networkPolicy('ws-x', 'ns', 'app', e, cfg).spec as { egress: unknown[]; policyTypes: string[] }
  assert.deepEqual(np([]).egress, [])
  assert.deepEqual(np([]).policyTypes, ['Ingress', 'Egress'])
  assert.deepEqual(
    np([
      { host: 'api.anthropic.com', port: 443, ips: ['1.2.3.4'] },
      { host: 'reg.test', port: 443, ips: ['5.6.7.8'] },
    ]).egress,
    [],
  )
  const ok = np([{ host: 'gitlab.example.com', port: 443, ips: ['10.0.0.5'] }]).egress as Array<{
    to: unknown[]
  }>
  assert.equal(ok.length, 2, 'DNS + the one allowed host')
  assert.deepEqual(ok[1].to, [{ ipBlock: { cidr: '10.0.0.5/32' } }])

  // Probe: git + 1..maxAgentClis CLIs (the runner image carries claude-code and opencode).
  assert.ok(probeCommandText().includes('[ "$n" -le 2 ]'))
  // Cilium: node-IP targets also get a CiliumNetworkPolicy with exactly their ports (host entity).
  const cc = { ...cfg, ciliumHostIps: ['203.0.113.10'] }
  const fp = fencePolicies(
    'ws-x',
    'ns',
    'app',
    [
      { host: 'backend', port: 3002, ips: ['203.0.113.10'] },
      { host: 'other', port: 443, ips: ['10.0.0.9'] },
    ],
    cc,
  )
  assert.deepEqual(
    fp.map((o) => o.kind),
    ['NetworkPolicy', 'CiliumNetworkPolicy'],
  )
  assert.deepEqual(
    (fp[1].spec as { egress: Array<{ toPorts: Array<{ ports: unknown[] }> }> }).egress[0].toPorts[0]
      .ports,
    [{ port: '3002', protocol: 'TCP' }],
  )
  assert.equal(fencePolicies('ws-x', 'ns', 'app', [], cc).length, 1)
  // Names (K-082), terminal targets (K-097), pull classification (K-297).
  assert.equal(workspaceName('app', 'ABC-1', 'pod'), workspaceName('app', 'ABC-1', 'pod'))
  assert.ok(workspaceName('a'.repeat(40), 'x'.repeat(80), 'pod').length <= 63)
  for (const ip of ['127.0.0.1', '::1', '169.254.1.1', 'fe80::1', '::ffff:127.0.0.2'])
    assert.ok(forbiddenAddress(ip), ip)
  assert.ok(!forbiddenAddress('203.0.113.10'))
  assert.equal(classifyPull('core/external:not-found'), 'missing')
  assert.equal(classifyPull('core/external:credential-rejected'), 'auth')
  assert.equal(classifyPull('core/external:transient'), 'registry-5xx')
  assert.ok(pullStalled(['Scheduled', 'Pulling'], 181, 180))
  assert.ok(!pullStalled(['Pulling', 'Pulled'], 500, 180))
  console.log('part 1 (pure) ok')
}

class FakeCluster implements ClusterPort {
  objs = new Map<string, K8sObject>()
  log: string[] = []
  podStatus = new Map<string, Record<string, unknown>>()
  failApply = false
  private key = (k: string, n: string) => `${k}/${n}`
  async apply(o: K8sObject) {
    this.log.push(`apply ${o.kind} ${o.metadata?.name}`)
    if (this.failApply)
      return {
        ok: false as const,
        reason: 'core/external:transient' as const,
        evidence: {
          subject: 'cluster' as const,
          op: 'apply',
          error: 'x',
          tries: 1,
          at: '' as never,
        },
        maybeApplied: false,
      }
    // the API server stamps creationTimestamp; the fake's objects are "old" unless a test says otherwise
    this.objs.set(this.key(o.kind!, o.metadata!.name!), {
      ...o,
      metadata: { creationTimestamp: new Date(Date.now() - 3600_000).toISOString(), ...o.metadata },
    })
    return { ok: true as const, value: undefined, fromCache: false }
  }
  async get() {
    return { kind: 'absent' as const, why: 'not-found' as const }
  }
  async list(kind: string) {
    const value = [...this.objs.values()]
      .filter((o) => o.kind === kind)
      .map((o) =>
        kind === 'Pod'
          ? { ...o, status: this.podStatus.get(o.metadata!.name!) ?? { phase: 'Running' } }
          : o,
      )
    return { kind: 'content' as const, value, observedAt: '' as never, fromCache: false }
  }
  async delete(kind: string, _ns: string, name: string) {
    this.log.push(`delete ${kind} ${name}`)
    this.objs.delete(this.key(kind, name))
    return { ok: true as const, value: undefined, fromCache: false }
  }
  async nodeCapacity() {
    return {
      kind: 'failed' as const,
      reason: 'core/external:outage' as const,
      evidence: { subject: 'cluster' as const, op: 'n', error: 'x', tries: 1, at: '' as never },
    }
  }
  async events() {
    return { kind: 'content' as const, value: [], observedAt: '' as never, fromCache: false }
  }
  async podMetrics() {
    return { kind: 'content' as const, value: [], observedAt: '' as never, fromCache: false }
  }
  execs: string[] = []
  stdin: Buffer[] = []
  execFails = false
  async exec(_ns: string, _name: string, cmd: string[]) {
    this.execs.push(cmd.join(' '))
    const handlers: { frame?: (f: Buffer) => void; close?: () => void } = {}
    const out = this.execFails ? 'boom' : '__CAP_OK__\n'
    setTimeout(() => {
      handlers.frame?.(Buffer.concat([Buffer.from([1]), Buffer.from(out)]))
      handlers.close?.()
    }, 5)
    return {
      ok: true as const,
      fromCache: false,
      value: {
        onFrame: (cb: (f: Buffer) => void) => (handlers.frame = cb),
        onClose: (cb: () => void) => (handlers.close = cb),
        onError: () => undefined,
        send: (_c: number, b: Buffer) => void this.stdin.push(b),
        close: () => undefined,
      },
    }
  }
  async logs() {
    return { kind: 'content' as const, value: '', observedAt: '' as never, fromCache: false }
  }
  async probeImage() {
    return {
      kind: 'content' as const,
      value: { pullable: true as const },
      observedAt: '' as never,
      fromCache: false,
    }
  }
}

async function part2(): Promise<void> {
  await withScratchSchema(async (pool) => {
    await applySchemas(pool, ['cap.retention', 'la'])
    const cluster = new FakeCluster()
    const raised: string[] = []
    let outage = false
    const revoked: string[] = []
    const svc = new CapacityService({
      pool,
      cluster,
      cfg,
      schema: 'app',
      git: {
        issueCloneCredential: async () => ({
          kind: 'applied',
          value: {
            grantId: 'g',
            username: 'u',
            token: 't',
            scopes: ['read_repository'],
            project: 'p',
            expiresAt: '' as never,
          },
          confirmedByReadBack: true,
        }),
        revokeCloneCredentials: async (sel) => (
          revoked.push(JSON.stringify(sel)),
          { revoked: 1, pending: 0 }
        ),
      },
      hlt: {
        raise: async (s: string, c: string) => (
          raised.push(`${s}:${c}`),
          { alertId: '', opened: true }
        ),
        recover: async () => ({ closed: true }),
        inOutage: (s: string) => outage && s === 'cluster',
      },
      mgw: { revokeRun: async () => ({ tokens: 2, aborted: 1 }) },
      resolveHost: async () => ['10.0.0.5'],
    })
    const loops = new CapLoops(svc)
    await pool.query(`insert into capacity_sample (at, node_alloc) values (now(), $1)`, [
      JSON.stringify(NODE),
    ])
    await pool.query(
      `insert into image_probe (image_ref, state) values ('reg.test/platform/tool:1', 'ok')`,
    )
    const run = async (t: string) =>
      (
        await pool.query<{ id: string }>(
          `insert into run (ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key, visit_seq, state, visit_stage, version, created_by, schema_version)
         values ($1, true, 'r', 'w', 1, 's', 'e', 1, 'active', 'working', 1, 'selfcheck', 1) returning id`,
          [t],
        )
      ).rows[0].id
    const runA = await run('CAP-A')
    const runB = await run('CAP-B')
    const req = (
      runId: string,
      attemptId: string,
      over: Partial<WorkspaceRequest> = {},
    ): WorkspaceRequest => ({
      kind: 'attempt',
      correlation: { runId, attemptId, entryKey: 'e' },
      size: 'light',
      imageRef: 'reg.test/platform/tool:1',
      bundleRef: 'reg.test/platform/bundle:1',
      guardrail: {
        egress: [{ host: 'gitlab.example.com', port: 443 }],
        runAsUser: 1001,
        runAsGroup: 1001,
        readOnlyRoot: true,
        tools: [],
        mcp: [],
        writableScope: [],
        pushRefPatterns: ['agent/**'],
        fenceUntrusted: true,
      },
      launch: { argv: ['claude'], env: {}, files: [], sessionIdShape: 'uuid', modelAlias: 'm' },
      tokens: { runner: 'RT', model: 'MT' },
      cloneRepo: { projectId: 'g/p', ref: 'main' },
      durationBudgetSec: 600,
      attemptSpec: { repo: { cloneUrl: 'g/p', ref: 'agent/x', targetRef: 'main', peerRepos: [] } },
      ...over,
    })
    const uuid = () => randomUUID()
    const [a1, a2, a3, b1] = [uuid(), uuid(), uuid(), uuid()]

    const r1 = await svc.request(req(runA, a1))
    assert.equal(r1.status, 'admitted')
    // NetworkPolicy before the Pod (inv 10); hardened Pod (inv 9).
    const order = cluster.log.filter((l) => l.startsWith('apply'))
    assert.ok(
      order.indexOf(order.find((l) => l.includes('NetworkPolicy'))!) <
        order.indexOf(order.find((l) => l.includes('Pod'))!),
    )
    const pod = cluster.objs.get(`Pod/${(r1 as { name: string }).name}`)!
    const ctr = (pod.spec as { containers: Array<{ securityContext: Record<string, unknown> }> })
      .containers[0]
    // The runner starts as root and drops the Agent to uid 1000: exactly CHOWN/SETUID/SETGID added.
    assert.equal(ctr.securityContext.readOnlyRootFilesystem, true)
    assert.equal(ctr.securityContext.allowPrivilegeEscalation, false)
    assert.deepEqual(ctr.securityContext.capabilities, {
      drop: ['ALL'],
      add: ['CHOWN', 'SETUID', 'SETGID'],
    })
    assert.equal(JSON.stringify(pod).includes('RT'), false, 'tokens only in the Secret')
    // FIX-CORE 8f: the Agent uid / gid reach the runner explicitly (it refuses to start as root without them)
    const envOf = (ctr as unknown as { env: Array<{ name: string; value: string }> }).env
    assert.deepEqual(
      ['RNR_AGENT_UID', 'RNR_AGENT_GID'].map((n) => envOf.find((e) => e.name === n)?.value),
      [String(cfg.runner.uid), String(cfg.runner.gid)],
    )
    const mounts = (
      pod.spec as {
        containers: Array<{ volumeMounts: Array<{ mountPath: string }>; imagePullPolicy: string }>
      }
    ).containers[0]
    assert.equal(mounts.imagePullPolicy, 'IfNotPresent')
    for (const m of [
      '/harness/token',
      '/harness/model-token',
      '/harness/attempt.json',
      '/harness/target-config',
      '/work',
      '/spool',
      '/home/agent',
    ]) {
      assert.ok(
        mounts.volumeMounts.some((v) => v.mountPath === m),
        m,
      )
    }
    const credVol = (
      pod.spec as {
        volumes: Array<{ name: string; secret?: { items: Array<{ key: string; mode: number }> } }>
      }
    ).volumes.find((v) => v.name === 'cred')
    assert.ok(
      credVol?.secret?.items.every((it) => it.mode === 0o400),
      'token, model-token, attempt.json: 0400 root only (D-13.1)',
    )
    const sec = cluster.objs.get(`Secret/${(r1 as { name: string }).name}-cred`)!
    const af = JSON.parse((sec.stringData as Record<string, string>)['attempt.json']) as {
      repo: { cloneUrl: string }
    }
    assert.equal(
      af.repo.cloneUrl,
      'http://u:t@git.test/g/p.git',
      'read-only clone grant in the clone URL',
    )
    assert.equal(
      (await svc.request(req(runA, a1))).status,
      'admitted',
      'request is idempotent per Attempt',
    )
    assert.equal((await svc.request(req(runA, a2))).status, 'admitted')
    const q3 = await svc.request(req(runA, a3))
    assert.deepEqual([q3.status, (q3 as { cause?: string }).cause], ['queued', 'per-run-max'])
    const qb = await svc.request(req(runB, b1))
    assert.deepEqual([qb.status, (qb as { cause?: string }).cause], ['queued', 'capacity'])
    // K-290: queueing counts nothing.
    assert.equal((await pool.query(`select count(*)::int as n from counter`)).rows[0].n, 0)
    const bWaiting = (
      await pool.query(`select entered_at from waiting_set where attempt_id = $1`, [b1])
    ).rows[0].entered_at as Date

    // Release one: admission reserves B1 (Run holding nothing goes first), the caller claims it.
    await svc.markReady(a1)
    await svc.release((r1 as { workspaceId: string }).workspaceId, 'collected')
    assert.ok(revoked.includes(JSON.stringify({ attemptId: a1 })), 'clone grant revoked on release')
    await loops.admitStep()
    const resv = (
      await pool.query(`select state, claimed from workspace where attempt_id = $1`, [b1])
    ).rows[0]
    assert.deepEqual(resv, { state: 'admitted', claimed: false })
    const claimB = await svc.request(req(runB, b1))
    assert.equal(claimB.status, 'admitted')
    assert.equal(
      (await pool.query(`select state from workspace where attempt_id = $1`, [b1])).rows[0].state,
      'pending',
    )
    assert.equal(
      (
        await pool.query(`select entered_at from waiting_set where attempt_id = $1`, [b1])
      ).rows[0].entered_at.getTime(),
      bWaiting.getTime(),
      'enteredAt kept',
    )

    // OOM observed -> oob oom with the limit -> enlarge proposal for the re-entry only.
    const a2Name = (await pool.query(`select name from workspace where attempt_id = $1`, [a2]))
      .rows[0].name as string
    cluster.podStatus.set(a2Name, {
      phase: 'Failed',
      containerStatuses: [
        { name: 'workspace', state: { terminated: { reason: 'OOMKilled', exitCode: 137 } } },
      ],
    })
    await loops.observeStep()
    const a2Row = (await pool.query(`select state, oob from workspace where attempt_id = $1`, [a2]))
      .rows[0]
    assert.equal(a2Row.state, 'terminated')
    assert.deepEqual(a2Row.oob, [{ kind: 'oom', container: 'workspace', memLimitMi: 2048 }])
    const p = await svc.proposeOomResize(a2, req(runA, a2))
    assert.deepEqual([p.canEnlarge, p.nextStep, p.nextMemLimitMi], [true, 1, 3072])

    // CP7: a size beyond the largest admissible is refused at once, with a HealthAlert, never queued.
    const big = await svc.request(req(runB, uuid(), { size: 'heavy', memEnlargeStep: 2 }))
    assert.deepEqual(big, { status: 'refused', reason: 'core/workspace:capacity-impossible' })
    assert.ok(raised.includes('capacity:ceiling-below-size'))

    // K-072 / K-073: cluster unreadable -> status not guessed, observe changes nothing, no budget kill.
    outage = true
    const bId = (await pool.query(`select id from workspace where attempt_id = $1`, [b1])).rows[0]
      .id as string
    assert.equal(await svc.status(bId), 'cluster-unreadable')
    await pool.query(
      `update workspace set state = 'ready', ready_at = now() - interval '2 hours' where id = $1`,
      [bId],
    )
    await loops.cleanupStep()
    assert.equal(
      (await pool.query(`select state from workspace where id = $1`, [bId])).rows[0].state,
      'ready',
    )
    outage = false
    await loops.cleanupStep() // reaper: budget 600 s + 10 min grace long past
    const reaped = (
      await pool.query(`select state, killed_for, release_reason from workspace where id = $1`, [
        bId,
      ])
    ).rows[0]
    assert.deepEqual(reaped, {
      state: 'destroyed',
      killed_for: 'duration',
      release_reason: 'budget',
    })

    // revokeRun (FF-22, inv 13): every Workspace and queue row of the Run gone, grants revoked.
    const rep = await svc.revokeRun(runA, 'kill')
    assert.equal(rep.scopedTokens, 2)
    assert.equal(rep.lanesAborted, 1)
    const left = (
      await pool.query(
        `select count(*)::int as n from workspace where run_id = $1 and state <> 'destroyed'`,
        [runA],
      )
    ).rows[0].n
    assert.equal(left, 0)
    assert.equal(
      (
        await pool.query(
          `select count(*)::int as n from waiting_set where run_id = $1 and state in ('waiting','admitted')`,
          [runA],
        )
      ).rows[0].n,
      0,
    )
    assert.ok(revoked.includes(JSON.stringify({ runId: runA })))
    assert.deepEqual(
      await svc.revokeRun(runA, 'kill'),
      { scopedTokens: 2, cloneGrants: 1, workspacesReleased: 0, lanesAborted: 1 },
      'idempotent',
    )

    // FIX-CORE 8a/8c: destroy revokes the clone grant before deleting objects, deletes no ConfigMap, and only the caller
    //   that moved releasing → destroyed requeues (a second destroy of the same row queues nothing)
    {
      const rq = (await svc.request(req(runB, uuid()))) as { workspaceId: string; name: string }
      const wrow = (
        await pool.query(
          `update workspace set state = 'releasing', release_reason = 'requeue' where id = $1 returning *`,
          [rq.workspaceId],
        )
      ).rows[0]
      const before = (
        await pool.query(
          `select count(*)::int as n from waiting_set where run_id = $1 and state = 'waiting'`,
          [runB],
        )
      ).rows[0].n
      cluster.log.length = 0
      revoked.length = 0
      assert.equal(await svc.destroy(wrow), true)
      assert.equal(await svc.destroy(wrow), true, 'second destroy of the same row')
      const after = (
        await pool.query(
          `select count(*)::int as n from waiting_set where run_id = $1 and state = 'waiting'`,
          [runB],
        )
      ).rows[0].n
      assert.equal(after - before, 1, 'FIX-CORE 8a: requeued exactly once')
      assert.ok(
        !cluster.log.some((l) => l.includes('ConfigMap')),
        'FIX-CORE 8c: no dead ConfigMap delete',
      )
      assert.ok(revoked.length >= 1, 'clone grant revoked')
      await pool.query(
        `update waiting_set set state = 'abandoned' where run_id = $1 and state = 'waiting'`,
        [runB],
      )
      // revokeRun of a killed Run: a 'requeue' release becomes the kill, nothing is queued again
      const rk = (await svc.request(req(runB, uuid()))) as { workspaceId: string }
      await pool.query(
        `update workspace set state = 'releasing', release_reason = 'requeue' where id = $1`,
        [rk.workspaceId],
      )
      await svc.revokeRun(runB, 'kill')
      assert.equal(
        (
          await pool.query(
            `select count(*)::int as n from waiting_set where run_id = $1 and state = 'waiting'`,
            [runB],
          )
        ).rows[0].n,
        0,
        'FIX-CORE 8a: no requeue for a killed Run',
      )
      assert.equal(
        (await pool.query(`select release_reason from workspace where id = $1`, [rk.workspaceId]))
          .rows[0].release_reason,
        'kill',
      )
    }
    // FIX-CORE 8b: an own-labelled object younger than 2 minutes is not an orphan; an old one is deleted
    {
      const young = {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: {
          name: 'ws-young-cred',
          namespace: svc.ns,
          labels: { ...ownLabels('app'), [LABEL_WORKSPACE]: 'ws-young' },
          creationTimestamp: new Date().toISOString(),
        },
      }
      const old = {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: {
          name: 'ws-old-cred',
          namespace: svc.ns,
          labels: { ...ownLabels('app'), [LABEL_WORKSPACE]: 'ws-old' },
          creationTimestamp: new Date(Date.now() - 10 * 60_000).toISOString(),
        },
      }
      await cluster.apply(young as never)
      await cluster.apply(old as never)
      await loops.cleanupStep()
      assert.ok(cluster.objs.has('Secret/ws-young-cred'), 'FIX-CORE 8b: young object kept')
      assert.ok(!cluster.objs.has('Secret/ws-old-cred'), 'old orphan deleted')
      await cluster.delete('Secret', svc.ns, 'ws-young-cred')
    }

    // Transient provision failure -> terminated provision-transient (W2), objects cleaned on release.
    cluster.failApply = true
    const fr = await svc.request(req(runB, uuid()))
    cluster.failApply = false
    if (fr.status === 'admitted') {
      assert.equal(
        (await pool.query(`select failure_reason from workspace where id = $1`, [fr.workspaceId]))
          .rows[0].failure_reason,
        'core/workspace:provision-transient',
      )
    }
    // Dependency cache (K-098): the first Workspace of a Run fills (RW), a second one while it is live
    // installs cold, later ones mount read-only; the volume goes when the Run ended.
    const runC = await run('CAP-C')
    const inst = {
      install: { command: ['npm', 'ci'], lockfiles: ['package-lock.json'] },
      repo: { cloneUrl: 'g/p', ref: 'agent/x', targetRef: 'main', peerRepos: [] },
    }
    const depMount = (name: string) =>
      (
        cluster.objs.get(`Pod/${name}`)!.spec as {
          containers: Array<{ volumeMounts: Array<{ name: string; readOnly?: boolean }> }>
        }
      ).containers[0].volumeMounts.find((v) => v.name === 'deps-cache')
    const fileOf = (name: string) =>
      JSON.parse(
        (cluster.objs.get(`Secret/${name}-cred`)!.stringData as Record<string, string>)[
          'attempt.json'
        ],
      ) as { depCache?: { volumePath: string; key: string } }
    const c1 = (await svc.request(req(runC, uuid(), { attemptSpec: inst }))) as {
      workspaceId: string
      name: string
    }
    assert.equal(depMount(c1.name)?.readOnly, false, 'filler mounts read-write')
    const c1Key = fileOf(c1.name).depCache?.key
    assert.equal(fileOf(c1.name).depCache?.volumePath, '/deps-cache')
    assert.ok([...cluster.objs.keys()].some((k) => k.startsWith('PersistentVolumeClaim/deps-')))
    const c2 = (await svc.request(req(runC, uuid(), { attemptSpec: inst }))) as {
      workspaceId: string
      name: string
    }
    assert.equal(depMount(c2.name), undefined, 'no shared write while the filler is live')
    await svc.release(c1.workspaceId, 'collected')
    const c3 = (await svc.request(req(runC, uuid(), { attemptSpec: inst }))) as {
      workspaceId: string
      name: string
    }
    assert.equal(depMount(c3.name)?.readOnly, true, 'readers mount read-only')
    assert.equal(fileOf(c3.name).depCache?.key, c1Key)
    assert.equal(
      (await pool.query(`select state from dependency_cache where run_id = $1`, [runC])).rows[0]
        .state,
      'ready',
    )
    await svc.revokeRun(runC, 'kill')
    await pool.query(`update run set state = 'cancelled' where id = $1`, [runC])
    await loops.cleanupStep()
    assert.equal(
      (
        await pool.query(`select count(*)::int as n from dependency_cache where run_id = $1`, [
          runC,
        ])
      ).rows[0].n,
      0,
    )
    assert.ok(
      ![...cluster.objs.keys()].some((k) => k.startsWith('PersistentVolumeClaim/deps-')),
      'cache volume deleted with the Run',
    )
    // RNR side of the contract: export once by rename, later installs copy instead of running npm.
    const tmp = mkdtempSync(join(tmpdir(), 'capdeps-'))
    try {
      const lock = JSON.stringify({ packages: { 'node_modules/a': { version: '1.0.0' } } })
      for (const d of ['w1', 'w2']) {
        mkdirSync(join(tmp, d), { recursive: true })
        writeFileSync(join(tmp, d, 'package-lock.json'), lock)
      }
      mkdirSync(join(tmp, 'w1', 'node_modules', 'a'), { recursive: true })
      writeFileSync(join(tmp, 'w1', 'node_modules', 'a', 'index.js'), 'x')
      mkdirSync(join(tmp, 'vol', 'K'), { recursive: true })
      assert.ok(exportDeps(join(tmp, 'w1'), join(tmp, 'vol', 'K', 'fp')))
      assert.ok(!exportDeps(join(tmp, 'w1'), join(tmp, 'vol', 'K', 'fp')), 'exported once')
      const spec = { command: ['false'], lockfiles: ['package-lock.json'] }
      const { depsFingerprint } = await import('../../runner/rnr/deps')
      const fp = depsFingerprint(join(tmp, 'w2'), spec)
      exportDeps(join(tmp, 'w1'), join(tmp, 'vol', 'K', fp))
      const inst2 = await installDeps(join(tmp, 'w2'), spec, {
        depCache: { volumePath: join(tmp, 'vol'), key: 'K' },
      })
      assert.ok(
        inst2.ok,
        'second Workspace copies from the cache (the install command `false` never ran)',
      )
      assert.equal(readFileSync(join(tmp, 'w2', 'node_modules', 'a', 'index.js'), 'utf8'), 'x')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }

    // Warm pool (K-084): filled through the pool, idle once running, claimed by a matching request
    // (the Attempt's NetworkPolicy replaces deny-all, files written by exec, runner released).
    const runD = await run('CAP-D')
    cfg.warmPool = { maxWorkspaces: 1, kinds: ['attempt'], imageRefs: ['reg.test/platform/tool:1'] }
    await loops.warmStep()
    const w = (
      await pool.query(
        `select id, name, state from workspace where attempt_id is null and spec->>'warm' = 'true' and state <> 'destroyed'`,
      )
    ).rows[0]
    assert.equal(w.state, 'pending')
    const wpod = cluster.objs.get(`Pod/${w.name}`)!
    assert.deepEqual(
      (wpod.spec as { containers: Array<{ command: string[] }> }).containers[0].command,
      warmCommand(cfg),
    )
    assert.equal(cluster.objs.has(`Secret/${w.name}-cred`), false, 'a warm Pod holds no credential')
    await loops.observeStep()
    assert.equal(
      (await pool.query(`select state from workspace where id = $1`, [w.id])).rows[0].state,
      'warm-idle',
    )
    const held = (
      await pool.query(`select count(*)::int as n from workspace where state = 'warm-idle'`)
    ).rows[0].n
    assert.equal(held, 1)
    const dA = randomUUID()
    const claim = (await svc.request(req(runD, dA))) as { workspaceId: string }
    assert.equal(claim.workspaceId, w.id, 'the warm Workspace is claimed')
    assert.equal(
      (await pool.query(`select state, attempt_id from workspace where id = $1`, [w.id])).rows[0]
        .attempt_id,
      dA,
    )
    assert.ok(
      cluster.execs.some((c) => c.includes('.start')),
      'runner released after its files were written',
    )
    // FIX-CORE 10: never unfenced — the Attempt's policy is applied before the warm deny-all is deleted
    assert.ok(
      cluster.log.lastIndexOf(`apply NetworkPolicy ${w.name}`) <
        cluster.log.lastIndexOf(`delete NetworkPolicy ${w.name}-warm`),
      cluster.log.join('\n'),
    )
    assert.ok(
      !cluster.log.includes(`delete NetworkPolicy ${w.name}`),
      'the Attempt policy itself is never deleted on claim',
    )
    // FIX-CORE 10: tokens and attempt.json on stdin, never in argv
    const sent = JSON.parse(Buffer.concat(cluster.stdin).toString('utf8')) as {
      token: string
      modelToken: string
      attempt: string
    }
    assert.deepEqual([sent.token, sent.modelToken], ['RT', 'MT'])
    assert.ok(
      !cluster.execs.some(
        (c) =>
          c.includes('"RT"') ||
          c.includes(Buffer.from('RT').toString('base64')) ||
          c.includes('cloneUrl'),
      ),
      'no secret in exec argv',
    )
    // A claim that fails falls back to a cold start (W23), not a failure.
    await loops.warmStep()
    await loops.observeStep()
    cluster.execFails = true
    const cold = (await svc.request(req(runD, randomUUID()))) as { status: string; name: string }
    cluster.execFails = false
    assert.equal(cold.status, 'admitted')
    assert.ok(cold.name.startsWith('ws-app-'))
    cfg.warmPool = { maxWorkspaces: 0, kinds: ['attempt'], imageRefs: [] }
    console.log('part 2 (service against Postgres, fake cluster) ok')
  })
}

const E2E_DB_HOSTS = ['127.0.0.1', '203.0.113.10']

// Part 3 (CAP_E2E=1; a backend must already serve CAP_E2E_BACKEND, e.g. ts-node main.ts on a
// deployer-chosen port with VEX_DISABLED=1): the real runner image in k3s workbench through the real
// ClusterPort and GitLab clone grant. The image is probed without a pull, the Workspace Pod is admitted,
// the runner clones, posts started and heartbeats to the backend, and the release leaves nothing behind.
async function part3(): Promise<void> {
  const env = process.env
  const schema = env.DB_SCHEMA ?? 'app'
  // Part 3 writes into the schema a live backend serves. Touching `app` is opt-in only.
  if (schema === 'app' && env.CAP_E2E_APP_SCHEMA !== '1') {
    throw new Error(
      'CAP_E2E refuses the app schema without CAP_E2E_APP_SCHEMA=1; set DB_SCHEMA to a disposable schema instead',
    )
  }
  if (!E2E_DB_HOSTS.includes(env.DB_HOST ?? ''))
    throw new Error(`CAP_E2E refuses DB_HOST=${env.DB_HOST}: allowed ${E2E_DB_HOSTS.join(', ')}`)
  const image = env.CAP_E2E_IMAGE ?? env.RUNNER_BUNDLE_REF ?? ''
  const backend = env.CAP_E2E_BACKEND ?? 'http://127.0.0.1:3099/api'
  const backendUrl = new URL(backend)
  const project = env.CAP_E2E_PROJECT ?? 'workbench-demo/sample-repo'
  // A public repository clones without a grant; the grant path itself is covered by part 2 and by
  // EXT's own check.
  const publicClone = env.CAP_E2E_CLONE_URL
  const pool = new Pool({
    host: env.DB_HOST,
    port: Number(env.DB_PORT ?? 5432),
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    database: env.DB_NAME,
    options: `-c search_path=${schema}`,
  })
  const wrapper = new OutboundWrapperService({ pool })
  const conf = readClusterConfig(env)
  assert.ok(conf, 'EXT_K8S_NAMESPACE / EXT_K8S_KUBECONFIG')
  const cluster = new K8sClusterPort(conf, wrapper)
  const git = new GitLabGitHost(readGitLabBotConfig(env), wrapper, {
    pool,
    health: null,
    dbNow: () => wrapper.dbNow(),
  })
  const tokens = new AttemptTokens(pool)
  const c: CapConfig = JSON.parse(JSON.stringify(DEFAULT_CAP_CONFIG))
  c.namespace = conf.conn.namespace
  c.registries = [image.slice(0, image.lastIndexOf('/'))]
  c.gitBaseUrl = env.GITLAB_BASE_URL ?? null
  c.ciliumHostIps = (env.CAP_CILIUM_HOST_IPS ?? backendUrl.hostname).split(',')
  const hltLog: string[] = []
  const svc = new CapacityService({
    pool,
    cluster,
    git,
    cfg: c,
    schema,
    hlt: {
      raise: async (s2: string, cause: string) => (
        hltLog.push(`${s2}:${cause}`),
        { alertId: '', opened: true }
      ),
      recover: async () => ({ closed: true }),
      inOutage: () => false,
    },
    mgw: {
      revokeRun: async (r: string) => ({ tokens: await tokens.revokeRun(r, 'kill'), aborted: 0 }),
    },
  })
  const loops = new CapLoops(svc)
  const ek = `e2e-${Date.now()}`
  const ticketRef = `CAP-E2E-${Date.now()}`
  try {
    const runId = (
      await pool.query<{ id: string }>(
        `insert into run (ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key, visit_seq, state, visit_stage, version, created_by, schema_version)
       select $1, true, $2, v.name, v.version, 'cap-e2e', $3, 1, 'active', 'working', 1, 'cap-selfcheck', 1
         from (select name, version from workflow_version order by name, version desc limit 1) v returning id`,
        [ticketRef, project, ek],
      )
    ).rows[0].id
    const attemptId = randomUUID()
    await pool.query(
      `insert into attempt (id, run_id, entry_key, station, phase, unit, unit_key, n, state, worker, size, declaration_snapshot, ref_kind)
       values ($1, $2, $3, 'cap-e2e', 'work', 'u', 'u', 1, 'provisioning', true, 'light', '{}', 'branch')`,
      [attemptId, runId, ek],
    )
    const grant = await tokens.grant({ attemptId, runId, durationBudgetSec: 600 })
    const sleepCli = 'sleep 150'
    const req: WorkspaceRequest = {
      kind: 'attempt',
      correlation: { runId, attemptId, entryKey: ek, unit: 'u' },
      size: 'light',
      imageRef: image,
      bundleRef: image,
      guardrail: {
        egress: [
          { host: backendUrl.hostname, port: Number(backendUrl.port || 80) },
          { host: new URL(c.gitBaseUrl ?? 'http://x').hostname, port: 80 },
        ],
        runAsUser: 1000,
        runAsGroup: 1000,
        readOnlyRoot: true,
        tools: [],
        mcp: [],
        writableScope: ['**'],
        pushRefPatterns: ['agent/**'],
        fenceUntrusted: true,
      },
      launch: {
        argv: ['sh', '-c', sleepCli],
        env: {},
        files: [],
        sessionIdShape: 'none',
        modelAlias: 'none',
      },
      tokens: { runner: grant.runnerToken, model: grant.modelToken },
      ...(publicClone ? {} : { cloneRepo: { projectId: project, ref: 'main' } }),
      durationBudgetSec: 600,
      attemptSpec: {
        schemaVersion: 3,
        attemptId,
        runId,
        entryKey: ek,
        unit: 'u',
        n: 1,
        repo: {
          cloneUrl: publicClone ?? project,
          ref: `agent/cap-e2e-${attemptId.slice(0, 8)}`,
          targetRef: 'main',
          peerRepos: [],
        },
        launch: {
          argv: ['sh', '-c', sleepCli],
          env: {},
          files: [],
          sessionIdShape: 'none',
          modelAlias: 'none',
        },
        context: {
          prompt: '',
          tools: [],
          mcp: [],
          budget: { tokens: 0, durationSec: 600 },
          modelAlias: 'none',
          innerLoop: 'none',
          subagents: false,
        },
        adapter: { cliFamily: 'mock-cli', module: 'mock-cli' },
        mounts: [],
        worktreeDeliverables: [],
        workspaceChecks: [],
        budgets: { durationSec: 600, tokens: 0 },
        innerLoop: 'none',
        subscriptionLogin: false,
        egressProbe: { allow: [], canary: 'example.com:443' },
        mode: 'agent',
        backend: { baseUrl: backend },
      },
    }
    let wsId: string | null = null
    try {
      // Probe without a pull: forget any earlier verdict for the image, then let the probe Pod decide.
      await pool.query(`delete from image_probe where image_ref = $1`, [image])
      const q = await svc.request(req)
      assert.deepEqual([q.status, (q as { cause?: string }).cause], ['queued', 'image-unprobed'])
      await loops.probeStep()
      let probe = 'probing'
      for (let i = 0; i < 60 && probe !== 'ok'; i++) {
        await new Promise((r) => setTimeout(r, 3000))
        await loops.observeStep()
        probe = (
          await pool.query<{ state: string; reason: string | null }>(
            `select state, reason from image_probe where image_ref = $1`,
            [image],
          )
        ).rows[0].state
        assert.ok(probe !== 'rejected' && probe !== 'failed', `probe ${probe}`)
      }
      assert.equal(probe, 'ok', 'node-local runner image probed without a registry')
      console.log('e2e: image probe ok (IfNotPresent, no registry pull)')
      await loops.admitStep()
      const a = await svc.request(req)
      assert.equal(a.status, 'admitted', JSON.stringify(a))
      wsId = (a as { workspaceId: string }).workspaceId
      const row = (
        await pool.query<{ state: string; name: string; failure_reason: string | null }>(
          `select state, name, failure_reason from workspace where id = $1`,
          [wsId],
        )
      ).rows[0]
      assert.equal(row.state, 'pending', `provisioned (${row.failure_reason})`)
      console.log('e2e: Workspace', row.name, 'provisioned')
      let at: { state: string; last_heartbeat_at: Date | null } = {
        state: 'provisioning',
        last_heartbeat_at: null,
      }
      for (let i = 0; i < 80 && !(at.state === 'running' && at.last_heartbeat_at); i++) {
        await new Promise((r) => setTimeout(r, 3000))
        await loops.observeStep()
        at = (
          await pool.query(`select state, last_heartbeat_at from attempt where id = $1`, [
            attemptId,
          ])
        ).rows[0]
        const ws = (
          await pool.query<{ state: string; failure_reason: string | null; oob: unknown }>(
            `select state, failure_reason, oob from workspace where id = $1`,
            [wsId],
          )
        ).rows[0]
        assert.ok(
          ws.state !== 'terminated',
          `Workspace ended early: ${ws.failure_reason} ${JSON.stringify(ws.oob)}`,
        )
        if (i % 10 === 0)
          console.log(
            'e2e: attempt',
            at.state,
            'heartbeat',
            at.last_heartbeat_at,
            'workspace',
            ws.state,
          )
      }
      assert.equal(at.state, 'running', 'runner posted started (VEX markReady)')
      assert.ok(at.last_heartbeat_at, 'runner heartbeat reached the backend')
      assert.equal(
        (await pool.query(`select state from workspace where id = $1`, [wsId])).rows[0].state,
        'ready',
      )
      console.log('e2e: started + heartbeat received at', at.last_heartbeat_at)
    } finally {
      if (wsId) await svc.release(wsId, 'kill')
      await svc.revokeRun(runId, 'kill').catch((e) => console.log('revoke', String(e)))
      await pool.query(
        `update attempt set state = 'abandoned', abandon_cause = 'cap-e2e' where id = $1`,
        [attemptId],
      )
      await pool.query(`update run set state = 'cancelled', ended_at = now() where id = $1`, [
        runId,
      ])
    }
    const name = (
      await pool.query<{ name: string; state: string; log_tail_ref: string | null }>(
        `select name, state, log_tail_ref from workspace where id = $1`,
        [wsId],
      )
    ).rows[0]
    assert.equal(name.state, 'destroyed')
    // The Pod terminates within its grace period (30 s); everything else goes at once.
    for (const k of ['Pod', 'Secret', 'NetworkPolicy', 'CiliumNetworkPolicy']) {
      let left = true
      for (let i = 0; i < 30 && left; i++) {
        const l = await cluster.list(k, c.namespace, ownLabels(schema), { correlation: {} })
        assert.equal(l.kind, 'content')
        left = l.kind === 'content' && l.value.some((o) => o.metadata?.name?.startsWith(name.name))
        if (left) await new Promise((r) => setTimeout(r, 2000))
      }
      assert.ok(!left, `${k} of ${name.name} deleted`)
    }
    console.log('e2e: released, objects gone; hlt', hltLog.join(',') || '-')
    console.log('part 3 (real runner Workspace) ok')
  } finally {
    await removeE2eRows(pool, ticketRef, image)
    await pool.end()
  }
}

// Everything Part 3 created goes again: the Run's records through STO's erase-by-ticket (FK passes, the
// same registry the Admin erase uses), plus the rows erase does not reach by ticket (workspace, runner
// tokens, the probe verdict of this image only) and the erasure record itself.
async function removeE2eRows(pool: Pool, ticketRef: string, image: string): Promise<void> {
  const runIds = (
    await pool.query<{ id: string }>(`select id::text as id from run where ticket_ref = $1`, [
      ticketRef,
    ])
  ).rows.map((r) => r.id)
  await pool.query(
    `update run set state = 'cancelled', ended_at = coalesce(ended_at, now()) where ticket_ref = $1 and state in ('active','held')`,
    [ticketRef],
  )
  await pool.query(`delete from workspace where run_id::text = any($1::text[])`, [runIds])
  await pool.query(`delete from rnr_attempt_token where run_id = any($1::text[])`, [runIds])
  const erased = await new Retention(
    pool,
    { unlinkFile: async () => undefined } as never,
    null as never,
  ).erase(ticketRef, 'cap-selfcheck')
  await pool.query(`delete from erasure_record where ticket_hash = $1`, [erased.ticketHash])
  await pool.query(`delete from image_probe where image_ref = $1`, [image])
  assert.deepEqual(
    erased.remaining,
    {},
    `cap e2e rows left behind: ${JSON.stringify(erased.remaining)}`,
  )
  console.log('e2e: own rows removed', JSON.stringify(erased.classes))
}

async function main(): Promise<void> {
  part1()
  if (process.env.DB_HOST) await part2()
  else skipPart('cap part 2: service against Postgres (no DB_HOST)')
  if (process.env.CAP_E2E === '1') {
    const e2eSchema = process.env.DB_SCHEMA ?? 'app'
    if (e2eSchema === 'app' && process.env.CAP_E2E_APP_SCHEMA !== '1') {
      skipPart(
        'cap part 3: E2E would write the app schema (set CAP_E2E_APP_SCHEMA=1 to opt in, or use a disposable DB_SCHEMA)',
      )
    } else await part3()
  } else skipPart('cap part 3: E2E (no CAP_E2E=1)')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
