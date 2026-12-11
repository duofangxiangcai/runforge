import type { Pool } from 'pg'
import {
  COUNTER_EVENTS,
  type BudgetDecision,
  type BudgetKind,
  type BudgetQuery,
  type BudgetScope,
  type ChargeContext,
  type CounterCharge,
  type CounterEvent,
  type CounterPer,
  type DeadlineSpec,
  type DeadlineSubject,
  type DueDeadline,
  type EscalationTarget,
  type FireResult,
  type LaPreview,
  type LaPreviewRow,
  type ResetRequest,
  type ResolvedCounterDecl,
} from './la.types'
import type { Queryable } from '../shell'

// LA — loop accounting (LA.md). An in-process library: no thread, no loop, no cache. Every write runs
// in the transaction the caller hands over; time is always DB time (SQL now()).

const SCHEMA_VERSION = 1

// LI-5a: these count re-dos actually taken; every other event counts failures.
export const REPEAT_EVENTS: ReadonlySet<CounterEvent> = new Set([
  'lane-no-verdict',
  'downstream-sendback',
  'readiness-sendback',
  'inner-revision',
])

const AUTHOR_LOOP: ReadonlySet<CounterEvent> = new Set([
  'agent-failure',
  'panel-round',
  'lane-no-verdict',
  'downstream-sendback',
  'readiness-sendback',
  'escalation',
  'clarification',
  'budget-kill',
])
const INFRA_LOOP: ReadonlySet<CounterEvent> = new Set([
  'infra-retry',
  'pressure-requeue',
  'takeover',
  'input-read',
])

type Loop = 'author' | 'infra' | 'effect' | 'inner'

export function loopOf(event: CounterEvent): Loop {
  if (AUTHOR_LOOP.has(event)) return 'author'
  if (INFRA_LOOP.has(event)) return 'infra'
  if (event === 'effect-retry') return 'effect'
  return 'inner'
}

// 00-glossary §11 defaults; WFR merges station/workflow `counters` over these at publish. The chain
// of downstream-sendback is station ids and therefore always comes from the declaration (FF-02).
export const DEFAULT_COUNTERS: Record<CounterEvent, ResolvedCounterDecl> = {
  'agent-failure': d('agent-failure', 'unit', 3, {
    window: 'consecutive',
    resetOn: ['accepted', 'humanDecision'],
    skip: ['infra'],
  }),
  'downstream-sendback': d('downstream-sendback', 'chain', 2, { chain: [] }),
  'readiness-sendback': d('readiness-sendback', 'artifact', 1),
  escalation: d('escalation', 'unit', 2, { free: 1 }),
  'panel-round': d('panel-round', 'visit', 3),
  clarification: d('clarification', 'unit', 2, {
    resetOn: ['humanAnswer'],
    dedupe: 'questionFingerprint',
    also: [{ per: 'run', limit: 6 }],
  }),
  'lane-no-verdict': d('lane-no-verdict', 'visit', 1),
  'budget-kill': d('budget-kill', 'unit', 1),
  'inner-revision': d('inner-revision', 'attempt', 5),
  'infra-retry': d('infra-retry', 'unit', 2, { window: 'consecutive' }),
  'pressure-requeue': d('pressure-requeue', 'unit', 3),
  takeover: d('takeover', 'visit', 5),
  'input-read': d('input-read', 'visit', 3, { window: 'consecutive' }),
  'effect-retry': d('effect-retry', 'visit', 3, {
    window: 'consecutive',
    resetOn: ['humanDecision'],
  }),
}

function d(
  event: CounterEvent,
  per: CounterPer,
  limit: number,
  rest: Partial<ResolvedCounterDecl> = {},
): ResolvedCounterDecl {
  return { event, per, limit, window: 'all', resetOn: [], skip: [], free: 0, ...rest }
}

/** Merges declaration overrides over the 00 §11 defaults, field by field (WFR §5.10). */
export function resolveCounterTable(
  overrides: ReadonlyArray<Partial<ResolvedCounterDecl> & { event: CounterEvent }> = [],
): Record<CounterEvent, ResolvedCounterDecl> {
  const table = { ...DEFAULT_COUNTERS }
  for (const o of overrides) table[o.event] = { ...table[o.event], ...o }
  for (const e of COUNTER_EVENTS) {
    const decl = table[e]
    if (!(decl.limit >= 1)) throw new Error(`counter ${e}: Limit must be >= 1 (LI-3)`)
    if (decl.per === 'chain' && decl.chain === undefined)
      throw new Error(`counter ${e}: per chain needs a chain`)
  }
  return table
}

