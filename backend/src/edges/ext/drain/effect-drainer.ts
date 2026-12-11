import { Logger } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { errorMessage } from '../../../core/util/error-message'
import { notify, withTransaction, type DrainLoop, type DrainLoops } from '../../../engine/shell'
import { isInternalTicketId } from '../../../relay/internal/internal-config'
import {
  canonicalJson,
  type ConfirmResult,
  type EffectRequest,
  type EffectResult,
  type EffectorManifest,
  type Hosted,
  type HostFailed,
  type PluginHost,
  type PluginId,
} from '../../../visit/ph'
import type { HltService } from '../../hlt/hlt.service'
import { mask } from '../ports/mask'
import type { NotifyPort } from '../ports/notify/notify.port'
import {
  HOLD_AT_ONCE_REASONS,
  type ExtFailureReason,
  type OutboundWrapper,
  type Subject,
} from '../ports/types'
import { TICKET_PROJECTION } from '../effectors/core-effectors'
import type { EffectContextLoader } from '../effectors/effect-context'

// EXT.drain (EXT §3.1, §4.4): drains ENG's outbox for consumer 'ext' (kind effect | notify). One
// execution row per outbox entry, the only retryer (ENG EI-18): claim with SKIP LOCKED in a short
// transaction (inFlight + attempt token), call the Effector through PH outside any transaction, then
// one transaction for the execution state plus its outcome row, then NOTIFY sweep_wake. An unknown
// result is confirmed by a fresh read-back before any retry, including every row found inFlight at
// startup (K-222). Staleness drops only Effects whose Visit was left or whose Run was cancelled; an
// ended Run alone is never stale (K-229, K-205).

export interface DrainOptions {
  tickS: number
  batch: number
  pool: number
  transientFirstS: number
  transientMaxS: number
  notifyTries: number // first try + 6 retries (K-228)
  notifyFirstDelayMin: number
  claimLeaseS: number
}

export const DEFAULT_DRAIN_OPTIONS: DrainOptions = {
  tickS: 5,
  batch: 10,
  pool: 2,
  transientFirstS: 30,
  transientMaxS: 600,
  notifyTries: 7,
  notifyFirstDelayMin: 5,
  claimLeaseS: 120,
}

export type DrainPh = Pick<PluginHost, 'invokeEffector' | 'confirmEffect' | 'entry' | 'reason'>

export interface DrainDeps {
  pool: Pool
  ph: DrainPh
  wrapper: Pick<OutboundWrapper, 'breakerState'> | null
  notifyPort: NotifyPort | null
  context: EffectContextLoader | null // params.run / params.hold / `from` Artifact (effectors/effect-context.ts)
  hlt: Pick<HltService, 'markNotified'> | null
  loops: DrainLoops | null
}

type OutcomeKind =
  | 'applied'
  | 'applied-by-operator'
  | 'transient'
  | 'mismatch'
  | 'refused'
  | 'holdAtOnce'
  | 'escalate'
  | 'dropped'

interface Claimed {
  id: string
  kind: 'effect' | 'notify'
  state: 'pending' | 'confirming'
  idem_key: string
  subject_kind: 'run' | 'plan' | 'pendingItem'
  subject_id: string
  run_id: string
  entry_key: string
  effect_name: string
  artifact_hash: string
  bound: string
  breaker_subject: string
  tries: number
  attempt_token: string
  payload: Record<string, unknown>
}

interface Applied {
  state: string
  outcome?: {
    kind: OutcomeKind
    reason?: string
    needsRebase?: boolean
    evidence?: Record<string, unknown>
  }
  nextAttemptS?: number
  externalRef?: string
  lastError?: string
  dropReason?: string
  record?: { audience: string[]; fallback: boolean } // effect_notification_delivery row
}

const WRITE_PORT_SUBJECT: Record<string, Subject> = {
  'gitHost.write': 'gitlab-write',
  'gitHost.git': 'gitlab-git',
  'configRepo.write': 'gitlab-write',
  'wiki.write': 'wiki',
  'notify.send': 'notify',
}
const HOLD_NAMES = new Set([
  'scope-refused',
  'credential-rejected',
  'scope-rejected',
  'hook-rejected',
])

