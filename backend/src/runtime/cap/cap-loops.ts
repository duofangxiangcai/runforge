import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { errorMessage } from '../../core/util/error-message'
import { notify, withTransaction, type DrainLoops } from '../../engine/shell'
import {
  CAP_ADMITTED_CHANNEL,
  type CapFailureReason,
  type OobEvidence,
  type QueueCause,
  type Size,
} from './cap.types'
import {
  CAP_PROBE_CHANNEL,
  CAP_RELEASE_CHANNEL,
  type CapacityService,
  type StoredSpec,
  type WsRow,
} from './capacity.service'
import {
  classifyPull,
  LABEL_WORKSPACE,
  networkPolicy,
  observePod,
  ownLabels,
  probePod,
  PROBE_RESOURCES,
  pullFailing,
  pullOob,
  pullStalled,
  workspaceName,
  type PullCause,
} from './pod-manifest'
import { addHeld, admitNext, allowanceOf, fits, nextShedLevel, stepOvercommit } from './pool'

// The CAP loops (§5): cap-admit (NOTIFY on release + 15 s), cap-observe (30 s poll: EXT's ClusterPort
// has no watch), cap-cleanup (5 min), cap-sample (60 s), cap-probe (on demand), and the outbox consumer
// 'cap' for revokeRun. Each is a DrainLoop (bulkhead, watchdog tick, thrown step retried next tick).

function isWarm(row: WsRow): boolean {
  return row.attempt_id === null && (row.spec as { warm?: boolean } | null)?.warm === true
}

const PULL_REASON: Record<PullCause, CapFailureReason> = {
  missing: 'core/workspace:image-missing',
  auth: 'core/workspace:image-auth',
  'registry-5xx': 'core/workspace:image-pull-transient',
  stalled: 'core/workspace:image-pull-transient',
}

export class CapLoops {
  constructor(private readonly svc: CapacityService) {}

  private get pool() {
    return this.svc.d.pool
  }
  private get cfg() {
    return this.svc.cfg
  }

  async start(loops: DrainLoops): Promise<void> {
    const probe = await loops.start({
      name: 'cap-probe',
      intervalS: 30,
      liveness: false,
      wakeChannels: [CAP_PROBE_CHANNEL],
      step: () => this.probeStep(),
    })
    this.svc.setProbeKick(() => probe.kick())
    await loops.start({
      name: 'cap-sample',
      intervalS: 60,
      liveness: true,
      step: () => this.once(() => this.sampleStep()),
    })
    await loops.start({
      name: 'cap-admit',
      intervalS: 15,
      liveness: true,
      wakeChannels: [CAP_RELEASE_CHANNEL],
      step: () => this.once(() => this.admitStep()),
    })
    await loops.start({
      name: 'cap-observe',
      intervalS: 30,
      liveness: true,
      step: () => this.once(() => this.observeStep()),
    })
    await loops.start({
      name: 'cap-cleanup',
      intervalS: 300,
      liveness: true,
      step: () => this.once(() => this.cleanupStep()),
    })
    await loops.start({
      name: 'cap-revoke',
      intervalS: 5,
      liveness: true,
      wakeChannels: ['outbox'],
      step: () => this.revokeStep(),
    })
  }

  // A round loop: one pass per tick (returns 0 so the drain shell sleeps).
  private async once(fn: () => Promise<unknown>): Promise<number> {
    await fn()
    return 0
  }

  private async dbNowMs(): Promise<number> {
    return Number(
      (
        await this.pool.query<{ ms: string }>(
          `select (extract(epoch from clock_timestamp()) * 1000)::bigint as ms`,
        )
      ).rows[0].ms,
    )
  }

  // ------------------------------------------------------------------ cap-admit (admitNext, K-300)

  async admitStep(): Promise<void> {
    await this.admitQueue()
    await this.warmStep()
  }