interface CounterRow {
  event: CounterEvent
  per: CounterPer
  per_key: string
  raw: number
  free: number
  limit_value: number
  reached_at: string | null
}

const chainKey = (chain: readonly string[]): string => [...chain].sort().join(',')

export interface LoopAccountingOptions {
  costDefaultPerRun?: number // la.cost.defaultPerRun (USD); undefined = no default cost budget
  remindTimezone?: string // la.remind.timezone
}

export class LoopAccounting {
  private readonly tz: string

  constructor(
    private readonly pool: Pool,
    private readonly opts: LoopAccountingOptions = {},
  ) {
    this.tz = opts.remindTimezone ?? 'Asia/Shanghai'
  }

  // ---------------------------------------------------------------- Counters

  /** Read-only (rows FOR UPDATE inside the caller's tx). Evaluates resets then charges; writes nothing. */
  async preview(
    tx: Queryable,
    charges: CounterCharge[],
    resets: ResetRequest[],
    ctx: ChargeContext,
  ): Promise<LaPreview> {
    const { rows: existing } = await tx.query<CounterRow>(
      `select event, per, per_key, raw, free, limit_value, reached_at from counter
        where run_id = $1 for update`,
      [ctx.runId],
    )
    // Working state: key -> current raw (after earlier ops in this preview).
    const state = new Map<string, CounterRow>()
    const k = (event: string, per: string, perKey: string) => `${event}|${per}|${perKey}`
    for (const r of existing) state.set(k(r.event, r.per, r.per_key), { ...r })
    const out: LaPreviewRow[] = []

    const reset = (r: CounterRow) => {
      if (r.raw === 0 && r.reached_at === null) return
      out.push({
        key: { runId: ctx.runId, event: r.event, per: r.per, perKey: r.per_key },
        before: r.raw,
        after: 0,
        effective: 0,
        limit: r.limit_value,
        free: r.free,
        op: 'reset',
      })
      r.raw = 0
      r.reached_at = null
    }

    for (const req of resets) {
      if ('event' in req) {
        const decl = ctx.counterTable[req.event]
        const row = decl && state.get(k(req.event, decl.per, req.perKey))
        if (decl?.window === 'consecutive' && row) reset(row)
        continue
      }
      for (const row of state.values()) {
        const decl = ctx.counterTable[row.event]
        if (!decl) continue
        if (req.cause === 'forwardExit') {
          // LI-5: a chain key resets only when the Run leaves the chain forwards.
          if (row.per !== 'chain' || !req.from) continue
          const chain = row.per_key.split(',')
          if (chain.includes(req.from) && !(req.to && chain.includes(req.to))) reset(row)
          continue
        }
        if (row.per !== decl.per) continue // the `also` per-run scope never resets (LI-7)
        if (row.per === 'chain' && req.cause === 'entryFromOtherStation') continue
        if (!decl.resetOn.includes(req.cause)) continue
        if (req.scope !== undefined && !row.per_key.startsWith(req.scope)) continue
        reset(row)
      }
    }

    let reached: LaPreview['reached']
    const seenDedupe = new Set<string>()
    for (const c of charges) {
      const decl = ctx.counterTable[c.event]
      if (!decl)
        throw new Error(`counter ${c.event} is not in the resolved table of ${ctx.station}`)
      if (c.per !== decl.per && decl.per !== 'chain' && decl.per !== 'run') {
        throw new Error(`counter ${c.event}: charged per ${c.per}, declared per ${decl.per}`)
      }
      const perKey =
        decl.per === 'chain' ? chainKey(decl.chain ?? []) : decl.per === 'run' ? '' : c.perKey
      const key = { runId: ctx.runId, event: c.event, per: decl.per, perKey }
      if (c.failureClass !== undefined && decl.skip.includes(c.failureClass)) {
        out.push({
          key,
          before: 0,
          after: 0,
          effective: 0,
          limit: decl.limit,
          free: decl.free,
          op: 'skip',
        })
        continue
      }
      if (decl.dedupe === 'questionFingerprint' && c.dedupeKey) {
        const { rowCount } = await tx.query(
          `select 1 from counter_dedupe where run_id = $1 and event = $2 and dedupe_key = $3`,
          [ctx.runId, c.event, c.dedupeKey],
        )
        if (rowCount || seenDedupe.has(c.dedupeKey)) {
          out.push({
            key,
            before: 0,
            after: 0,
            effective: 0,
            limit: decl.limit,
            free: decl.free,
            op: 'dedupeHit',
          })
          continue
        }
        seenDedupe.add(c.dedupeKey)
      }
      const scopes: Array<{ per: CounterPer; perKey: string; limit: number; free: number }> = [
        { per: decl.per, perKey, limit: decl.limit, free: decl.free },
        ...(decl.also ?? []).map((a) => ({ per: a.per, perKey: '', limit: a.limit, free: 0 })),
      ]
      for (const s of scopes) {
        const sk = k(c.event, s.per, s.perKey)
        const row: CounterRow = state.get(sk) ?? {
          event: c.event,
          per: s.per,
          per_key: s.perKey,
          raw: 0,
          free: s.free,
          limit_value: s.limit,
          reached_at: null,
        }
        state.set(sk, row)
        const after = row.raw + 1
        const effective = Math.max(0, after - s.free)
        const hit = REPEAT_EVENTS.has(c.event) ? effective > s.limit : effective >= s.limit
        const raw = hit && REPEAT_EVENTS.has(c.event) ? row.raw : after // an escalating repeat is not taken
        out.push({
          key: { runId: ctx.runId, event: c.event, per: s.per, perKey: s.perKey },
          before: row.raw,
          after: raw,
          effective,
          limit: s.limit,
          free: s.free,
          op: 'inc',
          reached: hit,
          failureClass: c.failureClass,
          dedupeKey: s.per === decl.per ? c.dedupeKey : undefined,
        })
        row.raw = raw
        if (hit && !reached) {
          reached = {
            counter: { event: c.event, perKey: s.perKey, value: effective, limit: s.limit },
            target: this.targetFor(c.event, ctx),
          }
        }
      }
    }
    return { rows: out, reached }
  }