const extReasonOf = (f: HostFailed): string | undefined => {
  const data = f.detail?.data as Record<string, unknown> | undefined
  const r = data?.reason ?? data?.extReason
  return typeof r === 'string' ? r : undefined
}
const refString = (f: HostFailed): string =>
  f.reasonRef.name.includes(':') ? f.reasonRef.name : `${f.reasonRef.element}:${f.reasonRef.name}`

// ENG pins downstream stations to the latest applied outcome whose evidence carries `mergeSha`. The
// Effector contract (PH Effector@1 `done`) has no field for it, so it is read off the merge Effectors'
// externalRef: PKD `<project>!<iid>:merged:<sha>`, PKT `<project>!<iid>@<sha>`.
export function mergeShaFromRef(externalRef: string): { mergeSha?: string } {
  const m = /(?::merged:|!\d+@)([0-9a-f]{7,40})$/.exec(externalRef)
  return m ? { mergeSha: m[1] } : {}
}

// EXT §4.5: the key every external write carries (and its marker, written by the port).
export function idempotencyKey(
  r: Pick<Claimed, 'subject_kind' | 'subject_id' | 'entry_key' | 'effect_name' | 'artifact_hash'>,
): string {
  return createHash('sha256')
    .update(
      canonicalJson([
        r.subject_kind,
        r.subject_id,
        r.entry_key,
        r.effect_name,
        r.artifact_hash ?? '',
      ]),
    )
    .digest('hex')
}

export class EffectDrainer {
  private readonly logger = new Logger('ExtDrain')
  private loop: DrainLoop | null = null
  private readonly opts: DrainOptions

  constructor(
    private readonly d: DrainDeps,
    opts: Partial<DrainOptions> = {},
  ) {
    this.opts = { ...DEFAULT_DRAIN_OPTIONS, ...opts }
  }

  async start(): Promise<void> {
    const n = await this.resumeInFlightAtStartup()
    if (n) this.logger.log(`${n} inFlight executions → confirming`)
    if (this.d.loops) {
      this.loop = await this.d.loops.start({
        name: 'ext.drain',
        intervalS: this.opts.tickS,
        liveness: true,
        wakeChannels: ['outbox'],
        step: (signal) => this.step(signal),
      })
    }
  }

  async stop(): Promise<void> {
    await this.loop?.stop()
  }

  // Every inFlight effect → confirming (K-222): a crash after the claim commit may have applied it.
  // A notification has no confirm read (at least once, G-EXT-2): back to pending.
  async resumeInFlightAtStartup(): Promise<number> {
    const { rowCount } = await this.d.pool.query(
      `update effect_execution set state = case kind when 'effect' then 'confirming' else 'pending' end,
              next_attempt_at = now(), attempt_token = null
        where state = 'inFlight'`,
    )
    return rowCount ?? 0
  }

  // One tick (exposed for selfchecks): bookkeeping, first sight, then claimed batches until none due.
  async tick(signal: AbortSignal = new AbortController().signal): Promise<number> {
    let total = 0
    for (let i = 0; i < 100; i++) {
      const n = await this.step(signal)
      total += n
      if (n === 0) break
    }
    return total
  }

  async step(signal: AbortSignal): Promise<number> {
    await this.applyResumed()
    await this.applyCancelled()
    await this.firstSight()
    const { go, seen } = await this.claim()
    for (let i = 0; i < go.length; i += this.opts.pool) {
      await Promise.all(go.slice(i, i + this.opts.pool).map((r) => this.process(r, signal)))
    }
    const hlt = await this.drainHealthNotifications()
    return seen + hlt
  }

  // outbox_resumed (redoEffect): held / failed / cancelled / refused → pending, tries reset.
  private async applyResumed(): Promise<void> {
    await this.d.pool.query(
      `update effect_execution e
          set state = case when e.state in ('held','failed','cancelled','refused') then 'pending' else e.state end,
              tries = case when e.state in ('held','failed','cancelled','refused') then 0 else e.tries end,
              next_attempt_at = now(), resumed_id = r.max_id, finished_at = null
         from (select outbox_id, max(id) as max_id from outbox_resumed group by outbox_id) r
        where r.outbox_id = e.id and r.max_id > coalesce(e.resumed_id, 0)`,
    )
  }