  // K-084 / D-13.9: warm Pods count in the same Σ; filled only below shed level 3, never ahead of a
  // waiting Attempt; at shed level ≥ 3 (or when no longer configured) they are released.
  async warmStep(): Promise<void> {
    const wp = this.cfg.warmPool
    const shed =
      (await this.pool.query<{ level: number }>(`select level from shed_level where id = 1`))
        .rows[0]?.level ?? 0
    const warm = (
      await this.pool.query<WsRow>(
        `select * from workspace where attempt_id is null and kind = 'attempt' and (spec->>'warm')::boolean is true
          and state in ('creating','pending','warm-idle')`,
      )
    ).rows
    for (const w of [...warm]) {
      if (
        w.state === 'warm-idle' &&
        (shed >= 3 || !wp.imageRefs.includes(w.image_ref) || warm.length > wp.maxWorkspaces)
      ) {
        await this.svc.release(w.id, 'collected')
        warm.splice(warm.indexOf(w), 1)
      }
    }
    if (
      wp.maxWorkspaces === 0 ||
      wp.imageRefs.length === 0 ||
      shed >= 3 ||
      this.svc.d.hlt.inOutage('cluster')
    )
      return
    const toFill: WsRow[] = []
    await withTransaction(this.pool, async (tx) => {
      await tx.query(`select id from capacity_pool_lock where id = 1 for update`)
      const waiting = (
        await tx.query<{ n: number }>(
          `select count(*)::int as n from waiting_set where state = 'waiting' and kind = 'attempt'`,
        )
      ).rows[0].n
      if (waiting > 0) return
      const snap = await this.svc.snapshot(tx)
      let held = snap.held
      let count = warm.length
      for (const imageRef of wp.imageRefs) {
        if (count >= wp.maxWorkspaces) break
        const ok = (
          await tx.query(`select 1 from image_probe where image_ref = $1 and state = 'ok'`, [
            imageRef,
          ])
        ).rowCount
        if (!ok) {
          await this.svc.ensureProbe(tx, imageRef)
          continue
        }
        const bundleRef = this.cfg.runner.bundleRef || imageRef
        const spec = {
          kind: 'attempt',
          correlation: {},
          size: 'light',
          imageRef,
          bundleRef,
          durationBudgetSec: 0,
          warm: true,
        } as unknown as StoredSpec
        const res = this.svc.resourcesOf(spec, snap)
        if (!fits(held, res, snap.allowance, snap.level)) break
        toFill.push(await this.svc.insertWorkspace(tx, spec, res, 'creating', true, null))
        held = addHeld(held, res)
        count++
      }
    })
    for (const row of toFill) await this.svc.provisionWarm(row)
  }

  async admitQueue(): Promise<void> {
    await withTransaction(this.pool, async (tx) => {
      await tx.query(`select id from capacity_pool_lock where id = 1 for update`)
      // A reservation nobody claimed goes back to the queue, enteredAt kept (K-292).
      const stale = await tx.query<{ waiting_id: string | null }>(
        `update workspace set state = 'destroyed', state_at = now(), released_at = now(), release_reason = 'requeue'
          where state = 'admitted' and not claimed and state_at < now() - make_interval(secs => $1) returning waiting_id`,
        [this.cfg.admittedClaimSec],
      )
      for (const s of stale.rows) {
        if (s.waiting_id)
          await tx.query(
            `update waiting_set set state = 'waiting', left_at = null where id = $1 and state = 'admitted'`,
            [s.waiting_id],
          )
      }
      // CP10: a non-attempt kind past its wait limit gets busy.
      await tx.query(
        `update waiting_set set state = 'busy', left_at = now(), cause_at = now()
          where state = 'waiting' and kind <> 'attempt' and deadline_at is not null and deadline_at < now()`,
      )
      if (this.svc.d.hlt.inOutage('cluster')) {
        await tx.query(
          `update waiting_set set cause = 'cluster-outage', cause_at = now() where state = 'waiting' and cause is distinct from 'cluster-outage'`,
        )
        return
      }
      const snap = await this.svc.snapshot(tx)
      const requests = new Map(
        (
          await tx.query<{ id: string; request: StoredSpec }>(
            `select id, request from waiting_set where state = 'waiting'`,
          )
        ).rows.map((r) => [r.id, r.request]),
      )
      let cands = await this.svc.waitingCandidates(tx, snap)
      let held = snap.held
      const runHeld = new Map(snap.runHeld)
      const runLast = new Map(snap.runLast)
      let causes = new Map<string, QueueCause>()
      for (;;) {
        const d = admitNext(cands, {
          nowMs: snap.nowMs,
          held,
          allowance: snap.allowance,
          level: snap.level,
          shedLevel: snap.shed,
          perRunMax: this.cfg.perRunMax,
          backfillLockMs: this.cfg.backfillLockMin * 60_000,
          runHeld,
          runLastAdmittedMs: runLast,
        })
        for (const id of d.busy)
          await tx.query(
            `update waiting_set set state = 'busy', left_at = now(), cause_at = now() where id = $1`,
            [id],
          )
        if (!d.admit) {
          causes = d.causes
          break
        }
        const c = cands.find((x) => x.id === d.admit)!
        const spec = requests.get(c.id)!
        await this.svc.insertWorkspace(tx, spec, c.resources, 'admitted', false, c.id)
        await tx.query(
          `update waiting_set set state = 'admitted', left_at = now(), cause_at = now() where id = $1`,
          [c.id],
        )
        await notify(tx, CAP_ADMITTED_CHANNEL, spec.correlation.attemptId ?? c.id)
        held = addHeld(held, c.resources)
        if (c.runId) {
          runHeld.set(c.runId, (runHeld.get(c.runId) ?? 0) + 1)
          runLast.set(c.runId, snap.nowMs)
        }
        cands = cands.filter((x) => x.id !== c.id && !d.busy.includes(x.id))
      }
      for (const [id, cause] of causes) {
        await tx.query(
          `update waiting_set set cause = $2, cause_at = now() where id = $1 and cause is distinct from $2`,
          [id, cause],
        )
      }
    })
  }