  /** Writes the counter rows exactly as previewed. ENG calls it AFTER the Hold row (K-289, LI-2). */
  async commit(tx: Queryable, p: LaPreview): Promise<void> {
    for (const r of p.rows) {
      const { runId, event, per, perKey } = r.key
      if (r.op === 'reset') {
        await tx.query(
          `update counter set raw = 0, reached_at = null, updated_at = now()
            where run_id = $1 and event = $2 and per = $3 and per_key = $4`,
          [runId, event, per, perKey],
        )
      } else if (r.op === 'inc') {
        await tx.query(
          `insert into counter (run_id, event, per, per_key, raw, free, limit_value, reached_at, last_class,
                                updated_at, schema_version)
           values ($1, $2, $3, $4, $5, $6, $7, case when $8 then now() end, $9, now(), $10)
           on conflict (run_id, event, per, per_key) do update
              set raw = excluded.raw,
                  reached_at = coalesce(counter.reached_at, excluded.reached_at),
                  last_class = coalesce(excluded.last_class, counter.last_class),
                  updated_at = now()`,
          [
            runId,
            event,
            per,
            perKey,
            r.after,
            r.free,
            r.limit,
            r.reached === true,
            r.failureClass ?? null,
            SCHEMA_VERSION,
          ],
        )
        if (r.after > r.before) {
          await tx.query(
            `insert into counter_event_log (run_id, event, per, per_key, value) values ($1, $2, $3, $4, $5)`,
            [runId, event, per, perKey, r.after],
          )
        }
        if (r.dedupeKey) {
          await tx.query(
            `insert into counter_dedupe (run_id, event, dedupe_key) values ($1, $2, $3)
             on conflict do nothing`,
            [runId, event, r.dedupeKey],
          )
        }
      }
    }
  }

  /** Separate-tx charge (ENG follow-up 5.4): preview + commit in one call. */
  async charge(
    tx: Queryable,
    charges: CounterCharge[],
    ctx: ChargeContext,
    resets: ResetRequest[] = [],
  ): Promise<LaPreview> {
    const p = await this.preview(tx, charges, resets, ctx)
    await this.commit(tx, p)
    return p
  }