  // outbox_cancelled newer than the last resume: ENG reached the effect-retry Limit and applied onFail.
  private async applyCancelled(): Promise<void> {
    await this.d.pool.query(
      `update effect_execution e set state = 'cancelled', finished_at = now()
         from outbox_cancelled c
        where c.outbox_id = e.id and e.state = 'pending'
          and c.at > coalesce((select max(at) from outbox_resumed r where r.outbox_id = e.id), '-infinity')`,
    )
  }

  private async firstSight(): Promise<void> {
    const { rows } = await this.d.pool.query<{
      id: string
      idem_key: string
      bound: string
      kind: 'effect' | 'notify'
      subject_kind: string
      subject_id: string
      entry_key: string
      effect_name: string
      not_before: Date
      payload: Record<string, unknown>
      ticket_ref: string | null
    }>(
      `select o.id, o.idem_key, o.bound, o.kind, o.subject_kind, o.subject_id, o.entry_key, o.effect_name,
              o.not_before, o.payload, r.ticket_ref
         from outbox_v o left join run r on r.id = o.run_id
        where o.consumer = 'ext' and o.kind in ('effect','notify')
          and not exists (select 1 from effect_execution e where e.id = o.id)
        order by o.id limit 100`,
    )
    for (const o of rows) {
      await this.d.pool.query(
        `insert into effect_execution (id, idem_key, bound, kind, subject_kind, subject_id, entry_key, effect_name,
                                       breaker_subject, next_attempt_at, schema_version)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1) on conflict do nothing`,
        [
          o.id,
          o.idem_key,
          o.bound,
          o.kind,
          o.subject_kind,
          o.subject_id,
          o.entry_key,
          o.effect_name,
          this.breakerSubjectOf(o.kind, o.payload, o.ticket_ref),
          o.not_before,
        ],
      )
    }
  }

  breakerSubjectOf(
    kind: string,
    payload: Record<string, unknown>,
    ticketRef: string | null,
  ): string {
    if (kind === 'notify') return 'notify'
    const projection = payload.projection as { ticketRef?: string } | undefined
    if (projection) return this.ticketSubject(projection.ticketRef ?? ticketRef)
    const plugin = (payload.effector as { plugin?: string } | undefined)?.plugin
    const m = plugin
      ? (this.d.ph.entry(plugin as PluginId)?.plugin.manifest as EffectorManifest | undefined)
      : undefined
    for (const p of m?.ports ?? []) {
      if (p === 'ticket.write') {
        // ponytail: jira-owned refs share 'ticket:erpnext' for the pre-call park; the wrapper's own
        // breaker still short-circuits the right subject. Read RelayService.sourceOf if that matters.
        return this.ticketSubject(ticketRef)
      }
      if (WRITE_PORT_SUBJECT[p]) return WRITE_PORT_SUBJECT[p]
    }
    return 'none'
  }

  private ticketSubject(ticketRef: string | null | undefined): string {
    return ticketRef && isInternalTicketId(ticketRef) ? 'ticket:internal' : 'ticket:erpnext'
  }

  private breakerOpen(subject: string): boolean {
    if (subject === 'none' || !this.d.wrapper) return false
    return this.d.wrapper.breakerState(subject as Subject).state === 'open'
  }