  // ------------------------------------------------------------------ cap-observe

  private async terminate(
    row: WsRow,
    reason: CapFailureReason | null,
    oob: OobEvidence[],
  ): Promise<void> {
    const r = await this.pool.query(
      `update workspace set state = 'terminated', state_at = now(), failure_reason = coalesce($2, failure_reason), oob = oob || $3::jsonb
        where id = $1 and state in ('creating','pending','ready','warm-idle')`,
      [row.id, reason, JSON.stringify(oob)],
    )
    if ((r.rowCount ?? 0) === 0) return
    if (row.host_id && !row.attempt_id) await this.svc.hostGone(row.name)
    // Nobody collects a probe or a session host: release them here.
    if (row.kind === 'probe' || (row.host_id && !row.attempt_id) || isWarm(row))
      await this.svc.release(row.id, 'collected')
  }

  async finishProbe(
    imageRef: string,
    state: 'ok' | 'rejected' | 'failed',
    reason: CapFailureReason | null,
  ): Promise<void> {
    await this.pool.query(
      `update image_probe set state = $2, reason = $3, last_probe_at = now(),
              consecutive_fail = case when $2 = 'failed' then consecutive_fail + 1 else 0 end
        where image_ref = $1`,
      [imageRef, state, reason],
    )
    if (state === 'rejected')
      await this.svc.d.hlt.raise('registry', 'image-config', { imageRef, reason })
    await notify(this.pool, CAP_RELEASE_CHANNEL, 'probe') // queued requests for this image may go now
  }

  async observeStep(): Promise<void> {
    const rows = (
      await this.pool.query<WsRow>(
        `select * from workspace where impl = 'pod' and state in ('creating','pending','ready','warm-idle')`,
      )
    ).rows
    const nowMs = await this.dbNowMs()
    // Slots never picked up by their host before the dispatch deadline.
    await this.pool.query(
      `update workspace set state = 'terminated', state_at = now(), failure_reason = 'core/workspace:provision-transient'
        where impl = 'sessionhost-slot' and state = 'pending' and not claimed and dispatch_deadline_at < now()`,
    )
    if (rows.length === 0 || this.svc.d.hlt.inOutage('cluster')) return // K-072/K-073: state unchanged
    const list = await this.svc.d.cluster.list(
      'Pod',
      this.svc.ns,
      ownLabels(this.svc.d.schema),
      this.svc.ctx({}),
    )
    if (list.kind !== 'content') return
    const pods = new Map(list.value.map((p) => [p.metadata?.name ?? '', p]))
    for (const row of rows) {
      try {
        await this.observeOne(row, pods.get(row.name), nowMs)
      } catch (err) {
        this.svc.log.warn(`observe ${row.name}: ${errorMessage(err)}`)
      }
    }
    // Session hosts that stopped polling (3 × heartbeat; 300 s grace for the first poll).
    const hb = this.cfg.sessionHost.heartbeatSec * 3
    const lost = (
      await this.pool.query<WsRow>(
        `select * from workspace where impl = 'pod' and host_id = name and attempt_id is null and state in ('pending','ready')
            and coalesce(heartbeat_at, admitted_at + interval '300 seconds') < now() - make_interval(secs => $1)`,
        [hb],
      )
    ).rows
    for (const h of lost)
      await this.terminate(h, 'core/workspace:session-host-lost', [
        { kind: 'host-lost', hostId: h.name },
      ])
  }