  /** Where an escalation goes (LI-4). Also used without a Counter at its Limit (C12, L2, X-020). */
  destination(loop: Loop, ctx: ChargeContext): EscalationTarget {
    switch (loop) {
      case 'author':
        return ctx.hasGatingHumanGate
          ? { kind: 'hold', reason: 'decision' }
          : ctx.hasDetachedHumanGate
            ? { kind: 'pendingItem' }
            : { kind: 'hold', reason: 'limit' }
      case 'infra':
        return { kind: 'hold', reason: 'failure' }
      case 'effect':
        if (ctx.effectOnFail === undefined)
          throw new Error('effect-retry reached its Limit without the Effect onFail in the context')
        return { kind: 'effectOnFail', onFail: ctx.effectOnFail }
      case 'inner':
        return { kind: 'outerGate' }
    }
  }

  private targetFor(event: CounterEvent, ctx: ChargeContext): EscalationTarget {
    return this.destination(loopOf(event), ctx)
  }

  // ---------------------------------------------------------------- Budgets

  /** Sets (or replaces) a budget's limit; duration budgets also get their absolute deadline. */
  async setBudget(
    tx: Queryable,
    b: { scope: BudgetScope; kind: BudgetKind; limit: number; startedAt?: string },
  ): Promise<void> {
    await tx.query(
      `insert into budget_meter (scope_kind, scope_key, kind, run_id, limit_value, deadline_at)
       values ($1, $2, $3::text, $4, $5::numeric, case when $3::text = 'duration'
                then coalesce($6::timestamptz, now()) + make_interval(secs => $5::numeric::float8) end)
       on conflict (scope_kind, scope_key, kind) do update
          set limit_value = excluded.limit_value, deadline_at = excluded.deadline_at`,
      [b.scope.kind, scopeKey(b.scope), b.kind, b.scope.runId, b.limit, b.startedAt ?? null],
    )
  }

  /** ENG pre-dispatch (K-016): breached and not raised since. */
  async costExhausted(tx: Queryable, runId: string): Promise<boolean> {
    const { rows } = await tx.query<{ b: boolean }>(
      `select breached_at is not null as b from budget_meter
        where scope_kind = 'run' and scope_key = $1 and kind = 'cost'`,
      [runId],
    )
    return rows[0]?.b ?? false
  }

  /** MGW, before every Run-attributed call (Q-023, Q-024). Writes only breached_at, once. */
  async checkBudget(tx: Queryable | null, q: BudgetQuery): Promise<BudgetDecision> {
    const db = tx ?? this.pool
    const key = scopeKey(q.scope)
    let { rows } = await db.query<{ limit_value: string; breached: boolean }>(
      `select limit_value, breached_at is not null as breached from budget_meter
        where scope_kind = $1 and scope_key = $2 and kind = $3`,
      [q.scope.kind, key, q.kind],
    )
    if (
      rows.length === 0 &&
      q.kind === 'cost' &&
      q.scope.kind === 'run' &&
      this.opts.costDefaultPerRun !== undefined
    ) {
      await this.setBudget(db, { scope: q.scope, kind: 'cost', limit: this.opts.costDefaultPerRun })
      rows = [{ limit_value: String(this.opts.costDefaultPerRun), breached: false }]
    }
    if (rows.length === 0) return { kind: 'allow', remaining: Number.POSITIVE_INFINITY }
    const limit = Number(rows[0].limit_value)
    if (!rows[0].breached && q.used + q.estimate <= limit) {
      return { kind: 'allow', remaining: limit - q.used }
    }
    await db.query(
      `update budget_meter set breached_at = coalesce(breached_at, now())
        where scope_kind = $1 and scope_key = $2 and kind = $3`,
      [q.scope.kind, key, q.kind],
    )
    return q.kind === 'tokens'
      ? { kind: 'breach', budget: 'tokens', rule: 'abandonAndEscalate', counter: 'budget-kill' }
      : { kind: 'breach', budget: 'cost', rule: 'noNewDispatchHoldLimit' }
  }

  /** HAC (Admin): raise a Run's cost budget; clears the breach (§3.3 breached -> within). */
  async raiseCostBudget(tx: Queryable, runId: string, limit: number, by: string): Promise<void> {
    const { rowCount } = await tx.query(
      `update budget_meter set limit_value = $2, breached_at = null, raised_by = $3, raised_at = now()
        where scope_kind = 'run' and scope_key = $1 and kind = 'cost'`,
      [runId, limit, by],
    )
    if (!rowCount) await this.setBudget(tx, { scope: { kind: 'run', runId }, kind: 'cost', limit })
  }

  /** VEX: duration overrun (K-014, W11). Pure. */
  durationOverrun(f: {
    firstKillInSegment: boolean
    unitBranchHasCommits: boolean
    outageOverlap: boolean
  }): 'continueOnce' | 'escalate' | 'infra' {
    if (f.outageOverlap) return 'infra'
    return f.firstKillInSegment && f.unitBranchHasCommits ? 'continueOnce' : 'escalate'
  }

