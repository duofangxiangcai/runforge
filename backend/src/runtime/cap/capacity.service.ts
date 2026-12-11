import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { Logger } from '@nestjs/common'
import type { Pool, PoolClient } from 'pg'
import { errorMessage } from '../../core/util/error-message'
import { notify, withTransaction, type Queryable } from '../../engine/shell'
import type { ClusterPort, K8sObject } from '../../edges/ext/ports/cluster/cluster.port'
import type { GitHostPort } from '../../edges/ext/ports/gitlab/git-host.port'
import type { CallContext } from '../../edges/ext/ports/types'
import type { HltService } from '../../edges/hlt/hlt.service'
import type { ArtifactStore } from '../../edges/sto/artifact.store'
import type { ModelGateway } from '../mgw/mgw.types'
import type { CapConfig } from './cap.config'
import {
  type AdmitResult,
  type CapFailureReason,
  type CapacityPort,
  type FileChange,
  type ImageProbePort,
  type ImageProbeState,
  type OobEvidence,
  type OomProposal,
  type QueueCause,
  type ReleaseReason,
  type Resources,
  type RevokeReport,
  type RunCredentials,
  type RunnerMarker,
  type Size,
  type UndoLog,
  type WorkspaceKind,
  type WorkspaceRequest,
  type WorkspaceState,
  type WorkspaceStatus,
} from './cap.types'
import {
  credentialSecret,
  networkPolicy,
  fencePolicies,
  workspaceName,
  workspacePod,
  BUNDLE_DIR,
  WORKSPACE_CONTAINER,
  DEPS_CACHE_DIR,
  MAX_SPEC_BYTES,
  WARM_HARNESS_DIR,
  depCacheClaimName,
  depCachePvc,
  hasSeparateBundle,
  type EgressTarget,
} from './pod-manifest'
import {
  addHeld,
  admitNext,
  allowanceOf,
  EMPTY_HELD,
  fits,
  maxAdmissible,
  proposeOom,
  resourcesFor,
  type Allowance,
  type Candidate,
  type Held,
} from './pool'
import { sha256Hex } from '../../core/util/sha256'
import { isUuid } from '../../core/util/uuid'

// CapacityPort, RunCredentials and ImageProbePort (CAP §2) over Postgres + ClusterPort. Admission is
// one transaction holding capacity_pool_lock (§5); cluster calls happen after commit. Tokens are
// never stored: a queued request is admitted as a reservation (workspace row 'admitted', NOTIFY
// cap_admitted) and the caller re-calls request() with fresh tokens to claim it.

export const CAP_RELEASE_CHANNEL = 'cap_release'
export const CAP_PROBE_CHANNEL = 'cap_probe'
const HOLDING = `('admitted','creating','pending','ready','warm-idle')`

export interface CapDeps {
  pool: Pool
  cluster: ClusterPort
  git: Pick<GitHostPort, 'issueCloneCredential' | 'revokeCloneCredentials'>
  hlt: Pick<HltService, 'raise' | 'recover' | 'inOutage'>
  cfg: CapConfig
  schema: string
  mgw: Pick<ModelGateway, 'revokeRun'> // CAP → MGW: scoped tokens + in-flight lanes
  terminals?: { closeAllFor(workspaceId: string): Promise<void> }
  resolveHost?: (host: string) => Promise<string[]>
  store?: Pick<ArtifactStore, 'put'> // log tail before delete (K-093)
}

export interface WsRow {
  id: string
  name: string
  kind: WorkspaceKind
  impl: 'pod' | 'sessionhost-slot'
  attempt_id: string | null
  run_id: string | null
  entry_key: string | null
  unit: string | null
  size: Size
  enlarge_step: number
  resources: Resources
  image_ref: string
  bundle_ref: string
  host_id: string | null
  state: WorkspaceState
  state_at: Date
  admitted_at: Date
  ready_at: Date | null
  release_reason: string | null
  oob: OobEvidence[]
  failure_reason: CapFailureReason | null
  waiting_id: string | null
  duration_budget_sec: number
  killed_for: string | null
  claimed: boolean
  spec: StoredSpec | null
  heartbeat_at: Date | null
  dispatch_deadline_at: Date | null
  cleanup_fail: number
}

// The request as stored: everything but the tokens.
export type StoredSpec = Omit<WorkspaceRequest, 'tokens'> & {
  requestKey?: string
  probeOf?: string
  slots?: number
  warm?: boolean
}

interface PoolSnapshot {
  nowMs: number
  allowance: Allowance
  level: number
  shed: number
  peak: Partial<Record<Size, number>>
  held: Held
  runHeld: Map<string, number>
  runLast: Map<string, number>
}

type Tokens = WorkspaceRequest['tokens']

export class CapacityService implements CapacityPort, RunCredentials, ImageProbePort {
  readonly log = new Logger('CAP')
  readonly cfg: CapConfig
  readonly ns: string
  private probeKick: () => void = () => undefined
  // Slot dispatches waiting for their host's next poll (tokens live only here, never in a row).
  readonly slotHandover = new Map<string, { tokens: Tokens; spec: StoredSpec }>()

  constructor(readonly d: CapDeps) {
    this.cfg = d.cfg
    this.ns = d.cfg.namespace
  }

  setProbeKick(fn: () => void): void {
    this.probeKick = fn
  }

  ctx(corr: { runId?: string | null; attemptId?: string | null; podName?: string }): CallContext {
    return {
      correlation: {
        ...(corr.runId ? { runId: corr.runId } : {}),
        ...(corr.attemptId ? { attemptId: corr.attemptId } : {}),
        ...(corr.podName ? { podName: corr.podName } : {}),
      },
    }
  }

  // ------------------------------------------------------------------ pool state

  async snapshot(tx: Queryable): Promise<PoolSnapshot> {
    const s = (
      await tx.query<{
        node: Parameters<typeof allowanceOf>[0]
        peak: Partial<Record<Size, number>> | null
        level: string
        shed: number
        now_ms: string
      }>(
        `select (select node_alloc from capacity_sample where at > now() - interval '5 minutes' order by at desc limit 1) as node,
                (select per_size_peak from capacity_sample order by at desc limit 1) as peak,
                (select level from overcommit_level where id = 1) as level,
                (select level from shed_level where id = 1) as shed,
                (extract(epoch from now()) * 1000)::bigint as now_ms`,
      )
    ).rows[0]
    const rows = (
      await tx.query<{
        resources: Resources
        run_id: string | null
        admitted_at: Date
        impl: string
      }>(`select resources, run_id, admitted_at, impl from workspace where state in ${HOLDING}`)
    ).rows
    let held = EMPTY_HELD
    const runHeld = new Map<string, number>()
    const runLast = new Map<string, number>()
    for (const r of rows) {
      if (r.impl === 'pod') held = addHeld(held, r.resources)
      if (r.run_id) {
        runHeld.set(r.run_id, (runHeld.get(r.run_id) ?? 0) + 1)
        runLast.set(r.run_id, Math.max(runLast.get(r.run_id) ?? 0, r.admitted_at.getTime()))
      }
    }
    const level = Number(s.level ?? 1)
    return {
      nowMs: Number(s.now_ms),
      allowance: allowanceOf(s.node ?? null, this.cfg),
      level: Number.isFinite(level) ? level : 1, // unreadable -> 1.00 (K-295)
      shed: s.shed ?? 0,
      peak: s.peak ?? {},
      held,
      runHeld,
      runLast,
    }
  }