  private async observeOne(
    row: WsRow,
    pod: Record<string, unknown> | undefined,
    nowMs: number,
  ): Promise<void> {
    const probeOf = row.kind === 'probe' ? (row.spec?.probeOf ?? row.image_ref) : null
    if (row.state === 'creating') {
      // Crash between commit and create: the tokens are gone, so fail it as transient (W2).
      if (!pod && nowMs - row.state_at.getTime() > 300_000) {
        await this.terminate(row, 'core/workspace:provision-transient', [])
        if (probeOf)
          await this.finishProbe(probeOf, 'failed', 'core/workspace:image-probe-transient')
      }
      return
    }
    if (!pod) {
      await this.terminate(row, null, [{ kind: 'vanished' }])
      if (probeOf) await this.finishProbe(probeOf, 'failed', 'core/workspace:image-probe-transient')
      return
    }
    const obs = observePod(pod)
    if (obs.evicted) {
      const msg = String(
        (pod.status as { message?: unknown } | undefined)?.message ?? 'node pressure',
      )
      await this.terminate(row, 'core/workspace:evicted', [
        { kind: 'evicted', nodeCondition: msg.slice(0, 200) },
      ])
      if (probeOf) await this.finishProbe(probeOf, 'failed', 'core/workspace:image-probe-transient')
      return
    }
    if (obs.oomKilled) {
      await this.terminate(row, null, [
        { kind: 'oom', container: 'workspace', memLimitMi: obs.memLimitMi },
      ])
      if (probeOf) await this.finishProbe(probeOf, 'failed', 'core/workspace:image-probe-transient')
      return
    }
    if (obs.terminated || obs.phase === 'Succeeded' || obs.phase === 'Failed') {
      if (probeOf) {
        const ok = obs.terminated?.exitCode === 0 || (!obs.terminated && obs.phase === 'Succeeded')
        await this.finishProbe(
          probeOf,
          ok ? 'ok' : 'rejected',
          ok ? null : 'core/workspace:image-contract-rejected',
        )
      }
      await this.terminate(row, null, [])
      return
    }
    // A warm Pod is idle (claimable) once its container runs (K-084).
    if (isWarm(row) && row.state === 'pending' && obs.phase === 'Running') {
      await this.pool.query(
        `update workspace set state = 'warm-idle', state_at = now() where id = $1 and state = 'pending'`,
        [row.id],
      )
      return
    }
    if (row.state !== 'pending' || obs.phase !== 'Pending') return
    if (
      obs.unschedulableSinceMs !== null &&
      nowMs - obs.unschedulableSinceMs > this.cfg.scheduleGraceSec * 1000
    ) {
      const upd = await this.pool.query<WsRow>(
        `update workspace set state = 'releasing', state_at = now(), release_reason = 'requeue', oob = oob || $2::jsonb
          where id = $1 and state = 'pending' returning *`,
        [
          row.id,
          JSON.stringify([{ kind: 'never-scheduled', graceSec: this.cfg.scheduleGraceSec }]),
        ],
      )
      if (upd.rows[0]) await this.svc.destroy(upd.rows[0])
      return
    }
    const ev = await this.svc.d.cluster.events(
      this.svc.ns,
      row.name,
      this.svc.ctx({ podName: row.name }),
    )
    if (ev.kind === 'failed') return
    const reasons =
      ev.kind === 'content'
        ? ev.value.map((e) => String((e as { reason?: unknown }).reason ?? ''))
        : []
    let cause: PullCause | null = null
    if (pullFailing(obs, reasons)) {
      const p = await this.svc.d.cluster.probeImage(
        row.image_ref,
        this.svc.ctx({ podName: row.name }),
      )
      cause = classifyPull(p.kind === 'failed' ? p.reason : null)
    } else if (
      pullStalled(reasons, (nowMs - row.state_at.getTime()) / 1000, this.cfg.imagePullDeadlineSec)
    ) {
      cause = 'stalled'
    }
    if (!cause) return
    await this.terminate(row, PULL_REASON[cause], [pullOob(cause)])
    if (cause === 'missing' || cause === 'auth')
      await this.svc.d.hlt.raise('registry', 'image-config', { imageRef: row.image_ref, cause })
    if (probeOf) {
      const config = cause === 'missing' || cause === 'auth'
      await this.finishProbe(
        probeOf,
        config ? 'rejected' : 'failed',
        config ? 'core/workspace:image-probe-rejected' : 'core/workspace:image-probe-transient',
      )
    }
  }

  // ------------------------------------------------------------------ cap-cleanup