  /** D-13.12: the absolute deadline handed down the call chain. */
  async remaining(scope: BudgetScope): Promise<{ deadlineAt: string | null }> {
    const { rows } = await this.pool.query<{ d: Date | null }>(
      `select deadline_at as d from budget_meter
        where scope_kind = $1 and scope_key = $2 and kind = 'duration'`,
      [scope.kind, scopeKey(scope)],
    )
    return { deadlineAt: rows[0]?.d ? rows[0].d.toISOString() : null }
  }

  // ---------------------------------------------------------------- Deadlines

  async scheduleDeadline(tx: Queryable, dl: DeadlineSpec): Promise<string> {
    if (dl.onExpire === 'dispose' && !dl.dispose)
      throw new Error('a dispose Deadline needs its cleanup')
    const { rows } = await tx.query<{ id: string }>(
      `insert into deadline (run_id, subject, after, due_at, on_expire, dispose, audience, schema_version)
       values ($1, $2, $3::interval, now() + $3::interval, $4, $5, $6, $7) returning id`,
      [
        dl.runId,
        JSON.stringify(dl.subject),
        dl.after,
        dl.onExpire,
        dl.dispose ?? null,
        JSON.stringify(dl.audience),
        SCHEMA_VERSION,
      ],
    )
    return rows[0].id
  }

  async cancelDeadlines(tx: Queryable, subject: DeadlineSubject): Promise<number> {
    const { rowCount } = await tx.query(
      `update deadline set state = 'cancelled'
        where subject = $1::jsonb and state in ('scheduled','reminded','suppressed')`,
      [JSON.stringify(subject)],
    )
    return rowCount ?? 0
  }

  /** SWP reads; rows due now (DB time). */
  async due(limit: number): Promise<DueDeadline[]> {
    const { rows } = await this.pool.query<{
      id: string
      run_id: string | null
      subject: DeadlineSubject
      on_expire: 'remind' | 'dispose'
    }>(
      `select id, run_id, subject, on_expire from deadline
        where state in ('scheduled','reminded','suppressed') and due_at <= now()
        order by due_at limit $1`,
      [limit],
    )
    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      subject: r.subject,
      onExpire: r.on_expire,
    }))
  }

  /** ENG, inside the 'deadline' move: at most one remind notification per Run per local day (LI-8). */
  async fire(tx: Queryable, deadlineId: string): Promise<FireResult> {
    const { rows } = await tx.query<{
      run_id: string | null
      on_expire: 'remind' | 'dispose'
      dispose: string | null
      audience: string[]
      state: string
      due: boolean
    }>(
      `select run_id, on_expire, dispose, audience, state, due_at <= now() as due from deadline
        where id = $1 for update`,
      [deadlineId],
    )
    const dl = rows[0]
    if (!dl || !['scheduled', 'reminded', 'suppressed'].includes(dl.state) || !dl.due) {
      return { notify: false, audience: [] } // cancelled, disposed or not due: never moves anything
    }
    if (dl.on_expire === 'dispose') {
      await tx.query(
        `update deadline set state = 'disposed', fired_count = fired_count + 1 where id = $1`,
        [deadlineId],
      )
      return { dispose: dl.dispose ?? '' }
    }
    let first = true
    if (dl.run_id) {
      const ins = await tx.query(
        `insert into remind_log (run_id, day, deadline_id)
         values ($1, (now() at time zone $3)::date, $2) on conflict do nothing`,
        [dl.run_id, deadlineId, this.tz],
      )
      first = (ins.rowCount ?? 0) > 0
    }
    if (first) {
      await tx.query(
        `update deadline set state = 'reminded', due_at = now() + after, fired_count = fired_count + 1
          where id = $1`,
        [deadlineId],
      )
      return { notify: true, audience: dl.audience }
    }
    await tx.query(
      `update deadline set state = 'suppressed',
              due_at = (date_trunc('day', now() at time zone $2) + interval '1 day') at time zone $2
        where id = $1`,
      [deadlineId, this.tz],
    )
    return { notify: false, audience: dl.audience }
  }
}

function scopeKey(s: BudgetScope): string {
  return s.kind === 'attempt' ? s.attemptKey : s.kind === 'lane' ? s.laneKey : s.runId
}