  resourcesOf(
    spec: Pick<StoredSpec, 'size' | 'memEnlargeStep'>,
    snap: Pick<PoolSnapshot, 'peak'>,
  ): Resources {
    return resourcesFor(this.cfg, spec.size, spec.memEnlargeStep ?? 0, snap.peak[spec.size] ?? null)
  }

  private async lockPool(tx: PoolClient): Promise<void> {
    await tx.query(`select id from capacity_pool_lock where id = 1 for update`)
  }

  async waitingCandidates(tx: Queryable, snap: PoolSnapshot): Promise<Candidate[]> {
    const { rows } = await tx.query<{
      id: string
      kind: WorkspaceKind
      kind_rank: number
      run_id: string | null
      entered_at: Date
      deadline_at: Date | null
      request: StoredSpec
      image_ok: boolean
    }>(
      `select w.id, w.kind, w.kind_rank, w.run_id, w.entered_at, w.deadline_at, w.request,
              coalesce(p.state = 'ok', false) as image_ok
         from waiting_set w left join image_probe p on p.image_ref = w.request->>'imageRef'
        where w.state = 'waiting'`,
    )
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      kindRank: r.kind_rank,
      runId: r.run_id,
      enteredAtMs: r.entered_at.getTime(),
      deadlineAtMs: r.deadline_at ? r.deadline_at.getTime() : null,
      resources: this.resourcesOf(r.request, snap),
      imageOk: r.image_ok,
    }))
  }

  // ------------------------------------------------------------------ CapacityPort.request

  async request(req: WorkspaceRequest): Promise<AdmitResult> {
    if (req.kind === 'attempt' && !req.correlation.attemptId)
      throw new Error('attempt Workspace needs correlation.attemptId (K-299)')
    if (!this.cfg.sizes[req.size]) throw new Error(`unknown size ${String(req.size)}`)
    const allowed = (ref: string) => this.cfg.registries.some((r) => ref.startsWith(`${r}/`))
    if (
      !allowed(req.imageRef) ||
      (hasSeparateBundle(req.imageRef, req.bundleRef) && !allowed(req.bundleRef))
    ) {
      return { status: 'refused', reason: 'core/workspace:image-refused' } // K-099 allowlist
    }
    const { tokens, ...rest } = req
    const spec: StoredSpec = {
      ...rest,
      requestKey:
        (req as { requestKey?: string }).requestKey ?? req.correlation.attemptId ?? randomUUID(),
    }
    if (req.sessionHost && req.kind === 'attempt' && this.cfg.sessionHost.enabled) {
      const slot = await this.requestSlot(spec, tokens)
      if (slot) return slot
    }
    let claimed: WsRow | null = null
    let warm: WsRow | null = null
    const result = await withTransaction(this.d.pool, async (tx): Promise<AdmitResult> => {
      await this.lockPool(tx)
      // A reservation (or a live Workspace) for this request already exists: claim it / answer it.
      const existing = (
        await tx.query<WsRow>(
          `select * from workspace where state <> 'destroyed' and impl = 'pod'
              and (($1::uuid is not null and attempt_id = $1::uuid) or spec->>'requestKey' = $2)
            order by admitted_at desc limit 1`,
          [req.correlation.attemptId ?? null, spec.requestKey],
        )
      ).rows[0]
      if (existing && existing.state !== 'releasing') {
        if (existing.state === 'admitted' && !existing.claimed) {
          const upd = await tx.query<WsRow>(
            `update workspace set claimed = true, state = 'creating', state_at = now(), spec = $2 where id = $1 returning *`,
            [existing.id, JSON.stringify(spec)],
          )
          claimed = upd.rows[0]
        }
        return { status: 'admitted', workspaceId: existing.id, name: existing.name }
      }
      const waiting = (
        await tx.query<{ id: string; cause: QueueCause | null }>(
          `select id, cause from waiting_set where state = 'waiting' and (($1::uuid is not null and attempt_id = $1::uuid) or request->>'requestKey' = $2)`,
          [req.correlation.attemptId ?? null, spec.requestKey],
        )
      ).rows[0]
      if (waiting) {
        await tx.query(`update waiting_set set request = $2 where id = $1`, [
          waiting.id,
          JSON.stringify(spec),
        ])
        return { status: 'queued', waitingId: waiting.id, cause: waiting.cause ?? 'capacity' }
      }

      const snap = await this.snapshot(tx)
      const res = this.resourcesOf(spec, snap)
      if (!fits(EMPTY_HELD, res, snap.allowance, snap.level)) {
        await this.d.hlt.raise('capacity', 'ceiling-below-size', {
          size: req.size,
          step: req.memEnlargeStep ?? 0,
          resources: res,
          allowance: snap.allowance,
        })
        return { status: 'refused', reason: 'core/workspace:capacity-impossible' } // CP7, K-296
      }
      const probe = await this.ensureProbe(tx, req.imageRef)
      if (probe.state === 'rejected')
        return {
          status: 'refused',
          reason:
            (probe.reason as CapFailureReason | null) ?? 'core/workspace:image-probe-rejected',
        }

      let cause: QueueCause | null = null
      if (probe.state !== 'ok') cause = 'image-unprobed'
      else if (this.d.hlt.inOutage('cluster')) cause = 'cluster-outage'
      else {
        // K-084: a warm Workspace of the same image and size is claimed instead of a cold start; its
        // capacity is already held, so the decision runs as if it were free.
        warm =
          req.kind === 'attempt' && !req.memEnlargeStep
            ? ((
                await tx.query<WsRow>(
                  `select * from workspace where state = 'warm-idle' and attempt_id is null and image_ref = $1 and bundle_ref = $2 and size = $3
                order by admitted_at limit 1 for update skip locked`,
                  [req.imageRef, req.bundleRef, req.size],
                )
              ).rows[0] ?? null)
            : null
        const held = warm
          ? {
              cpuReq: snap.held.cpuReq - warm.resources.cpuRequestMilli,
              memReq: snap.held.memReq - warm.resources.memRequestMi,
              memLim: snap.held.memLim - warm.resources.memLimitMi,
            }
          : snap.held
        const me: Candidate = {
          id: '__me__',
          kind: req.kind,
          kindRank: req.kind === 'attempt' ? 0 : 1,
          runId: req.correlation.runId ?? null,
          enteredAtMs: snap.nowMs,
          deadlineAtMs: null,
          resources: res,
          imageOk: true,
        }
        const decision = admitNext([...(await this.waitingCandidates(tx, snap)), me], {
          nowMs: snap.nowMs,
          held,
          allowance: snap.allowance,
          level: snap.level,
          shedLevel: snap.shed,
          perRunMax: this.cfg.perRunMax,
          backfillLockMs: this.cfg.backfillLockMin * 60_000,
          runHeld: snap.runHeld,
          runLastAdmittedMs: snap.runLast,
        })
        if (decision.admit !== '__me__') cause = decision.causes.get('__me__') ?? 'capacity'
      }
      if (cause) {
        const deadline =
          req.deadlineAt ??
          (req.kind === 'attempt'
            ? null
            : new Date(snap.nowMs + this.cfg.nonAttemptWaitLimitSec * 1000).toISOString())
        const ins = await tx.query<{ id: string }>(
          `insert into waiting_set (kind, run_id, attempt_id, request, size_level, kind_rank, cause, cause_at, deadline_at)
           values ($1, $2, $3, $4, $5, $6, $7, now(), $8) returning id`,
          [
            req.kind,
            req.correlation.runId ?? null,
            req.correlation.attemptId ?? null,
            JSON.stringify(spec),
            req.size === 'heavy' ? 1 : 0,
            req.kind === 'attempt' ? 0 : 1,
            cause,
            deadline,
          ],
        )
        if (cause === 'image-unprobed')
          await notify(tx, CAP_PROBE_CHANNEL, req.imageRef.slice(0, 200))
        return { status: 'queued', waitingId: ins.rows[0].id, cause }
      }
      if (warm) {
        const w = warm as WsRow
        const upd = await tx.query<WsRow>(
          `update workspace set attempt_id = $2, run_id = $3, entry_key = $4, unit = $5, spec = $6, duration_budget_sec = $7,
                  claimed = true, state = 'creating', state_at = now(), admitted_at = now()
            where id = $1 returning *`,
          [
            w.id,
            req.correlation.attemptId,
            req.correlation.runId ?? null,
            req.correlation.entryKey ?? null,
            req.correlation.unit ?? null,
            JSON.stringify(spec),
            req.durationBudgetSec,
          ],
        )
        warm = upd.rows[0]
        return { status: 'admitted', workspaceId: w.id, name: w.name }
      }
      claimed = await this.insertWorkspace(tx, spec, res, 'creating', true, null)
      return { status: 'admitted', workspaceId: claimed.id, name: claimed.name }
    })
    if (result.status === 'queued' && result.cause === 'image-unprobed') this.probeKick()
    if (warm) {
      if (await this.claimWarm(warm, spec, tokens)) return result
      // W23: claim failed -> cold start, not a failure. The warm Workspace goes.
      await this.release((warm as WsRow).id, 'orphan')
      return this.request(req)
    }
    if (claimed) await this.provision(claimed, spec, tokens)
    return result
  }

  async insertWorkspace(
    tx: Queryable,
    spec: StoredSpec,
    res: Resources,
    state: WorkspaceState,
    claimed: boolean,
    waitingId: string | null,
    extra: {
      impl?: 'pod' | 'sessionhost-slot'
      hostId?: string
      name?: string
      kind?: WorkspaceKind
    } = {},
  ): Promise<WsRow> {
    const id = randomUUID()
    const impl = extra.impl ?? 'pod'
    const name = extra.name ?? workspaceName(this.d.schema, spec.correlation.attemptId ?? id, impl)
    const { rows } = await tx.query<WsRow>(
      `insert into workspace (id, name, kind, impl, attempt_id, run_id, entry_key, unit, size, enlarge_step, resources, image_ref,
                              bundle_ref, host_id, state, claimed, waiting_id, duration_budget_sec, spec)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) returning *`,
      [
        id,
        name,
        extra.kind ?? spec.kind,
        impl,
        spec.correlation.attemptId ?? null,
        spec.correlation.runId ?? null,
        spec.correlation.entryKey ?? null,
        spec.correlation.unit ?? null,
        spec.size,
        spec.memEnlargeStep ?? 0,
        JSON.stringify(res),
        spec.imageRef,
        spec.bundleRef,
        extra.hostId ?? null,
        state,
        claimed,
        waitingId,
        spec.durationBudgetSec,
        JSON.stringify(spec),
      ],
    )
    return rows[0]
  }

  async ensureProbe(
    tx: Queryable,
    imageRef: string,
  ): Promise<{ state: ImageProbeState; reason: string | null }> {
    const { rows } = await tx.query<{ state: ImageProbeState; reason: string | null }>(
      `insert into image_probe (image_ref) values ($1)
       on conflict (image_ref) do update set last_used_at = now()
       returning state, reason`,
      [imageRef],
    )
    return rows[0]
  }

  // ------------------------------------------------------------------ provisioning (after commit)

  async provision(row: WsRow, spec: StoredSpec, tokens: Tokens, hostToken?: string): Promise<void> {
    const ctx = this.ctx({ runId: row.run_id, attemptId: row.attempt_id, podName: row.name })
    const fail = async (reason: CapFailureReason, detail: string) => {
      this.log.warn(`provision ${row.name} failed: ${reason} (${detail})`)
      await this.d.pool.query(
        `update workspace set state = 'terminated', state_at = now(), failure_reason = $2 where id = $1 and state = 'creating'`,
        [row.id, reason],
      )
    }
    // W21 / K-082: leftovers of the same name go first.
    for (const kind of ['Pod', 'Secret', 'NetworkPolicy', 'CiliumNetworkPolicy'] as const) {
      const r = await this.d.cluster.delete(
        kind,
        this.ns,
        kind === 'Secret' ? `${row.name}-cred` : row.name,
        ctx,
      )
      if (!r.ok) return fail(provisionReason(r.reason), r.evidence.error)
    }
    let clone: { username: string; token: string } | null = null
    if (spec.cloneRepo && row.attempt_id && row.run_id && !hostToken) {
      const c = await this.d.git.issueCloneCredential(
        {
          attemptId: row.attempt_id,
          runId: row.run_id,
          project: spec.cloneRepo.projectId,
          durationBudgetS: spec.durationBudgetSec,
        },
        ctx,
      )
      if (c.kind !== 'applied') {
        const transient = c.kind === 'unknown' || (c.kind === 'failed' && isTransient(c.reason))
        return fail(
          transient ? 'core/workspace:clone-grant-unavailable' : 'core/workspace:provision-refused',
          c.kind === 'failed' ? c.reason : c.kind,
        )
      }
      clone = { username: c.value.username, token: c.value.token }
    }
    const depCache = hostToken ? null : await this.depCacheFor(row, spec, ctx)
    const file = hostToken
      ? { host: row.name, slots: spec.slots ?? this.cfg.sessionHost.slots }
      : this.attemptFile(spec, clone, depCache)
    if (file === null)
      return fail(
        'core/workspace:provision-refused',
        'no clone URL: set GITLAB_BASE_URL / CAP_GIT_BASE_URL or pass an absolute repo.cloneUrl',
      )
    const json = JSON.stringify(file)
    if (Buffer.byteLength(json) > MAX_SPEC_BYTES)
      return fail('core/workspace:provision-refused', 'attempt spec over the Secret limit')
    const credData: Record<string, string> = hostToken
      ? { 'host-token': hostToken }
      : { token: tokens.runner, 'model-token': tokens.model, 'attempt.json': json }
    // The NetworkPolicy goes in before the Pod exists: no attempt Pod ever runs unfenced (inv 10).
    const egress = await this.resolveEgress(hostToken ? [] : spec.guardrail.egress)
    for (const pol of fencePolicies(row.name, this.ns, this.d.schema, egress, this.cfg)) {
      const np = await this.d.cluster.apply(pol, ctx)
      if (!np.ok)
        return fail(
          isTransient(np.reason)
            ? 'core/workspace:provision-transient'
            : 'core/workspace:networkpolicy-missing',
          np.evidence.error,
        )
    }
    const objects: K8sObject[] = [
      credentialSecret(row.name, this.ns, this.d.schema, credData),
      workspacePod(
        {
          name: row.name,
          namespace: this.ns,
          schema: this.d.schema,
          kind: hostToken ? 'host' : row.kind,
          imageRef: row.image_ref,
          bundleRef: row.bundle_ref,
          resources: row.resources,
          durationBudgetSec: hostToken ? 7 * 24 * 3600 : row.duration_budget_sec,
          enlargeStep: row.enlarge_step,
          ...(row.attempt_id ? { attemptId: row.attempt_id } : {}),
          ...(depCache
            ? { depCache: { claim: depCache.claim, readOnly: depCache.role === 'read' } }
            : {}),
        },
        this.cfg,
      ),
    ]
    for (const obj of objects) {
      const r = await this.d.cluster.apply(obj, ctx)
      if (!r.ok) return fail(provisionReason(r.reason), r.evidence.error)
    }
    await this.d.pool.query(
      `update workspace set state = 'pending', state_at = now() where id = $1 and state = 'creating'`,
      [row.id],
    )
  }

  // RNR's attempt.json: the clone credential goes into repo.cloneUrl (read-only grant, never a push
  // credential, G-EXT-1); the dependency cache, when this Workspace gets one, into depCache.
  attemptFile(
    spec: StoredSpec,
    clone: { username: string; token: string } | null,
    depCache: { key: string } | null,
  ): Record<string, unknown> | null {
    const file = JSON.parse(JSON.stringify(spec.attemptSpec ?? { launch: spec.launch })) as Record<
      string,
      unknown
    > & { repo?: { cloneUrl?: string } }
    if (clone && spec.cloneRepo) {
      const raw = file.repo?.cloneUrl ?? ''
      const base = /^https?:\/\//.test(raw)
        ? raw
        : this.cfg.gitBaseUrl
          ? `${this.cfg.gitBaseUrl}/${spec.cloneRepo.projectId}.git`
          : null
      if (!base) return null
      const u = new URL(base)
      u.username = encodeURIComponent(clone.username)
      u.password = encodeURIComponent(clone.token)
      file.repo = { ...(file.repo ?? {}), cloneUrl: u.toString() }
    }
    if (depCache) file.depCache = { volumePath: DEPS_CACHE_DIR, key: depCache.key }
    return file
  }

  // K-098 / Q-026: one cache per (Run, image, install spec); RNR subdivides by lockfile fingerprint.
  // The first Workspace fills it (read-write); while it is live the others install cold (no shared
  // write); once it is gone the cache is ready and later Workspaces mount it read-only.
  async depCacheFor(
    row: WsRow,
    spec: StoredSpec,
    ctx: CallContext,
  ): Promise<{ key: string; claim: string; role: 'fill' | 'read' } | null> {
    const install = (spec.attemptSpec as { install?: unknown } | undefined)?.install
    if (!install || !row.run_id || row.kind !== 'attempt') return null
    const key = sha256Hex(`${row.image_ref}\n${JSON.stringify(install)}`).slice(0, 32)
    const claim = depCacheClaimName(this.d.schema, row.run_id)
    const role = await withTransaction(this.d.pool, async (tx) => {
      const cur = (
        await tx.query<{ state: string; filler_live: boolean }>(
          `select d.state, exists (select 1 from workspace w where w.id = d.filler_workspace and w.state in ('admitted','creating','pending','ready')) as filler_live
           from dependency_cache d where run_id = $1 and image_digest = $2 and lockfile_hash = $3 and tree_hash = '' for update`,
          [row.run_id, row.image_ref, key],
        )
      ).rows[0]
      if (!cur) {
        await tx.query(
          `insert into dependency_cache (run_id, image_digest, lockfile_hash, tree_hash, volume, size_mi, state, filler_workspace)
           values ($1, $2, $3, '', $4, $5, 'filling', $6)`,
          [row.run_id, row.image_ref, key, claim, this.cfg.dependencyCache.maxMiPerRun, row.id],
        )
        return 'fill' as const
      }
      if (cur.state === 'ready') return 'read' as const
      if (cur.state === 'filling' && !cur.filler_live) {
        await tx.query(
          `update dependency_cache set state = 'ready' where run_id = $1 and image_digest = $2 and lockfile_hash = $3 and tree_hash = ''`,
          [row.run_id, row.image_ref, key],
        )
        return 'read' as const
      }
      return null
    })
    if (!role) return null
    const pvc = await this.d.cluster.apply(
      depCachePvc(this.d.schema, row.run_id, this.ns, this.cfg.dependencyCache.maxMiPerRun),
      ctx,
    )
    if (!pvc.ok) {
      this.log.warn(`dependency cache volume ${claim}: ${pvc.reason}; installing cold`)
      if (role === 'fill')
        await this.d.pool.query(
          `delete from dependency_cache where run_id = $1 and lockfile_hash = $2 and state = 'filling'`,
          [row.run_id, key],
        )
      return null
    }
    return { key, claim, role }
  }

  // ------------------------------------------------------------------ warm pool (K-084)

  // Fill: a warm Pod waits (deny-all NetworkPolicy, no credentials) until claimed.
  async provisionWarm(row: WsRow): Promise<void> {
    const ctx = this.ctx({ podName: row.name })
    const deny = networkPolicy(row.name, this.ns, this.d.schema, [], this.cfg)
    for (const obj of [
      // deny-all under its own name, so the claim can add the Attempt's policy before this one goes (inv 10)
      { ...deny, metadata: { ...deny.metadata, name: warmPolicyName(row.name) } },
      workspacePod(
        {
          name: row.name,
          namespace: this.ns,
          schema: this.d.schema,
          kind: 'attempt',
          imageRef: row.image_ref,
          bundleRef: row.bundle_ref,
          resources: row.resources,
          durationBudgetSec: 0,
          enlargeStep: 0,
          warm: true,
        },
        this.cfg,
      ),
    ]) {
      const r = await this.d.cluster.apply(obj, ctx)
      if (!r.ok) {
        await this.d.pool.query(
          `update workspace set state = 'terminated', state_at = now(), failure_reason = $2 where id = $1`,
          [row.id, provisionReason(r.reason)],
        )
        await this.release(row.id, 'orphan')
        return
      }
    }
    await this.d.pool.query(
      `update workspace set state = 'pending', state_at = now() where id = $1 and state = 'creating'`,
      [row.id],
    )
  }

  // Claim: the Attempt's NetworkPolicy replaces the deny-all one, then token, model-token and
  // attempt.json are written into the Pod's tmpfs and the runner is released. false = cold start (W23).
  async claimWarm(row: WsRow, spec: StoredSpec, tokens: Tokens): Promise<boolean> {
    const ctx = this.ctx({ runId: row.run_id, attemptId: row.attempt_id, podName: row.name })
    try {
      let clone: { username: string; token: string } | null = null
      if (spec.cloneRepo && row.attempt_id && row.run_id) {
        const c = await this.d.git.issueCloneCredential(
          {
            attemptId: row.attempt_id,
            runId: row.run_id,
            project: spec.cloneRepo.projectId,
            durationBudgetS: spec.durationBudgetSec,
          },
          ctx,
        )
        if (c.kind !== 'applied') throw new Error(`clone credential: ${c.kind}`)
        clone = { username: c.value.username, token: c.value.token }
      }
      const file = this.attemptFile(spec, clone, null)
      if (!file) throw new Error('no clone URL')
      // Inv 10, never unfenced: the Attempt's policies (selecting the same Pod) go in first, then the warm deny-all
      // (its own name) goes; NetworkPolicies are additive, so the Pod is always selected by at least one.
      for (const pol of fencePolicies(
        row.name,
        this.ns,
        this.d.schema,
        await this.resolveEgress(spec.guardrail.egress),
        this.cfg,
      )) {
        const np = await this.d.cluster.apply(pol, ctx)
        if (!np.ok) throw new Error(`${pol.kind}: ${np.reason}`)
      }
      const del = await this.d.cluster.delete(
        'NetworkPolicy',
        this.ns,
        warmPolicyName(row.name),
        ctx,
      )
      if (!del.ok) throw new Error(`delete NetworkPolicy: ${del.reason}`)
      // Token, model token and attempt.json travel on the exec's stdin (tty off), never in argv (visible in the API
      // server's request log and the Pod's process list).
      const payload = Buffer.from(
        JSON.stringify({
          token: tokens.runner,
          modelToken: tokens.model,
          attempt: JSON.stringify(file),
        }),
      )
      const fin = await this.execCollect(
        row,
        [
          `${BUNDLE_DIR}/bin/node`,
          '-e',
          WARM_WRITE_SCRIPT,
          WARM_HARNESS_DIR,
          String(payload.length),
        ],
        30_000,
        payload,
      )
      if (!fin.includes('__CAP_OK__')) throw new Error(`write files: ${fin.slice(-200)}`)
      await this.d.pool.query(
        `update workspace set state = 'pending', state_at = now() where id = $1 and state = 'creating'`,
        [row.id],
      )
      return true
    } catch (err) {
      this.log.warn(`warm claim ${row.name} failed, cold start: ${errorMessage(err)}`)
      await this.d.pool.query(
        `update workspace set state = 'terminated', state_at = now() where id = $1 and state = 'creating'`,
        [row.id],
      )
      return false
    }
  }

  async resolveEgress(entries: { host: string; port: number }[]): Promise<EgressTarget[]> {
    const resolve =
      this.d.resolveHost ??
      (async (h: string) => (await lookup(h, { all: true })).map((a) => a.address))
    return Promise.all(
      entries.map(async (e) => {
        try {
          return { ...e, ips: await resolve(e.host) }
        } catch {
          return { ...e, ips: [] } // unresolvable: not rendered (deny), RNR's egress probe reports it
        }
      }),
    )
  }

  // ------------------------------------------------------------------ status / adopt / ready

  toStatus(r: WsRow, nowIso: string): WorkspaceStatus {
    return {
      workspaceId: r.id,
      name: r.name,
      impl: r.impl,
      // A requeued Workspace (never scheduled, K-291) reads as waiting until it is admitted again.
      state: r.release_reason === 'requeue' ? 'waiting' : r.state,
      oob: r.oob,
      ...(r.failure_reason ? { failureReason: r.failure_reason } : {}),
      observedAt: nowIso,
      ...(r.killed_for === 'duration' ? { killedFor: 'duration' as const } : {}),
    }
  }

  async status(workspaceId: string): Promise<WorkspaceStatus | 'cluster-unreadable'> {
    const { rows } = await this.d.pool.query<WsRow & { now_iso: string }>(
      `select w.*, to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as now_iso from workspace w where id = $1`,
      [workspaceId],
    )
    const r = rows[0]
    if (!r) throw new Error(`unknown workspace ${workspaceId}`)
    // K-072: while the cluster cannot be read, a live Workspace's state is not guessed.
    if (
      r.impl === 'pod' &&
      (r.state === 'pending' || r.state === 'ready') &&
      this.d.hlt.inOutage('cluster')
    )
      return 'cluster-unreadable'
    return this.toStatus(r, r.now_iso)
  }

  async adopt(attemptId: string): Promise<WorkspaceStatus | 'none'> {
    const { rows } = await this.d.pool.query<{ id: string }>(
      `select id from workspace where attempt_id = $1 and state <> 'destroyed' order by admitted_at desc limit 1`,
      [attemptId],
    )
    if (!rows[0]) return 'none'
    const s = await this.status(rows[0].id)
    return s === 'cluster-unreadable' ? 'none' : s
  }

  async markReady(attemptId: string): Promise<void> {
    await this.d.pool.query(
      `update workspace set state = 'ready', state_at = now(), ready_at = now()
        where attempt_id = $1 and state = 'pending'`,
      [attemptId],
    )
  }

  async recordRunnerMarkers(attemptId: string, markers: RunnerMarker[]): Promise<void> {
    if (markers.length === 0) return
    const oob = markers.map((m) => ({ kind: 'runner-marker', marker: m }))
    await this.d.pool.query(
      `update workspace set oob = oob || $2::jsonb where attempt_id = $1 and state <> 'destroyed'`,
      [attemptId, JSON.stringify(oob)],
    )
  }

  // ------------------------------------------------------------------ release / destroy

  async release(workspaceId: string, why: ReleaseReason, killedFor?: 'duration'): Promise<void> {
    const { rows } = await this.d.pool.query<WsRow>(
      `update workspace set state = case when state = 'admitted' and not claimed then 'destroyed' else 'releasing' end,
              state_at = now(), release_reason = coalesce(release_reason, $2), killed_for = coalesce($3, killed_for),
              released_at = case when state = 'admitted' and not claimed then now() else released_at end
        where id = $1 and state not in ('releasing','destroyed') returning *`,
      [workspaceId, why, killedFor ?? null],
    )
    await notify(this.d.pool, CAP_RELEASE_CHANNEL, workspaceId)
    if (rows[0]?.state === 'releasing') await this.destroy(rows[0])
  }

  // releasing -> destroyed: objects and sub-resources deleted (K-082). A failure leaves the row in
  // releasing for the cleanup loop (K-083: infra, never counted).
  async destroy(row: WsRow): Promise<boolean> {
    try {
      await this.d.terminals?.closeAllFor(row.id)
      if (row.impl === 'pod') {
        const ctx = this.ctx({ runId: row.run_id, attemptId: row.attempt_id, podName: row.name })
        await this.saveLogTail(row, ctx)
        // The clone grant goes first (idempotent): a Pod that outlives a failed delete holds no live credential.
        if (row.attempt_id && row.spec?.cloneRepo)
          await this.d.git.revokeCloneCredentials({ attemptId: row.attempt_id }, ctx)
        for (const [kind, name] of [
          ['Pod', row.name],
          ['Secret', `${row.name}-cred`],
          ['NetworkPolicy', row.name],
          ['NetworkPolicy', warmPolicyName(row.name)],
          ['CiliumNetworkPolicy', row.name],
        ] as const) {
          const r = await this.d.cluster.delete(kind, this.ns, name, ctx)
          if (!r.ok) throw new Error(`delete ${kind} ${name}: ${r.reason}`)
        }
        if (row.host_id && !row.attempt_id) await this.hostGone(row.name)
      }
      this.slotHandover.delete(row.id)
      // Only the caller that moved the row releasing → destroyed requeues it, in the same transaction (a second
      // destroy of the same row, from the cleanup loop or revokeRun, must not queue the request twice).
      await withTransaction(this.d.pool, async (tx) => {
        const u = await tx.query(
          `update workspace set state = 'destroyed', state_at = now(), released_at = now() where id = $1 and state = 'releasing'
            returning release_reason`,
          [row.id],
        )
        if (u.rowCount === 1 && u.rows[0].release_reason === 'requeue') await this.requeue(row, tx)
      })
      await notify(this.d.pool, CAP_RELEASE_CHANNEL, row.id)
      return true
    } catch (err) {
      await this.d.pool.query(
        `update workspace set cleanup_fail = cleanup_fail + 1 where id = $1`,
        [row.id],
      )
      this.log.warn(`destroy ${row.name}: ${errorMessage(err)}`)
      return false
    }
  }

  // K-093: the container log's last 64 KiB goes to STO before the Pod is deleted. Best effort: a Pod
  // already gone has no log to keep, and that never blocks the delete.
  private async saveLogTail(row: WsRow, ctx: CallContext): Promise<void> {
    if (!this.d.store || !row.attempt_id || !row.run_id) return
    const tail = await this.d.cluster.logs(this.ns, row.name, 64 * 1024, ctx, WORKSPACE_CONTAINER)
    if (tail.kind !== 'content' || tail.value === '') return
    const put = await this.d.store.put({
      attemptId: row.attempt_id,
      runId: row.run_id,
      phase: 'workspace',
      name: `${row.name}.log`,
      class: 'log-tail',
      body: Buffer.from(tail.value, 'utf8'),
      ...(row.unit ? { unit: row.unit } : {}),
    })
    if (put.kind === 'stored')
      await this.d.pool.query(`update workspace set log_tail_ref = $2 where id = $1`, [
        row.id,
        put.ref.id,
      ])
    else this.log.warn(`log tail of ${row.name} not stored: ${put.reason}`)
  }

  // CP2 / K-291: never scheduled -> back to the queue with the original enteredAt, nothing counted.
  private async requeue(row: WsRow, db: Queryable = this.d.pool): Promise<void> {
    if (row.waiting_id) {
      const r = await db.query(
        `update waiting_set set state = 'waiting', left_at = null, cause = 'capacity', cause_at = now() where id = $1 and state = 'admitted'`,
        [row.waiting_id],
      )
      if ((r.rowCount ?? 0) > 0) return
    }
    if (!row.spec) return
    await db.query(
      `insert into waiting_set (kind, run_id, attempt_id, request, entered_at, size_level, kind_rank, cause, cause_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'capacity', now())`,
      [
        row.kind,
        row.run_id,
        row.attempt_id,
        JSON.stringify(row.spec),
        row.admitted_at,
        row.size === 'heavy' ? 1 : 0,
        row.kind === 'attempt' ? 0 : 1,
      ],
    )
  }

  async abandonWaiting(attemptId: string): Promise<void> {
    await withTransaction(this.d.pool, async (tx) => {
      await tx.query(
        `update waiting_set set state = 'abandoned', left_at = now(), cause_at = now() where attempt_id = $1 and state in ('waiting','admitted')`,
        [attemptId],
      )
      await tx.query(
        `update workspace set state = 'destroyed', state_at = now(), released_at = now(), release_reason = 'requeue'
          where attempt_id = $1 and state = 'admitted' and not claimed`,
        [attemptId],
      )
      await notify(tx, CAP_RELEASE_CHANNEL, attemptId)
    })
  }

  // ------------------------------------------------------------------ OOM / sizes

  async maxAdmissibleSize(_kind: WorkspaceKind): Promise<Resources> {
    const snap = await this.snapshot(this.d.pool)
    return (
      maxAdmissible(this.cfg, snap.allowance, snap.level) ?? {
        cpuRequestMilli: 0,
        cpuLimitMilli: 0,
        memRequestMi: 0,
        memLimitMi: 0,
        pidsLimit: 0,
        ephemeralRequestMi: 0,
        ephemeralLimitMi: 0,
      }
    )
  }

  async proposeOomResize(attemptId: string, req: WorkspaceRequest): Promise<OomProposal> {
    const { rows } = await this.d.pool.query<WsRow>(
      `select * from workspace where attempt_id = $1 order by admitted_at desc limit 1`,
      [attemptId],
    )
    const row = rows[0]
    const oom = row?.oob.find((o): o is Extract<OobEvidence, { kind: 'oom' }> => o.kind === 'oom')
    const max = await this.maxAdmissibleSize(req.kind)
    return proposeOom(
      {
        memLimitMi: oom?.memLimitMi ?? null,
        step: row?.enlarge_step ?? req.memEnlargeStep ?? 0,
        size: req.size,
        container: oom?.container ?? 'workspace',
        largestAdmissibleMemMi: max.memLimitMi,
      },
      this.cfg,
    )
  }

  // ------------------------------------------------------------------ docs-run change set (K-127)

  async applyChangeSet(workspaceId: string, changes: FileChange[]): Promise<UndoLog> {
    const { rows } = await this.d.pool.query<WsRow>(`select * from workspace where id = $1`, [
      workspaceId,
    ])
    const row = rows[0]
    if (!row || row.kind !== 'docs-run')
      throw new Error('applyChangeSet: only a docs-run Workspace')
    if (row.state !== 'ready' && row.state !== 'pending')
      throw new Error(`applyChangeSet: Workspace is ${row?.state}`)
    for (const c of changes) {
      if (c.path.startsWith('/') || c.path.split('/').includes('..') || c.path === '')
        throw new Error(`applyChangeSet: path outside the tree: ${c.path}`)
    }
    const arg = Buffer.from(JSON.stringify(changes)).toString('base64')
    if (arg.length > 96_000) throw new Error('applyChangeSet: change set too large for one exec')
    const out = await this.execCollect(
      row,
      [`${BUNDLE_DIR}/bin/node`, '-e', CHANGESET_SCRIPT, arg],
      60_000,
    )
    const ok = /__CAP_UNDO__([A-Za-z0-9+/=\r\n]*)__END__/.exec(out)
    if (!ok) {
      const err = /__CAP_ERR__(.*?)__END__/s.exec(out)
      throw new Error(`applyChangeSet failed: ${err ? err[1] : out.slice(-300)}`)
    }
    return JSON.parse(Buffer.from(ok[1].replace(/\s/g, ''), 'base64').toString('utf8')) as UndoLog
  }

  private async execCollect(
    row: WsRow,
    cmd: string[],
    timeoutMs: number,
    stdin?: Buffer,
  ): Promise<string> {
    const r = await this.d.cluster.exec(
      this.ns,
      row.name,
      cmd,
      this.ctx({ runId: row.run_id, podName: row.name }),
      stdin ? { tty: false } : undefined,
    )
    if (!r.ok) throw new Error(`exec: ${r.reason}`)
    const sock = r.value
    if (stdin) sock.send(0, stdin)
    return new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = []
      const timer = setTimeout(() => {
        sock.close()
        reject(new Error('exec timed out'))
      }, timeoutMs)
      sock.onFrame((f) => {
        if (f[0] === 1 || f[0] === 2) chunks.push(f.subarray(1))
      })
      sock.onError((e) => {
        clearTimeout(timer)
        reject(e)
      })
      sock.onClose(() => {
        clearTimeout(timer)
        resolve(Buffer.concat(chunks).toString('utf8'))
      })
    })
  }

  // ------------------------------------------------------------------ RunCredentials (D-13.1, P11, FF-22)

  async revokeRun(runId: string, why: 'kill' | 'stop'): Promise<RevokeReport> {
    const rows = await withTransaction(this.d.pool, async (tx) => {
      await tx.query(
        `update waiting_set set state = 'abandoned', left_at = now(), cause_at = now() where run_id = $1 and state in ('waiting','admitted')`,
        [runId],
      )
      await tx.query(
        `update workspace set state = 'destroyed', state_at = now(), released_at = now(), release_reason = $2
          where run_id = $1 and state = 'admitted' and not claimed`,
        [runId, why],
      )
      // A killed / stopped Run's request is never requeued: 'requeue' is replaced by the revoke reason.
      const r = await tx.query<WsRow>(
        `update workspace set state = 'releasing', state_at = now(),
                release_reason = case when release_reason is null or release_reason = 'requeue' then $2 else release_reason end
          where run_id = $1 and state in ('admitted','creating','pending','ready','terminated','warm-idle') returning *`,
        [runId, why],
      )
      await tx.query(
        `update workspace set release_reason = $2 where run_id = $1 and state = 'releasing' and release_reason = 'requeue'`,
        [runId, why],
      )
      const pending = await tx.query<WsRow>(
        `select * from workspace where run_id = $1 and state = 'releasing'`,
        [runId],
      )
      await notify(tx, CAP_RELEASE_CHANNEL, runId)
      return [...new Map([...r.rows, ...pending.rows].map((x) => [x.id, x])).values()]
    })
    const mgw = await this.d.mgw.revokeRun(runId)
    const clone = await this.d.git.revokeCloneCredentials({ runId }, this.ctx({ runId }))
    let released = 0
    for (const row of rows) if (await this.destroy(row)) released++
    if (clone.pending > 0 || released < rows.length) {
      throw new Error(
        `revokeRun ${runId}: ${clone.pending} clone grants pending, ${rows.length - released} Workspaces not yet deleted`,
      )
    }
    return {
      scopedTokens: mgw.tokens,
      cloneGrants: clone.revoked,
      workspacesReleased: released,
      lanesAborted: mgw.aborted,
    }
  }

  // ------------------------------------------------------------------ ImageProbePort

  async state(imageRef: string): Promise<{ state: ImageProbeState; reason?: CapFailureReason }> {
    const { rows } = await this.d.pool.query<{
      state: ImageProbeState
      reason: CapFailureReason | null
    }>(`select state, reason from image_probe where image_ref = $1`, [imageRef])
    const r = rows[0]
    return r ? { state: r.state, ...(r.reason ? { reason: r.reason } : {}) } : { state: 'unprobed' }
  }

  // ------------------------------------------------------------------ SessionHost (K-101, F-112)

  // A slot in a live host with a free slot and the same image; else start a host if it fits; else
  // null (the caller falls back to a Pod of its own: same contract, FF-05).
  private async requestSlot(spec: StoredSpec, tokens: Tokens): Promise<AdmitResult | null> {
    let newHost: { row: WsRow; token: string } | null = null
    const result = await withTransaction(this.d.pool, async (tx): Promise<AdmitResult | null> => {
      await this.lockPool(tx)
      const existing = (
        await tx.query<WsRow>(
          `select * from workspace where attempt_id = $1 and state not in ('destroyed','releasing')`,
          [spec.correlation.attemptId],
        )
      ).rows[0]
      if (existing) return { status: 'admitted', workspaceId: existing.id, name: existing.name }
      const probe = await this.ensureProbe(tx, spec.imageRef)
      if (probe.state !== 'ok') return null
      const hostRows = (
        await tx.query<WsRow & { used: number }>(
          `select h.*, (select count(*)::int from workspace s where s.impl = 'sessionhost-slot' and s.host_id = h.name
                          and s.state in ('pending','ready')) as used
             from workspace h
            where h.impl = 'pod' and h.host_id is not null and h.attempt_id is null and h.state in ('creating','pending','ready')
              and h.image_ref = $1 and h.bundle_ref = $2 and h.size = $3
              and (h.heartbeat_at is null or h.heartbeat_at > now() - make_interval(secs => $4))
            order by used asc`,
          [spec.imageRef, spec.bundleRef, spec.size, this.cfg.sessionHost.heartbeatSec * 3],
        )
      ).rows
      let host: WsRow | undefined = hostRows.find(
        (h) => h.used < (h.spec?.slots ?? this.cfg.sessionHost.slots),
      )
      if (!host) {
        const snap = await this.snapshot(tx)
        const one = this.resourcesOf(spec, snap)
        const n = this.cfg.sessionHost.slots
        const res: Resources = {
          ...one,
          cpuRequestMilli: one.cpuRequestMilli * n,
          cpuLimitMilli: one.cpuLimitMilli * n,
          memRequestMi: one.memRequestMi * n,
          memLimitMi: one.memLimitMi * n,
          pidsLimit: one.pidsLimit * n,
        }
        if (!fits(snap.held, res, snap.allowance, snap.level) || this.d.hlt.inOutage('cluster'))
          return null
        const hostId = randomUUID()
        const token = randomBytes(32).toString('base64url')
        const hostSpec: StoredSpec = {
          ...spec,
          correlation: {},
          attemptSpec: undefined,
          slots: n,
          durationBudgetSec: 7 * 24 * 3600,
        }
        const created = await this.insertWorkspace(tx, hostSpec, res, 'creating', true, null, {
          name: workspaceName(this.d.schema, hostId, 'host'),
        })
        await tx.query(`update workspace set host_id = name, host_token_hash = $2 where id = $1`, [
          created.id,
          sha256Hex(token),
        ])
        host = { ...created, host_id: created.name }
        newHost = { row: host, token }
      }
      const slot = await this.insertWorkspace(
        tx,
        spec,
        resourcesFor(this.cfg, spec.size, 0, null),
        'pending',
        false,
        null,
        {
          impl: 'sessionhost-slot',
          hostId: host.name,
        },
      )
      await tx.query(
        `update workspace set dispatch_deadline_at = now() + make_interval(secs => $2) where id = $1`,
        [slot.id, this.cfg.sessionHost.dispatchDeadlineSec],
      )
      this.slotHandover.set(slot.id, { tokens, spec })
      return { status: 'admitted', workspaceId: slot.id, name: slot.name }
    })
    const nh = newHost as { row: WsRow; token: string } | null
    if (nh)
      await this.provision(nh.row, nh.row.spec as StoredSpec, { runner: '', model: '' }, nh.token)
    return result
  }

  // The host's poll (heartbeat): CAS-claims undelivered slots (never re-sent once handed over) and
  // tells the host which held attempts were let go of.
  async hostPoll(
    hostName: string,
    token: string,
    held: string[],
  ): Promise<
    | { kind: 'unauthorized' }
    | { kind: 'exit'; reason: string; cancel: string[] }
    | { kind: 'wait'; cancel: string[] }
    | {
        kind: 'next'
        attemptId: string
        attemptSpec: unknown
        launch: unknown
        tokens: Tokens
        durationBudgetSec: number
        cancel: string[]
      }
  > {
    const host = (
      await this.d.pool.query<WsRow & { host_token_hash: string }>(
        `select * from workspace where name = $1 and impl = 'pod' and host_id = name and state <> 'destroyed'`,
        [hostName],
      )
    ).rows[0]
    if (!host || !host.host_token_hash || !safeEqual(host.host_token_hash, sha256Hex(token)))
      return { kind: 'unauthorized' }
    if (host.state === 'releasing' || host.state === 'terminated')
      return { kind: 'exit', reason: `host ${host.state}`, cancel: held }
    await this.d.pool.query(
      `update workspace set heartbeat_at = now(),
              state = case when state = 'pending' then 'ready' else state end,
              ready_at = coalesce(ready_at, case when state = 'pending' then now() end)
        where id = $1`,
      [host.id],
    )
    const live = (
      await this.d.pool.query<{ attempt_id: string }>(
        `select attempt_id from workspace where impl = 'sessionhost-slot' and host_id = $1 and state in ('pending','ready') and attempt_id = any($2::uuid[])`,
        [hostName, held.filter(isUuid)],
      )
    ).rows.map((r) => r.attempt_id)
    const cancel = held.filter((h) => !live.includes(h))
    const claim = (
      await this.d.pool.query<WsRow>(
        `update workspace set claimed = true where id = (
         select id from workspace where impl = 'sessionhost-slot' and host_id = $1 and state = 'pending' and not claimed
            and dispatch_deadline_at > now() order by admitted_at limit 1 for update skip locked)
       returning *`,
        [hostName],
      )
    ).rows[0]
    if (!claim) return { kind: 'wait', cancel }
    const h = this.slotHandover.get(claim.id)
    this.slotHandover.delete(claim.id)
    if (!h || !claim.attempt_id) {
      // Restarted backend: the tokens are gone. The slot fails as a transient provision; VEX retries.
      await this.d.pool.query(
        `update workspace set state = 'terminated', state_at = now(), failure_reason = 'core/workspace:provision-transient' where id = $1`,
        [claim.id],
      )
      return { kind: 'wait', cancel }
    }
    return {
      kind: 'next',
      attemptId: claim.attempt_id,
      attemptSpec: h.spec.attemptSpec ?? null,
      launch: h.spec.launch,
      tokens: h.tokens,
      durationBudgetSec: claim.duration_budget_sec,
      cancel,
    }
  }

  // Host gone (deleted, vanished, missed heartbeats): every slot gets oob host-lost (infra).
  async hostGone(hostName: string): Promise<number> {
    const { rowCount } = await this.d.pool.query(
      `update workspace set state = 'terminated', state_at = now(), failure_reason = 'core/workspace:session-host-lost',
              oob = oob || jsonb_build_array(jsonb_build_object('kind', 'host-lost', 'hostId', $1::text))
        where impl = 'sessionhost-slot' and host_id = $1 and state in ('pending','ready')`,
      [hostName],
    )
    return rowCount ?? 0
  }
}