  // Claim (one short tx): stale → dropped; parked rows (breaker open, plan not ready, previous outcome
  // not yet consumed by ENG) are pushed one tick; the rest become inFlight (or stay confirming) with
  // a fresh attempt token. `go` are the rows to call out for; `seen` counts every row handled (parked
  // rows are pushed past now(), so a batch of only parked rows is not selected again this tick).
  private async claim(): Promise<{ go: Claimed[]; seen: number }> {
    const woken: string[] = []
    const out = await withTransaction(this.d.pool, async (tx) => {
      const { rows } = await tx.query<
        Claimed & { last_outcome_id: string | null; consumed: boolean; cancelled: boolean }
      >(
        `select e.id, e.kind, e.state, e.idem_key, e.subject_kind, e.subject_id, o.run_id, e.entry_key,
                e.effect_name, o.artifact_hash, e.bound, e.breaker_subject, e.tries, o.payload, e.last_outcome_id,
                (e.last_outcome_id is null or exists (
                   select 1 from run_history h where h.event_key = 'outcome:' || e.last_outcome_id)) as consumed
           from effect_execution e join outbox_v o on o.id = e.id
          where (e.state in ('pending','confirming') or e.state = 'inFlight') and e.next_attempt_at <= now() and o.not_before <= now()
          order by o.created_at, o.id
          limit $1
          for update of e skip locked`,
        [this.opts.batch],
      )
      const go: Claimed[] = []
      for (const r of rows) {
        // An inFlight row past its lease: the claimer died (or hung) mid-call without a restart of this process.
        // Same as at startup (K-222): an effect may have applied → confirming (read back first); others → pending.
        // The token is cleared, so the old claimer's late finish writes nothing.
        if ((r.state as string) === 'inFlight') {
          await tx.query(
            `update effect_execution set state = case kind when 'effect' then 'confirming' else 'pending' end,
                    next_attempt_at = now(), attempt_token = null where id = $1`,
            [r.id],
          )
          continue
        }
        if (r.kind === 'effect' && r.state === 'pending') {
          const stale = await this.staleReason(tx, r)
          if (stale) {
            await this.finish(tx, r, {
              state: 'dropped',
              dropReason: stale,
              outcome: { kind: 'dropped', evidence: { why: stale } },
            })
            woken.push(this.wakeKey(r))
            continue
          }
          if (r.subject_kind === 'plan' && !(await this.planReady(tx, r))) {
            await this.park(tx, r.id)
            continue
          }
        }
        // ENG has not counted the previous try yet: one outcome consumed per try (EI-18).
        if (!r.consumed) {
          await this.park(tx, r.id)
          continue
        }
        // P11 / D-07: parked while the subject is in outage, no try, no outcome, not charged.
        if (r.state === 'pending' && this.breakerOpen(r.breaker_subject)) {
          await this.park(tx, r.id)
          continue
        }
        const token = randomUUID()
        if (r.state === 'pending') {
          await tx.query(
            `update effect_execution set state = 'inFlight', attempt_token = $2, tries = tries + 1,
                    started_at = coalesce(started_at, now()), next_attempt_at = now() + make_interval(secs => $3)
              where id = $1`,
            [r.id, token, this.opts.claimLeaseS * 2], // the call's deadline is claimLeaseS; the lease outlives it
          )
          go.push({ ...r, attempt_token: token, tries: r.tries + 1 })
        } else {
          // confirming: the token plus a lease keep a second claimer away while we read back.
          await tx.query(
            `update effect_execution set attempt_token = $2, next_attempt_at = now() + make_interval(secs => $3) where id = $1`,
            [r.id, token, this.opts.claimLeaseS],
          )
          go.push({ ...r, attempt_token: token })
        }
      }
      return { go, seen: rows.length }
    })
    for (const k of woken) await notify(this.d.pool, 'sweep_wake', k)
    return out
  }

  private park(tx: PoolClient, id: string): Promise<unknown> {
    return tx.query(
      `update effect_execution set next_attempt_at = now() + make_interval(secs => $2) where id = $1`,
      [id, this.opts.tickS],
    )
  }

  // stale(r) (EXT §4.4): a visit-bound run row whose Visit was left or whose Run was cancelled; a plan
  // row any of whose members left or was cancelled. pendingItem rows (bound none) are never stale.
  private async staleReason(tx: PoolClient, r: Claimed): Promise<string | null> {
    if (r.bound === 'none' || r.subject_kind === 'pendingItem') return null
    if (r.subject_kind === 'run') {
      const { rows } = await tx.query<{ entry_key: string; cancelled: boolean }>(
        `select entry_key, cancelled from run_current_entry where run_id = $1`,
        [r.subject_id],
      )
      if (!rows[0]) return 'run-missing'
      if (rows[0].cancelled) return 'run-cancelled'
      return rows[0].entry_key !== r.entry_key ? 'visit-left' : null
    }
    for (const m of this.members(r)) {
      const { rows } = await tx.query<{ entry_key: string; cancelled: boolean }>(
        `select entry_key, cancelled from run_current_entry where run_id = $1`,
        [m.runId],
      )
      if (!rows[0] || rows[0].cancelled) return `member-cancelled:${m.runId}`
      if (rows[0].entry_key !== m.entryKey) return `member-left:${m.runId}`
    }
    return null
  }