  private async job(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn()
      const prev = await this.pool.query<{ consecutive_fail: number }>(
        `insert into cleanup_job_state (job, consecutive_fail, last_ok_at) values ($1, 0, now())
         on conflict (job) do update set consecutive_fail = 0, last_ok_at = now(), last_error = null
         returning (select consecutive_fail from cleanup_job_state where job = $1) as consecutive_fail`,
        [name],
      )
      if ((prev.rows[0]?.consecutive_fail ?? 0) >= 3)
        await this.svc.d.hlt.recover(`cleanup:${name}`, 'cleanup-failing')
    } catch (err) {
      // K-083: infra, retried next round, never counted; three in a row raise an alert.
      const { rows } = await this.pool.query<{ consecutive_fail: number }>(
        `insert into cleanup_job_state (job, consecutive_fail, last_error) values ($1, 1, $2)
         on conflict (job) do update set consecutive_fail = cleanup_job_state.consecutive_fail + 1, last_error = $2
         returning consecutive_fail`,
        [name, errorMessage(err).slice(0, 500)],
      )
      if (rows[0].consecutive_fail >= 3)
        await this.svc.d.hlt.raise(`cleanup:${name}`, 'cleanup-failing', {
          error: errorMessage(err).slice(0, 300),
        })
    }
  }

  async cleanupStep(): Promise<void> {
    const outage = () => this.svc.d.hlt.inOutage('cluster')
    await this.job('releasing', async () => {
      const rows = (
        await this.pool.query<WsRow>(`select * from workspace where state = 'releasing'`)
      ).rows
      let failed = 0
      for (const r of rows) if (!(await this.svc.destroy(r))) failed++
      if (failed > 0) throw new Error(`${failed} Workspaces could not be deleted`)
    })
    // K-015 / K-073: the duration reaper, never while the cluster is unreadable; a silent live Pod is
    // not reaped (only age past budget + grace counts).
    await this.job('reaper', async () => {
      if (outage()) return
      const rows = (
        await this.pool.query<{ id: string }>(
          `select id from workspace where kind = 'attempt' and state = 'ready' and attempt_id is not null
              and ready_at + make_interval(secs => duration_budget_sec + $1) < now()`,
          [this.cfg.durationReaperGraceMin * 60],
        )
      ).rows
      for (const r of rows) await this.svc.release(r.id, 'budget', 'duration')
    })
    await this.job('orphans', async () => {
      if (outage()) return
      for (const kind of ['Pod', 'Secret', 'NetworkPolicy', 'CiliumNetworkPolicy']) {
        const list = await this.svc.d.cluster.list(
          kind,
          this.svc.ns,
          ownLabels(this.svc.d.schema),
          this.svc.ctx({}),
        )
        if (
          list.kind === 'failed' &&
          kind === 'CiliumNetworkPolicy' &&
          list.reason === 'core/external:not-found'
        )
          continue // no Cilium CRD
        if (list.kind === 'failed') throw new Error(`list ${kind}: ${list.reason}`)
        if (list.kind !== 'content') continue
        // The live set is read after the list: a Workspace created between the two reads is never taken for an orphan.
        const { rows: liveRows } = await this.pool.query<{ name: string; now: Date }>(
          `select name, now() as now from workspace where state not in ('destroyed') union all select null, now()`,
        )
        const live = new Set(liveRows.map((r) => r.name).filter(Boolean))
        const nowMs = liveRows[liveRows.length - 1].now.getTime()
        for (const o of list.value) {
          const owner = o.metadata?.labels?.[LABEL_WORKSPACE] ?? o.metadata?.name ?? ''
          if (!owner || live.has(owner)) continue
          // Objects younger than 2 minutes may belong to a create still in flight (row and object not yet both visible).
          const created = Date.parse(String(o.metadata?.creationTimestamp ?? ''))
          if (!Number.isFinite(created) || nowMs - created < 2 * 60_000) continue
          const r = await this.svc.d.cluster.delete(
            kind,
            this.svc.ns,
            o.metadata?.name ?? '',
            this.svc.ctx({ podName: owner }),
          )
          if (!r.ok) throw new Error(`delete orphan ${kind} ${o.metadata?.name}: ${r.reason}`)
        }
      }
      // F-107: ready/terminated attempt Workspaces whose Attempt no VEX lease holds (read-only view).
      const hasView = (
        await this.pool.query<{ v: string | null }>(
          `select to_regclass('vex_attempt_view')::text as v`,
        )
      ).rows[0].v
      if (!hasView) return
      const orphans = (
        await this.pool.query<{ id: string }>(
          `select w.id from workspace w join vex_attempt_view v on v.attempt_id = w.attempt_id
            where w.kind = 'attempt' and w.state in ('ready','terminated') and v.lease_holder is null
              and w.state_at < now() - interval '10 minutes'`,
        )
      ).rows
      for (const o of orphans) await this.svc.release(o.id, 'orphan')
    })
    // Backstop of the outbox revoke (crash between kill commit and revoke): cancelled or stopped Runs
    // that still hold a Workspace or a queue row.
    await this.job('revoke-redrive', async () => {
      const runs = (
        await this.pool.query<{ run_id: string; cancelled: boolean }>(
          `select e.run_id, e.cancelled from run_current_entry e
            where (e.cancelled or e.hold_reason = 'stopped')
              and (exists (select 1 from workspace w where w.run_id = e.run_id and w.state not in ('destroyed'))
                   or exists (select 1 from waiting_set q where q.run_id = e.run_id and q.state in ('waiting','admitted')))`,
        )
      ).rows
      for (const r of runs) await this.svc.revokeRun(r.run_id, r.cancelled ? 'kill' : 'stop')
    })
    await this.job('probe-gc', async () => {
      await this.pool.query(
        `delete from image_probe where last_used_at < now() - interval '30 days' and state <> 'probing'`,
      )
      await this.pool.query(
        `update image_probe p set state = 'failed', reason = 'core/workspace:image-probe-transient', consecutive_fail = consecutive_fail + 1
          where p.state = 'probing' and p.last_probe_at < now() - make_interval(secs => $1)
            and not exists (select 1 from workspace w where w.kind = 'probe' and w.spec->>'probeOf' = p.image_ref
                             and w.state in ('creating','pending','ready'))`,
        [this.cfg.probe.timeoutSec + 300],
      )
    })
    // K-098: a Run's cache volume goes once the Run ended and none of its Workspaces is left.
    await this.job('dependency-cache', async () => {
      const runs = (
        await this.pool.query<{ run_id: string; volume: string }>(
          `select distinct d.run_id, d.volume from dependency_cache d join run r on r.id = d.run_id
          where d.cleaned_at is null and r.state in ('done','cancelled')
            and not exists (select 1 from workspace w where w.run_id = d.run_id and w.state <> 'destroyed')`,
        )
      ).rows
      let failed = 0
      for (const r of runs) {
        await this.pool.query(`update dependency_cache set state = 'cleaning' where run_id = $1`, [
          r.run_id,
        ])
        const del = await this.svc.d.cluster.delete(
          'PersistentVolumeClaim',
          this.svc.ns,
          r.volume,
          this.svc.ctx({ runId: r.run_id }),
        )
        if (del.ok)
          await this.pool.query(
            `update dependency_cache set cleaned_at = now() where run_id = $1`,
            [r.run_id],
          )
        else {
          failed++
          await this.pool.query(
            `update dependency_cache set cleanup_fail = cleanup_fail + 1 where run_id = $1`,
            [r.run_id],
          )
        }
      }
      await this.pool.query(`delete from dependency_cache where cleaned_at is not null`)
      if (failed > 0) throw new Error(`${failed} dependency cache volumes could not be deleted`)
    })
    // Idle session hosts (no live slot for 10 min) are released.
    await this.job('hosts', async () => {
      const idle = (
        await this.pool.query<{ id: string }>(
          `select h.id from workspace h
            where h.impl = 'pod' and h.host_id = h.name and h.attempt_id is null and h.state = 'ready'
              and not exists (select 1 from workspace s where s.impl = 'sessionhost-slot' and s.host_id = h.name
                               and (s.state in ('pending','ready') or s.state_at > now() - interval '10 minutes'))
              and h.admitted_at < now() - interval '10 minutes'`,
        )
      ).rows
      for (const h of idle) await this.svc.release(h.id, 'collected')
    })
  }

  // ------------------------------------------------------------------ cap-sample

  async sampleStep(): Promise<void> {
    const nc = await this.svc.d.cluster.nodeCapacity(this.svc.ctx({}))
    let node: Parameters<typeof allowanceOf>[0] = null
    let conditions: string[] = []
    if (nc.kind === 'content' && nc.value.nodes.length > 0) {
      const ns = nc.value.nodes
      node = {
        allocCpuMilli: ns.reduce((s, n) => s + n.allocatable.cpuMilli, 0),
        allocMemBytes: ns.reduce((s, n) => s + n.allocatable.memoryBytes, 0),
        nonOwnCpuMilli: ns.reduce((s, n) => s + n.nonOwnRequests.cpuMilli, 0),
        nonOwnMemBytes: ns.reduce((s, n) => s + n.nonOwnRequests.memoryBytes, 0),
      }
      conditions = [
        ...new Set(
          ns.flatMap((n) =>
            ['MemoryPressure', 'DiskPressure', 'PIDPressure'].filter(
              (c) => n.conditions[c] === 'True',
            ),
          ),
        ),
      ]
      await this.svc.d.hlt.recover('cluster', 'capacity-unreadable')
    } else {
      await this.svc.d.hlt.raise('cluster', 'capacity-unreadable', {
        reason: nc.kind === 'failed' ? nc.reason : 'no nodes',
      }) // CP5
    }
    const live = (
      await this.pool.query<{ name: string; size: Size }>(
        `select name, size from workspace where impl = 'pod' and state in ('pending','ready')`,
      )
    ).rows
    const pm = await this.svc.d.cluster.podMetrics(
      this.svc.ns,
      ownLabels(this.svc.d.schema),
      this.svc.ctx({}),
    )
    const sizeOf = new Map(live.map((r) => [r.name, r.size]))
    const ws =
      pm.kind === 'content'
        ? pm.value
            .filter((m) => sizeOf.has(m.name))
            .map((m) => ({ name: m.name, size: sizeOf.get(m.name), mi: m.workingSetMi }))
        : null
    const stats = (
      await this.pool.query<{ oom: number; evict: number; oldest: number; samples: number }>(
        `select (select count(*)::int from workspace where state_at > now() - interval '10 minutes' and oob @> '[{"kind":"oom"}]') as oom,
                (select count(*)::int from workspace where state_at > now() - interval '10 minutes' and oob @> '[{"kind":"evicted"}]') as evict,
                (select coalesce(extract(epoch from now() - min(entered_at)), 0)::int from waiting_set where state = 'waiting' and kind = 'attempt') as oldest,
                (select count(*)::int from capacity_sample where at > now() - make_interval(hours => $1) and own_working_set is not null) as samples`,
        [this.cfg.overcommit.ownPeakWindowH],
      )
    ).rows[0]
    const peaks = (
      await this.pool.query<{ size: Size; p95: number }>(
        `select e->>'size' as size, percentile_cont(0.95) within group (order by (e->>'mi')::float) as p95
           from capacity_sample s, jsonb_array_elements(case when jsonb_typeof(s.own_working_set) = 'array' then s.own_working_set else '[]'::jsonb end) e
          where s.at > now() - make_interval(hours => $1) group by 1`,
        [this.cfg.overcommit.ownPeakWindowH],
      )
    ).rows
    const snap = await this.svc.snapshot(this.pool)
    await this.pool.query(
      `insert into capacity_sample (at, node_alloc, other_tenant_req, guaranteed_req, own_req, own_working_set, own_oom_10m, own_evict_10m,
                                    node_conditions, oldest_wait_s, per_size_peak)
       values (now(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10) on conflict (at) do nothing`,
      [
        node ? JSON.stringify(node) : null,
        JSON.stringify(this.cfg.hostBudget.otherTenants),
        JSON.stringify(this.cfg.hostBudget.guaranteed),
        JSON.stringify(snap.held),
        ws ? JSON.stringify(ws) : null,
        stats.oom,
        stats.evict,
        conditions,
        stats.oldest,
        JSON.stringify(Object.fromEntries(peaks.map((p) => [p.size, Math.ceil(Number(p.p95))]))),
      ],
    )
    const nowMs = await this.dbNowMs()
    // Overcommit back-off (CP9): pressure -> off; unreadable -> 1.00 (K-295).
    const oc = (
      await this.pool.query<{
        level: string
        state: 'off' | 'stepping' | 'capped'
        changed_at: Date
      }>(`select level, state, changed_at from overcommit_level where id = 1`)
    ).rows[0]
    const pressure = !node || !ws ? null : conditions.length > 0 || stats.oom + stats.evict > 0
    const prev = { level: Number(oc.level), state: oc.state, changedAtMs: oc.changed_at.getTime() }
    const next = stepOvercommit(prev, pressure, stats.samples >= 10, nowMs, this.cfg)
    if (next !== prev) {
      await this.pool.query(
        `update overcommit_level set level = $1, state = $2, changed_at = now(), reason = $3 where id = 1`,
        [
          next.level,
          next.state,
          pressure === null ? 'unreadable' : pressure ? 'pressure' : 'no pressure',
        ],
      )
    }
    // Shed level (P4): own queue age, own working set, own OOM/evictions, kubelet conditions only.
    const allowance = allowanceOf(node, this.cfg)
    const wsSum = ws ? ws.reduce((s, m) => s + m.mi, 0) : null
    const signals = {
      oldestAttemptWaitMin: stats.oldest / 60,
      workingSetPct: wsSum !== null && allowance.memMi > 0 ? (wsSum / allowance.memMi) * 100 : null,
      ownOomOrEvict10m: stats.oom + stats.evict,
      nodePressure: conditions.length > 0,
    }
    const sh = (
      await this.pool.query<{ level: number; since: Date }>(
        `select level, since from shed_level where id = 1`,
      )
    ).rows[0]
    const shed = nextShedLevel(
      { level: sh.level, sinceMs: sh.since.getTime() },
      signals,
      nowMs,
      this.cfg,
    )
    await this.pool.query(
      `update shed_level set level = $1, since = case when level = $1 then since else now() end, signals = $2 where id = 1`,
      [shed.level, JSON.stringify(signals)],
    )
    if (shed.level === 4) await this.svc.d.hlt.raise('capacity', 'shed-level-4', signals)
    else if (sh.level === 4) await this.svc.d.hlt.recover('capacity', 'shed-level-4')
  }

  // ------------------------------------------------------------------ cap-probe (K-100, Q-006)

  async probeStep(): Promise<number> {
    if (this.svc.d.hlt.inOutage('registry')) return 0
    const ref = await withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<{ image_ref: string }>(
        `select image_ref from image_probe
          where state = 'unprobed' or (state = 'failed' and last_probe_at < now() - interval '5 minutes')
          order by last_used_at desc limit 1 for update skip locked`,
      )
      if (!rows[0]) return null
      await tx.query(
        `update image_probe set state = 'probing', last_probe_at = now() where image_ref = $1`,
        [rows[0].image_ref],
      )
      return rows[0].image_ref
    })
    if (!ref) return 0
    // No registry pre-check: the probe Pod pulls only if the image is not on the node (IfNotPresent),
    // so a node-local image (imported into containerd, not in the registry) probes fine; a pull
    // failure is classified by the registry's answer in cap-observe (K-297).
    // The probe Workspace (doubles as the pre-pull, M-18): admitted through the same pool.
    const row = await withTransaction(this.pool, async (tx: PoolClient) => {
      await tx.query(`select id from capacity_pool_lock where id = 1 for update`)
      const snap = await this.svc.snapshot(tx)
      if (!fits(snap.held, PROBE_RESOURCES, snap.allowance, snap.level)) {
        await tx.query(`update image_probe set state = 'unprobed' where image_ref = $1`, [ref])
        return null
      }
      const spec = {
        kind: 'probe',
        correlation: {},
        size: 'light',
        imageRef: ref,
        bundleRef: '',
        durationBudgetSec: this.cfg.probe.timeoutSec,
        probeOf: ref,
      } as unknown as StoredSpec
      const id = randomUUID()
      return this.svc.insertWorkspace(tx, spec, PROBE_RESOURCES, 'creating', true, null, {
        name: workspaceName(this.svc.d.schema, id, 'pod'),
        kind: 'probe',
      })
    })
    if (!row) return 0
    const ctx = this.svc.ctx({ podName: row.name })
    for (const obj of [
      networkPolicy(row.name, this.svc.ns, this.svc.d.schema, [], this.cfg),
      probePod(row.name, this.svc.ns, this.svc.d.schema, ref, this.cfg),
    ]) {
      const r = await this.svc.d.cluster.apply(obj, ctx)
      if (!r.ok) {
        await this.terminate(row, 'core/workspace:image-probe-transient', [])
        await this.finishProbe(ref, 'failed', 'core/workspace:image-probe-transient')
        return 1
      }
    }
    await this.pool.query(
      `update workspace set state = 'pending', state_at = now() where id = $1 and state = 'creating'`,
      [row.id],
    )
    return 1
  }

  // ------------------------------------------------------------------ outbox consumer 'cap' (ENG ⇢ CAP)

  async revokeStep(): Promise<number> {
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<{
        id: string
        run_id: string
        payload: { why?: string; reason?: string }
      }>(
        `select o.id, o.run_id, o.payload from outbox_v o
           left join revoke_log r on r.outbox_id = o.id
          where o.consumer = 'cap' and o.kind = 'revokeRun' and o.not_before <= now()
            and not exists (select 1 from outbox_cancelled c where c.outbox_id = o.id)
            and (r.outbox_id is null or (r.state = 'failed' and r.at < now() - interval '1 minute'))
          order by o.id limit 5 for update of o skip locked`,
      )
      for (const o of rows) {
        const why = (o.payload?.why ?? o.payload?.reason) === 'stop' ? 'stop' : 'kill'
        try {
          const report = await this.svc.revokeRun(o.run_id, why)
          await tx.query(
            `insert into revoke_log (outbox_id, run_id, state, report) values ($1, $2, 'done', $3)
             on conflict (outbox_id) do update set state = 'done', report = $3, tries = revoke_log.tries + 1, at = now()`,
            [o.id, o.run_id, JSON.stringify(report)],
          )
        } catch (err) {
          await tx.query(
            `insert into revoke_log (outbox_id, run_id, state, report) values ($1, $2, 'failed', $3)
             on conflict (outbox_id) do update set state = 'failed', report = $3, tries = revoke_log.tries + 1, at = now()`,
            [o.id, o.run_id, JSON.stringify({ error: errorMessage(err).slice(0, 500) })],
          )
        }
      }
      return rows.length
    })
  }
}