// One rename step after every temp file is written; on any error the temp files are removed.
const warmPolicyName = (name: string): string => `${name}-warm`

// Warm claim: reads exactly argv[2] bytes of JSON from stdin, writes the three files 0400 into argv[1], then .start.
// An error prints only its name: a JSON.parse message can quote the (secret) input.
const WARM_WRITE_SCRIPT = [
  "const fs = require('fs'), path = require('path'); const d = process.argv[1], n = Number(process.argv[2]); const bufs = []; let got = 0;",
  "process.stdin.on('data', (c) => { bufs.push(c); got += c.length; if (got < n) return; process.stdin.pause();",
  "  try { const j = JSON.parse(Buffer.concat(bufs).subarray(0, n).toString('utf8')); process.umask(0o077);",
  "    for (const [f, v] of [['token', j.token], ['model-token', j.modelToken], ['attempt.json', j.attempt]]) fs.writeFileSync(path.join(d, f), v, { mode: 0o400 });",
  "    fs.writeFileSync(path.join(d, '.start'), ''); process.stdout.write('__CAP_OK__\\n') }",
  "  catch (e) { process.stdout.write('__CAP_ERR__' + (e && e.name) + '__END__\\n') } process.exit(0) })",
].join('\n')

const CHANGESET_SCRIPT = [
  "const fs=require('fs'),path=require('path');const root='/work/repo';",
  "const ch=JSON.parse(Buffer.from(process.argv[1],'base64').toString());const undo=[];const tmps=[];",
  'try{for(const c of ch){const p=path.resolve(root,c.path);',
  "if(!p.startsWith(root+'/'))throw new Error('outside the tree: '+c.path);",
  "let before=null;try{before=fs.readFileSync(p,'utf8')}catch(e){if(e.code!=='ENOENT')throw e}",
  "undo.push({path:c.path,before});fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p+'.cap-tmp',c.content);tmps.push(p)}",
  "for(const p of tmps)fs.renameSync(p+'.cap-tmp',p);",
  "process.stdout.write('__CAP_UNDO__'+Buffer.from(JSON.stringify(undo)).toString('base64')+'__END__\\n')",
  "}catch(e){for(const p of tmps){try{fs.unlinkSync(p+'.cap-tmp')}catch(_){}}process.stdout.write('__CAP_ERR__'+String(e&&e.message)+'__END__\\n');process.exit(1)}",
].join('')

const TRANSIENT = new Set([
  'core/external:transient',
  'core/external:timeout',
  'core/external:rate-limited',
  'core/external:outage',
  'core/external:retry-budget-spent',
])

export function isTransient(reason: string): boolean {
  return TRANSIENT.has(reason)
}

export function provisionReason(reason: string): CapFailureReason {
  if (isTransient(reason)) return 'core/workspace:provision-transient'
  if (reason === 'core/external:credential-rejected' || reason === 'core/external:scope-rejected')
    return 'core/workspace:cluster-credential-rejected'
  return 'core/workspace:provision-refused'
}

// Host-token hashes are fixed-length hex; compare in constant time.
function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