  // ready(r): every listed member holds the key in pending_effects (all or nothing, ENG §6.1).
  private async planReady(tx: PoolClient, r: Claimed): Promise<boolean> {
    const ms = this.members(r)
    if (!ms.length) return true
    const { rows } = await tx.query<{ n: number }>(
      `select count(*)::int as n from run_current_entry where run_id = any($1::uuid[]) and $2 = any(pending_effects)`,
      [ms.map((m) => m.runId), r.idem_key],
    )
    return rows[0].n === ms.length
  }

  private members(r: Claimed): Array<{ runId: string; entryKey: string }> {
    const m = r.payload.members
    return Array.isArray(m) ? (m as Array<{ runId: string; entryKey: string }>) : []
  }

  private wakeKey(r: Pick<Claimed, 'subject_kind' | 'subject_id' | 'run_id'>): string {
    return r.subject_kind === 'plan' ? `plan:${r.subject_id}` : r.run_id
  }

  private async request(
    r: Claimed,
    signal: AbortSignal,
    ports: readonly string[],
  ): Promise<EffectRequest> {
    const p = r.payload
    const now = new Date()
    const ctx = this.d.context ? await this.d.context(r) : { params: {}, artifact: null }
    // Server-side Run context over the declared params (K-130); ENG's projection row carries its own.
    const params: Record<string, unknown> = {
      ...((p.params as Record<string, unknown> | undefined) ?? {}),
      ...ctx.params,
      ...(p.projection ? { projection: p.projection } : {}),
    }
    // K-380: the wiki write is authorised by this execution id, accepted once while it is inFlight.
    if (ports.includes('wiki.write')) params.authorizationId = r.id
    return {
      meta: {
        runId: r.run_id,
        entryKey: r.entry_key,
        attemptId: null,
        correlationId: `ext:${r.id}:${r.tries}`,
        now: now.toISOString() as EffectRequest['meta']['now'],
      },
      idempotencyKey: idempotencyKey(r),
      subject: {
        runId: r.subject_kind === 'plan' ? null : r.run_id,
        planId: r.subject_kind === 'plan' ? r.subject_id : null,
      },
      entryKey: r.entry_key,
      conclusion: (p.conclusion as EffectRequest['conclusion']) ?? null,
      artifact: (ctx.artifact ?? p.artifact ?? null) as EffectRequest['artifact'],
      params: params as EffectRequest['params'],
      expectVersion: (p.expectVersion as string | undefined) ?? null,
      deadline: new Date(
        now.getTime() + this.opts.claimLeaseS * 1000,
      ).toISOString() as EffectRequest['deadline'],
      signal,
    }
  }

  private async process(r: Claimed, signal: AbortSignal): Promise<void> {
    try {
      const res = r.kind === 'notify' ? await this.deliver(r) : await this.effect(r, signal)
      const ok = await withTransaction(this.d.pool, (tx) => this.finish(tx, r, res, true))
      if (ok && (res.outcome || r.kind === 'effect'))
        await notify(this.d.pool, 'sweep_wake', this.wakeKey(r))
    } catch (err) {
      // Our own failure (DB, bug): a claimed effect may have reached the system → confirm first.
      this.logger.warn(`execution ${r.id}: ${errorMessage(err)}`)
      await this.d.pool
        .query(
          `update effect_execution set state = $3, next_attempt_at = now() + make_interval(secs => $4), last_error = $5
            where id = $1 and attempt_token = $2`,
          [
            r.id,
            r.attempt_token,
            r.kind === 'effect' ? 'confirming' : 'pending',
            this.opts.tickS,
            mask(errorMessage(err)).slice(0, 2000),
          ],
        )
        .catch(() => undefined)
    }
  }

  private async effect(r: Claimed, signal: AbortSignal): Promise<Applied> {
    // ENG's ticket projection rows (effect_name 'ticket-projection', payload {projection: {ticketRef,
    // state, round}}) run through EXT's own Effector; onFail is ignore, ENG re-projects (projection_due).
    const plugin = (
      r.payload.projection
        ? TICKET_PROJECTION.manifest.id
        : ((r.payload.effector as { plugin?: string } | undefined)?.plugin ?? '')
    ) as PluginId
    const entry = this.d.ph.entry(plugin)
    const m = entry?.plugin.manifest as EffectorManifest | undefined
    const hasConfirm =
      !!(entry?.plugin as { confirm?: unknown } | undefined)?.confirm && m?.confirm !== false
    // A notification has no read-back (at least once, deduplicated by the channel; EXT §4.5 table).
    const notifyOnly = !!m && m.ports.length > 0 && m.ports.every((p) => p === 'notify.send')
    if (!entry || m?.slot !== 'Effector' || (!hasConfirm && !notifyOnly)) {
      // Inv 9 (FF-04 at run time): an external write without a confirm read is a config failure.
      const reason = !entry
        ? 'core/plugin-host:plugin-missing'
        : 'core/plugin-host:contract-violation'
      return {
        state: 'failed',
        outcome: {
          kind: 'escalate',
          reason,
          evidence: { plugin, why: !entry ? 'not in catalogue' : 'no confirm()' },
        },
      }
    }
    const req = await this.request(r, signal, m.ports)
    if (r.state === 'confirming' && hasConfirm)
      return this.confirmed(await this.d.ph.confirmEffect(plugin, req), r)
    const out = this.classify(await this.d.ph.invokeEffector(plugin, req), r)
    // No confirm read: an unknown delivery is retried in place (the channel deduplicates).
    return out.state === 'confirming' && !hasConfirm
      ? { ...out, state: 'pending', nextAttemptS: this.backoff(r.tries) }
      : out
  }

  // The fixed table of EXT §4.4: credential / scope / hook first (holdAtOnce), then outage (no
  // outcome), compensation, permanent own reasons (escalate), then transient.
  classify(out: Hosted<EffectResult>, r: Pick<Claimed, 'tries' | 'breaker_subject'>): Applied {
    switch (out.kind) {
      case 'done':
        return {
          state: 'done',
          externalRef: out.externalRef,
          outcome: {
            kind: 'applied',
            evidence: {
              externalRef: out.externalRef,
              confirmedByReadBack: false,
              ...(out.version ? { version: out.version } : {}),
              ...mergeShaFromRef(out.externalRef),
            },
          },
        }
      case 'unknown':
        return { state: 'confirming', nextAttemptS: 0, lastError: out.detail.message }
      case 'expectMismatch':
        return {
          state: 'pending',
          nextAttemptS: this.opts.transientFirstS,
          outcome: { kind: 'mismatch', evidence: { current: out.observed } },
        }
      case 'refused':
        return {
          state: 'refused',
          outcome: {
            kind: 'refused',
            needsRebase: out.needsRebase,
            ...(out.reason ? { reason: out.reason } : {}),
            evidence: { verbatim: mask(out.message) },
          },
        }
    }
    const f = out as HostFailed
    const ext = extReasonOf(f)
    const evidence = {
      reason: f.reasonRef,
      message: mask(f.detail.message),
      ...(f.detail.data ? { data: f.detail.data } : {}),
    }
    if (
      HOLD_NAMES.has(f.reasonRef.name) ||
      (ext && HOLD_AT_ONCE_REASONS.has(ext as ExtFailureReason))
    ) {
      return {
        state: 'held',
        lastError: f.detail.message,
        outcome: { kind: 'holdAtOnce', reason: ext ?? refString(f), evidence },
      }
    }
    if (
      ext === 'core/external:outage' ||
      (this.breakerOpen(r.breaker_subject) &&
        this.d.ph.reason(f.reasonRef)?.persistence === 'transient')
    ) {
      return { state: 'pending', nextAttemptS: this.opts.tickS, lastError: f.detail.message } // OutageWindow: not charged
    }
    if (
      ext === 'core/external:compensation-unavailable' ||
      f.reasonRef.name === 'compensation-unavailable'
    ) {
      return {
        state: 'failed',
        lastError: f.detail.message,
        outcome: { kind: 'escalate', reason: 'core/external:compensation-unavailable', evidence },
      }
    }
    if ((this.d.ph.reason(f.reasonRef)?.persistence ?? 'permanent') === 'permanent') {
      return {
        state: 'failed',
        lastError: f.detail.message,
        outcome: { kind: 'escalate', reason: refString(f), evidence },
      }
    }
    return {
      state: 'pending',
      nextAttemptS: this.backoff(r.tries),
      lastError: f.detail.message,
      outcome: {
        kind: 'transient',
        reason: ext ?? refString(f),
        evidence: { ...evidence, try: r.tries },
      },
    }
  }

  // confirming: read back first, never rewrite blind (K-222).
  confirmed(c: ConfirmResult, r: Pick<Claimed, 'tries'>): Applied {
    if (c.kind === 'applied') {
      return {
        state: 'done',
        externalRef: c.externalRef,
        outcome: {
          kind: 'applied',
          evidence: {
            externalRef: c.externalRef,
            confirmedByReadBack: true,
            ...mergeShaFromRef(c.externalRef),
          },
        },
      }
    }
    if (c.kind === 'notApplied') {
      return {
        state: 'pending',
        nextAttemptS: this.backoff(r.tries),
        outcome: {
          kind: 'transient',
          reason: 'core/external:transient',
          evidence: { confirm: 'notApplied', try: r.tries },
        },
      }
    }
    return { state: 'confirming', nextAttemptS: this.opts.tickS, lastError: c.detail.message }
  }

  private backoff(tries: number): number {
    return Math.min(
      this.opts.transientFirstS * 2 ** Math.max(0, tries - 1),
      this.opts.transientMaxS,
    )
  }

  // Notifications: own retries (first try + 6, 5 min doubling), never ENG; no staleness (EXT §3.1).
  private async deliver(r: Claimed): Promise<Applied> {
    const p = r.payload
    const params = (p.params as Record<string, unknown> | undefined) ?? {}
    const given = Array.isArray(p.audience) ? (p.audience as string[]) : []
    const fallback = given.length === 0 // E8: no audience → AccountRole Admin, recorded
    const audience = fallback ? ['role:Admin'] : given
    const record = { audience, fallback }
    if (!this.d.notifyPort)
      return { state: 'deliveryFailed', lastError: 'NotifyPort not configured', record }
    const res = await this.d.notifyPort.deliver(
      {
        audience,
        subject: String(params.subject ?? p.subject ?? r.effect_name),
        body: String(params.body ?? p.body ?? ''),
        dedupeKey: r.idem_key,
        ...(typeof params.link === 'string' ? { link: params.link } : {}),
      },
      { correlation: { runId: r.run_id, outboxId: r.id, effectExecutionId: r.id } },
    )
    if (res.kind === 'delivered')
      return { state: 'delivered', externalRef: res.channelMessageId, record }
    const error = res.evidence.error
    if (res.kind === 'permanent' || r.tries >= this.opts.notifyTries)
      return { state: 'deliveryFailed', lastError: error, record }
    return {
      state: 'pending',
      nextAttemptS: this.opts.notifyFirstDelayMin * 60 * 2 ** (r.tries - 1),
      lastError: error,
    }
  }

  // One transaction: execution state (guarded by the attempt token when `guard`) + its outcome row.
  private async finish(tx: PoolClient, r: Claimed, a: Applied, guard = false): Promise<boolean> {
    const terminal = [
      'done',
      'dropped',
      'refused',
      'held',
      'failed',
      'cancelled',
      'delivered',
      'deliveryFailed',
    ].includes(a.state)
    const upd = await tx.query(
      `update effect_execution set state = $2, next_attempt_at = now() + make_interval(secs => $3),
              external_ref = coalesce($4, external_ref), last_error = coalesce($5, last_error),
              drop_reason = coalesce($6, drop_reason), finished_at = case when $7 then now() else null end
        where id = $1 ${guard ? 'and attempt_token = $8' : ''}`,
      [
        r.id,
        a.state,
        a.nextAttemptS ?? 0,
        a.externalRef ?? null,
        a.lastError ? mask(a.lastError).slice(0, 2000) : null,
        a.dropReason ?? null,
        terminal,
        ...(guard ? [r.attempt_token] : []),
      ],
    )
    if (!upd.rowCount) return false // an operator action took the row meanwhile
    if (a.outcome) {
      const { rows } = await tx.query<{ id: string }>(
        `insert into effect_outcome (execution_id, kind, failure_reason, needs_rebase, try, evidence)
         values ($1, $2, $3, $4, $5, $6) returning id`,
        [
          r.id,
          a.outcome.kind,
          a.outcome.reason ?? null,
          a.outcome.needsRebase ?? false,
          r.tries,
          JSON.stringify(a.outcome.evidence ?? {}),
        ],
      )
      await tx.query(`update effect_execution set last_outcome_id = $2 where id = $1`, [
        r.id,
        rows[0].id,
      ])
    }
    const rec = a.record
    if (rec && (a.state === 'delivered' || a.state === 'deliveryFailed')) {
      await tx.query(
        `insert into effect_notification_delivery (execution_id, audience, audience_fallback, tries, state, last_error)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          r.id,
          JSON.stringify(rec.audience),
          rec.fallback,
          r.tries,
          a.state,
          a.lastError ? mask(a.lastError) : null,
        ],
      )
    }
    return true
  }

  // HLT's normal-path notifications (X24): deliver through the same NotifyPort, then markNotified.
  private async drainHealthNotifications(): Promise<number> {
    if (!this.d.notifyPort || !this.d.hlt) return 0
    const { rows: has } = await this.d.pool.query<{ ok: boolean }>(
      `select to_regclass('hlt_notification_pending') is not null as ok`,
    )
    if (!has[0].ok) return 0
    const { rows } = await this.d.pool.query<{
      id: string
      kind: string
      audience_role: string
      subject: string
      cause: string
      runbook_url: string
      evidence: unknown
    }>(
      `select id, kind, audience_role, subject, cause, runbook_url, evidence from hlt_notification_pending order by id limit 20`,
    )
    let delivered = 0
    for (const n of rows) {
      const res = await this.d.notifyPort.deliver(
        {
          audience: [n.audience_role.includes('admin') ? 'role:Admin' : 'role:Operator'],
          subject: `${n.kind === 'close' ? 'Recovered' : 'Alert'}: ${n.cause} (${n.subject})`,
          body: `${n.runbook_url}\n${mask(JSON.stringify(n.evidence ?? {}))}`,
          dedupeKey: `hlt:${n.id}`,
        },
        { correlation: {} },
      )
      // ponytail: a transient failure stays pending and is retried every tick; the inbox channel is local.
      if (res.kind === 'delivered') {
        await this.d.hlt.markNotified(n.id, 'delivered')
        delivered++
      } else if (res.kind === 'permanent') await this.d.hlt.markNotified(n.id, 'failed')
    }
    return delivered
  }

  // ------------------------------------------------------------------ OperatorEffectActions (HAC, D-13.11)

  async retryNow(
    executionId: string,
    _by: string,
    expectState: 'pending' | 'confirming',
  ): Promise<'ok' | 'stale'> {
    const { rowCount } = await this.d.pool.query(
      `update effect_execution set next_attempt_at = now() where id = $1 and state = $2`,
      [executionId, expectState],
    )
    if (rowCount) this.loop?.kick()
    return rowCount ? 'ok' : 'stale'
  }

  async markResolvedExternally(
    executionId: string,
    by: string,
    note: string,
  ): Promise<'ok' | 'stale'> {
    const r = await withTransaction(this.d.pool, async (tx) => {
      const { rows } = await tx.query<Claimed>(
        `select e.id, e.tries, e.subject_kind, e.subject_id, o.run_id
           from effect_execution e join outbox o on o.id = e.id
          where e.id = $1 and e.kind = 'effect' and e.state in ('pending','confirming','held','failed','refused','cancelled')
          for update of e`,
        [executionId],
      )
      if (!rows[0]) return null
      await this.finish(tx, rows[0], {
        state: 'done',
        outcome: { kind: 'applied-by-operator', evidence: { by, note: mask(note).slice(0, 2000) } },
      })
      return rows[0]
    })
    if (!r) return 'stale'
    await notify(this.d.pool, 'sweep_wake', this.wakeKey(r))
    return 'ok'
  }
}
