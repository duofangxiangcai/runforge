import { Inject, Injectable, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../db/database.module'
import { runIdempotentDdl } from '../db/ddl'
import { sanitizeStoredDetail } from './audit-detail'
import { errorMessage } from '../util/error-message'
import { assignLogContext } from '../logging/log-context'

export type AuditOutcome = 'ok' | 'denied' | 'error'

// Which side of the gateway produced the call (DESIGN-0014-A / REQ-0020): a backend relay-write
// (connector axis) or an executor run (agent axis). Both pass the one envelope and share this shape.
export type AuditAxis = 'connector' | 'agent'

// Stamped on agent-axis records (REQ-0015 §5 / REQ-0021): the agent run that caused the write, the
// prompt it ran, and the skills it carried — so a write can be attributed back to its run.
export interface Attribution {
  agent: string
  prompt: string
  skills: string[]
}

export interface AuditEntry {
  id: string
  at: string // ISO timestamp
  actor: string
  action: string
  target?: string
  outcome: AuditOutcome
  axis: AuditAxis // connector relay-write vs agent run
  runId?: string // correlationId: correlates the entries of one agent run / request into a trace
  attribution?: Attribution // agent-axis only
  detail?: Record<string, unknown>
}

export type AuditInput = Omit<AuditEntry, 'id' | 'at' | 'axis'> & { at?: string; axis?: AuditAxis }

export interface AuditFilter {
  actor?: string
  runId?: string
  action?: string
  axis?: AuditAxis
}

export interface AuditExistsFilter {
  action: string
  target: string
  since: string // ISO timestamp; inclusive lower bound on `at`
}

// A paged/filtered read of the durable table (or, with no pool, of the in-process list). `order`:
// `recent` = at desc, id desc (the Activity timeline); `oldest` = at asc, id asc (traces, digests);
// `appended` = newest append first (the AI-Ops timeline). `after` is the keyset cursor of `recent`
// order: the id of the last row of the previous page.
export interface AuditFind {
  id?: string
  actor?: string
  action?: string
  runId?: string
  // Rows whose target starts with this text, literally (no pattern characters): a write that names
  // its run only in its target, `<run id>/...`, read for that run.
  targetPrefix?: string
  axis?: AuditAxis
  outcome?: AuditOutcome
  backend?: string
  agent?: string
  from?: string // inclusive lower bound on `at`
  to?: string // inclusive upper bound on `at`
  after?: string
  order?: 'recent' | 'oldest' | 'appended'
  limit?: number
}

export interface GovernanceRollup {
  attribution: Array<{ agent: string; runs: number; writes: number }>
  policy: Array<{ outcome: 'denied' | 'error'; count: number; actions: string[] }>
}

// Heuristic: a non-read action is a write (reads are `*.read|search|browse|resolve|list`).
const READ_ACTION_RE = /\.(read|search|browse|resolve|list|get|tree)$/
export function isWriteAction(action: string): boolean {
  return !READ_ACTION_RE.test(action)
}

// The backend a record acted on: the action namespace (`erpnext.relay.advance` -> `erpnext`), else the
// target's system prefix, else `core`. BACKEND_SQL is the same rule as a Postgres expression.
export function backendOf(entry: Pick<AuditEntry, 'action' | 'target'>): string {
  const dot = entry.action.indexOf('.')
  if (dot > 0) return entry.action.slice(0, dot)
  if (entry.target) {
    const m = /^([a-z0-9-]+)[:/]/i.exec(entry.target)
    if (m) return m[1].toLowerCase()
  }
  return 'core'
}
const BACKEND_SQL = `(case when position('.' in action) > 1 then split_part(action, '.', 1)
  else coalesce(lower(substring(target from '(?i)^([a-z0-9-]+)[:/]')), 'core') end)`
const WRITE_SQL = `action !~ '\\.(read|search|browse|resolve|list|get|tree)$'`

// Rows per multi-row insert: 10 params each, well under the 65535-parameter protocol limit.
const INSERT_CHUNK = 500
const byId = (a: AuditEntry, b: AuditEntry): number => Number(a.id > b.id) - Number(a.id < b.id)

// Oldest first by time, ties by id; the arguments swapped give newest first.
function byAtThenId(a: AuditEntry, b: AuditEntry): number {
  if (a.at === b.at) return byId(a, b)
  return a.at < b.at ? -1 : 1
}

// 'denied' rows before the rest; every other pair keeps its order.
function deniedFirst(a: { outcome: string }, b: { outcome: string }): number {
  if (a.outcome === 'denied') return -1
  return b.outcome === 'denied' ? 1 : 0
}

function orderSql(order: AuditFind['order']): string {
  if (order === 'oldest') return 'at asc, id collate "C" asc'
  if (order === 'appended') return "(split_part(id, '-', 2))::bigint desc"
  return 'at desc, id collate "C" desc'
}

export interface AuditDurableQuery {
  actions: readonly string[]
  runId?: string
  since?: string
  limit?: number
}

// One row of the `audit` table as it comes back from Postgres (snake_case columns; jsonb columns are
// already parsed to objects by node-pg).
interface AuditRow {
  id: string
  at: string
  actor: string
  action: string
  target: string | null
  outcome: AuditOutcome
  axis: AuditAxis
  run_id: string | null
  attribution: Attribution | null
  detail: Record<string, unknown> | null
}

// The ONE place a durable row becomes an in-process entry — used by both `hydrate()` (which fills the
// mirror `list()` serves) and `queryDurable()` (which reads the table directly). That makes it the
// choke point for the read-side erasure: `sanitizeStoredDetail` runs on every `detail` coming OUT of
// Postgres, because the write-side sanitiser only ever ran on rows THIS build appended and every row
// already in the table predates it. Without this, `activity.ts` keeps serving whatever an upstream
// system's exception happened to say over `GET /api/activity/record/:id` and `/trace/:id`.
//
// A human ruling on 2026-08-05 chose this over a backfill, so note what it does NOT do: the jsonb
// column still holds the original bytes. This closes the application's read surface, not the data at
// rest (see audit-detail.ts for the full limit).
function toEntry(row: AuditRow): AuditEntry {
  return {
    id: row.id,
    at: row.at,
    actor: row.actor,
    action: row.action,
    target: row.target ?? undefined,
    outcome: row.outcome,
    axis: row.axis,
    runId: row.run_id ?? undefined,
    attribution: row.attribution ?? undefined,
    detail: sanitizeStoredDetail(row.detail ?? undefined),
  }
}

// Audit log backed by the team Postgres `audit` table (architecture §8; consumed by DESIGN-0021).
//
// `append` is synchronous and sits on the governance hot path (GovernanceService.authorize appends
// inline on every gateway call), so it must not become async. It assigns the id, queues the row, and
// **write-behinds** the queue to Postgres (the store of record) as multi-row inserts. Every read
// (find/rollup/queryDurable) goes to the table, flushing the queue first so a write is visible to the
// read that follows it; the process keeps no copy of the table. A crash can lose at most the
// un-flushed tail — the price of the sync hot path.
//
// The pool is `@Optional`: with none injected (unit tests, offline), the store is pure in-memory and
// find()/rollup() read that list with the same filters and order.
// How many times a colliding row is renumbered before the store gives up and says so. One retry
// settles an uncontended race; more than a handful means something other than contention.
const PERSIST_RENUMBER_ATTEMPTS = 5

@Injectable()
export class AuditStore implements OnApplicationBootstrap {
  private readonly logger = new Logger(AuditStore.name)
  private seq = 0
  private entries: AuditEntry[] = [] // no-pool store only
  // Appended but not yet inserted (pool store). Every read flushes first, so a write is visible to
  // the next read.
  private pending: AuditEntry[] = []
  private batchQueued = false
  // Serialises write-behind so rows persist in append order; `flush()` awaits the tail.
  private writeChain: Promise<void> = Promise.resolve()

  constructor(@Optional() @Inject(PG_POOL) private readonly pool?: Pool) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.pool) {
      return
    }
    await this.ensureTable()
    // Only the id sequence is needed at boot; every read goes to the table (see find()).
    this.seq = await this.maxDurableSeq()
    this.logger.log(`Audit id sequence resumes after aud-${this.seq}`)
  }

  append(input: AuditInput): AuditEntry {
    // Spec "Request id and correlation": where an audit entry names a run, so do the log lines
    // around it. Outside a nested context this rebinds the current request's runId: last run wins.
    if (input.runId) assignLogContext({ runId: input.runId })
    const record: AuditEntry = {
      ...input,
      id: `aud-${++this.seq}`,
      at: input.at ?? new Date().toISOString(),
      axis: input.axis ?? 'connector', // default to the connector axis (a direct relay-write)
    }
    if (!this.pool) {
      this.entries.push(record)
      return record
    }
    this.pending.push(record)
    if (!this.batchQueued) {
      this.batchQueued = true
      // Queued behind the previous write, so every append made while that one is in flight joins
      // this batch: one multi-row insert instead of a round trip per row.
      this.enqueue(() => this.persistBatch())
    }
    return record
  }

  // The in-process list: ONLY the no-pool store (unit tests, offline) keeps one. With a pool the
  // table is the store; use find().
  list(filter: AuditFilter = {}): AuditEntry[] {
    if (this.pool) throw new Error('AuditStore.list() is in-memory only; use find()')
    return this.entries.filter(
      (e) =>
        (filter.actor === undefined || e.actor === filter.actor) &&
        (filter.runId === undefined || e.runId === filter.runId) &&
        (filter.action === undefined || e.action === filter.action) &&
        (filter.axis === undefined || e.axis === filter.axis),
    )
  }

  // Does a matching row exist at or after `since`? Reads the DURABLE table when a pool is configured
  // and deliberately NOT the in-memory mirror: the mirror is hydrated once at bootstrap, so a
  // mirror-based answer is scoped to this process since this start — every replica, and every
  // restart, would re-emit whatever it was meant to suppress (REQ-0034's de-duplication depends on
  // this holding across both). With no pool (unit tests, offline) the mirror IS the whole store, so
  // reading it there is the same answer, not a weaker one.
  //
  // ISO-Z timestamps compare lexicographically, which is what makes the `at >= $3` bound work on a
  // text column — the same property `queryRecords`' from/to bounds already rely on.
  async existsSince(filter: AuditExistsFilter): Promise<boolean> {
    if (!this.pool) {
      return this.entries.some(
        (e) => e.action === filter.action && e.target === filter.target && e.at >= filter.since,
      )
    }
    const res = await this.pool.query(
      'select 1 from audit where action = $1 and target = $2 and at >= $3 limit 1',
      [filter.action, filter.target, filter.since],
    )
    return (res.rowCount ?? 0) > 0
  }

  // Reads the DURABLE table for the same reason existsSince() does, and NOT list(): list() filters the
  // in-memory mirror, which is hydrated once at bootstrap, so it is scoped to "this process since this
  // start". REQ-0034's watcher runs on whichever replica won the sweep's advisory lock, so a
  // mirror-based read would silently drop another replica's notices — and a monitoring panel that
  // silently drops findings is worse than one that is obviously empty. With no pool the mirror IS the
  // whole store, so reading it there is the same answer, not a weaker one — including the tiebreak: on
  // an exact `at` tie, both paths order the more-recently-appended row first, using the numeric `N` in
  // the `aud-N` id (assigned in append order) rather than a text compare, which is unsound once digit
  // widths differ (`'aud-9' > 'aud-10'` lexicographically).
  async queryDurable(query: AuditDurableQuery): Promise<AuditEntry[]> {
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 500)
    const matches = (e: AuditEntry): boolean =>
      (query.actions.length === 0 || query.actions.includes(e.action)) &&
      (query.runId === undefined || e.runId === query.runId) &&
      (query.since === undefined || e.at >= query.since)
    const seqOf = (id: string): number => Number(/^aud-(\d+)$/.exec(id)?.[1] ?? 0)

    if (!this.pool) {
      return [...this.entries]
        .filter(matches)
        .sort((a, b) => {
          if (a.at === b.at) return seqOf(b.id) - seqOf(a.id)
          return a.at < b.at ? 1 : -1
        })
        .slice(0, limit)
    }

    const values: unknown[] = []
    const where: string[] = []
    if (query.actions.length > 0) {
      values.push(query.actions)
      where.push(`action = any($${values.length})`)
    }
    if (query.runId !== undefined) {
      values.push(query.runId)
      where.push(`run_id = $${values.length}`)
    }
    if (query.since !== undefined) {
      // ISO-Z timestamps compare lexicographically, which is what makes this work on a text column —
      // the same property existsSince()'s bound relies on.
      values.push(query.since)
      where.push(`at >= $${values.length}`)
    }
    const clause = where.length > 0 ? `where ${where.join(' and ')}` : ''
    values.push(limit)
    const res = await this.pool.query<AuditRow>(
      // Tiebreak on the numeric `aud-N` suffix, not `id` as text (see comment above): `seq` is a
      // stored generated column holding that suffix as bigint, so the ordering can use an index.
      `select id, at, actor, action, target, outcome, axis, run_id, attribution, detail
         from audit ${clause}
         order by at desc, seq desc limit $${values.length}`,
      values,
    )
    return res.rows.map(toEntry)
  }

  // queryDurable() for several correlation ids at once, every action: the newest `limitPerRun` rows of
  // each, newest first, with the same tiebreak. For the run page's history, which reads the rows of
  // every attempt of a run (`attempt:<id>`) and would otherwise issue one query per attempt on every
  // read. One statement, a lateral read per id over the `(run_id, at desc, seq desc)` index, so each
  // id keeps its own cap (a caller can tell which one reached it). Every id asked for has an entry.
  async queryDurableForRuns(
    runIds: readonly string[],
    limitPerRun: number,
  ): Promise<Map<string, AuditEntry[]>> {
    const ids = [...new Set(runIds)]
    const out = new Map<string, AuditEntry[]>(ids.map((id) => [id, []]))
    if (ids.length === 0) return out
    const limit = Math.min(Math.max(limitPerRun, 1), 500)
    if (!this.pool) {
      for (const id of ids) out.set(id, await this.queryDurable({ actions: [], runId: id, limit }))
      return out
    }
    const res = await this.pool.query<AuditRow>(
      `select a.id, a.at, a.actor, a.action, a.target, a.outcome, a.axis, a.run_id, a.attribution,
              a.detail
         from unnest($1::text[]) with ordinality as wanted(run_id, ord)
         cross join lateral (
           select id, at, actor, action, target, outcome, axis, run_id, attribution, detail, seq
             from audit
            where audit.run_id = wanted.run_id
            order by at desc, seq desc
            limit $2
         ) a
        order by wanted.ord, a.at desc, a.seq desc`,
      [ids, limit],
    )
    for (const row of res.rows) out.get(String(row.run_id))?.push(toEntry(row))
    return out
  }

  // One filtered, ordered, limited read. With a pool it flushes the write-behind tail first (so a
  // governed write is visible to the read that follows it) and pages from Postgres; without one it
  // reads the in-process list, with the same filters and order.
  async find(q: AuditFind = {}): Promise<AuditEntry[]> {
    if (!this.pool) return this.findInMemory(q)
    await this.flush()
    const { where, values } = this.whereOf(q)
    if (q.after !== undefined) {
      const cursor = await this.pool.query<{ at: string }>('select at from audit where id = $1', [
        q.after,
      ])
      const at = cursor.rows[0]?.at
      if (at !== undefined) {
        values.push(at, q.after)
        where.push(
          `(at < $${values.length - 1} or (at = $${values.length - 1} and id collate "C" < $${values.length}))`,
        )
      }
    }
    const order = orderSql(q.order)
    let sql = `select id, at, actor, action, target, outcome, axis, run_id, attribution, detail
         from audit ${where.length > 0 ? `where ${where.join(' and ')}` : ''} order by ${order}`
    if (q.limit !== undefined) {
      values.push(Math.max(0, q.limit))
      sql += ` limit $${values.length}`
    }
    const res = await this.pool.query<AuditRow>(sql, values)
    return res.rows.map(toEntry)
  }

  // The AI-Ops governance rollups over EVERY row matching the filter, computed by Postgres so the
  // table never has to be loaded.
  async rollup(
    q: Pick<AuditFind, 'actor' | 'axis' | 'action' | 'agent'>,
  ): Promise<GovernanceRollup> {
    if (!this.pool) return this.rollupInMemory(q)
    await this.flush()
    const { where, values } = this.whereOf(q)
    const clause = (extra: string): string => `where ${[...where, extra].join(' and ')}`
    const [att, pol] = await Promise.all([
      this.pool.query<{ agent: string; runs: number; writes: number }>(
        `select attribution->>'agent' as agent, count(distinct run_id)::int as runs,
                count(*) filter (where outcome = 'ok' and ${WRITE_SQL})::int as writes
           from audit ${clause("coalesce(attribution->>'agent', '') <> ''")} group by 1`,
        values,
      ),
      this.pool.query<{ outcome: 'denied' | 'error'; count: number; actions: string[] }>(
        `select outcome, count(*)::int as count, array_agg(distinct action order by action) as actions
           from audit ${clause("outcome in ('denied', 'error')")} group by outcome`,
        values,
      ),
    ])
    const policy = pol.rows
    policy.sort(deniedFirst)
    return { attribution: att.rows, policy }
  }

  private rollupInMemory(
    q: Pick<AuditFind, 'actor' | 'axis' | 'action' | 'agent'>,
  ): GovernanceRollup {
    const rows = this.findInMemory({ ...q, order: 'oldest' })
    const byAgent = new Map<string, { runs: Set<string>; writes: number }>()
    for (const e of rows) {
      const agent = e.attribution?.agent
      if (!agent) continue
      const acc = byAgent.get(agent) ?? { runs: new Set<string>(), writes: 0 }
      byAgent.set(agent, acc)
      if (e.runId) acc.runs.add(e.runId)
      if (e.outcome === 'ok' && isWriteAction(e.action)) acc.writes += 1
    }
    const policy: GovernanceRollup['policy'] = []
    for (const outcome of ['denied', 'error'] as const) {
      const hit = rows.filter((e) => e.outcome === outcome)
      if (hit.length) {
        policy.push({
          outcome,
          count: hit.length,
          actions: [...new Set(hit.map((e) => e.action))],
        })
      }
    }
    return {
      attribution: [...byAgent].map(([agent, r]) => ({
        agent,
        runs: r.runs.size,
        writes: r.writes,
      })),
      policy,
    }
  }

  private whereOf(q: AuditFind): { where: string[]; values: unknown[] } {
    const where: string[] = []
    const values: unknown[] = []
    const add = (expr: string, op: string, v: unknown): void => {
      if (v === undefined) return
      values.push(v)
      where.push(`${expr} ${op} $${values.length}`)
    }
    add('id', '=', q.id)
    add('actor', '=', q.actor)
    add('action', '=', q.action)
    add('run_id', '=', q.runId)
    if (q.targetPrefix !== undefined) {
      values.push(q.targetPrefix)
      where.push(`starts_with(target, $${values.length})`)
    }
    add('axis', '=', q.axis)
    add('outcome', '=', q.outcome)
    add("attribution->>'agent'", '=', q.agent)
    add(BACKEND_SQL, '=', q.backend)
    add('at', '>=', q.from)
    add('at', '<=', q.to)
    return { where, values }
  }

  private findInMemory(q: AuditFind): AuditEntry[] {
    const rows = this.entries.filter(
      (e) =>
        (q.id === undefined || e.id === q.id) &&
        (q.actor === undefined || e.actor === q.actor) &&
        (q.action === undefined || e.action === q.action) &&
        (q.runId === undefined || e.runId === q.runId) &&
        (q.targetPrefix === undefined || (e.target ?? '').startsWith(q.targetPrefix)) &&
        (q.axis === undefined || e.axis === q.axis) &&
        (q.outcome === undefined || e.outcome === q.outcome) &&
        (q.agent === undefined || e.attribution?.agent === q.agent) &&
        (q.backend === undefined || backendOf(e) === q.backend) &&
        (q.from === undefined || e.at >= q.from) &&
        (q.to === undefined || e.at <= q.to),
    )
    const asc = byAtThenId
    let out: AuditEntry[]
    if (q.order === 'appended') out = [...rows].reverse()
    else {
      // `rows` is the fresh result of the filter above, so sorting it in place is safe.
      rows.sort(q.order === 'oldest' ? asc : (a, b) => asc(b, a))
      out = rows
    }
    if (q.after !== undefined && (q.order ?? 'recent') === 'recent') {
      const idx = out.findIndex((e) => e.id === q.after)
      if (idx >= 0) out = out.slice(idx + 1)
    }
    return q.limit === undefined ? out : out.slice(0, Math.max(0, q.limit))
  }

  clear(): void {
    this.entries = []
    this.pending = []
    this.seq = 0
    this.enqueue(() => this.pool!.query('truncate table audit'))
  }

  // Await the pending write-behind tail (graceful shutdown / tests).
  flush(): Promise<void> {
    return this.writeChain
  }

  // Chain a DB write after the previous one, swallowing+logging errors so a write failure never breaks
  // the synchronous caller (a no-op when there is no pool).
  private enqueue(work: () => Promise<unknown>): void {
    if (!this.pool) {
      return
    }
    this.writeChain = this.writeChain
      .then(() => work())
      .then(() => undefined)
      .catch((err: unknown) => {
        this.logger.error(`audit write-behind failed: ${errorMessage(err)}`)
      })
  }

  // `aud-N` is assigned from a counter this process owns, so two processes sharing the table both
  // reach for `aud-1`, `aud-2`, ... Without the renumber below, `on conflict (id) do nothing`
  // swallows the second one whole — an audit record silently absent from the log of record, which
  // is the one failure an audit store may never have, on any multi-replica deployment.
  //
  // The insert says `do nothing` because the conflict is not an error: the SAME row written twice
  // (a retried write-behind) must stay idempotent. Its outcome is READ rather than discarded.
  // `rowCount === 0` means somebody else owns that id, so the record is renumbered past whatever
  // the table already holds and written again, and the caller's entry — the same object as the one
  // in the mirror — carries the corrected id afterwards.
  //
  // Renumbering rather than a uuid keeps the `aud-N` ordering the durable tiebreak depends on
  // (`split_part(id, '-', 2)::bigint`), which a uuid would have to replace with a schema change.
  // Bounded, and loud if it runs out: a contended table should settle in one retry, and an audit
  // row that genuinely cannot be written has to be visible, never merely dropped.
  // Insert everything appended since the last flush with multi-row statements. A row the insert did
  // not return conflicted on its id, and goes through persist() for the duplicate-vs-collision call.
  private async persistBatch(): Promise<void> {
    this.batchQueued = false
    const batch = this.pending.splice(0)
    for (let i = 0; i < batch.length; i += INSERT_CHUNK) {
      const chunk = batch.slice(i, i + INSERT_CHUNK)
      const params: unknown[] = []
      const tuples = chunk.map((r, n) => {
        params.push(
          r.id,
          r.at,
          r.actor,
          r.action,
          r.target ?? null,
          r.outcome,
          r.axis,
          r.runId ?? null,
          r.attribution ? JSON.stringify(r.attribution) : null,
          r.detail ? JSON.stringify(r.detail) : null,
        )
        const b = n * 10
        return `(${Array.from({ length: 10 }, (_, k) => `$${b + k + 1}`).join(', ')})`
      })
      try {
        const res = await this.pool!.query<{ id: string }>(
          `insert into audit (id, at, actor, action, target, outcome, axis, run_id, attribution, detail)
         values ${tuples.join(', ')}
         on conflict (id) do nothing
         returning id`,
          params,
        )
        const written = new Set(res.rows.map((r) => r.id))
        for (const r of chunk) if (!written.has(r.id)) await this.persistSafely(r)
      } catch (err) {
        // One bad row (e.g. a \u0000 jsonb rejects) must cost only itself: write the chunk row by row.
        this.logger.error(`audit batch insert failed, writing row by row: ${errorMessage(err)}`)
        for (const r of chunk) await this.persistSafely(r)
      }
    }
  }

  private async persistSafely(r: AuditEntry): Promise<void> {
    try {
      await this.persist(r)
    } catch (err) {
      this.logger.error(`audit row ${r.id} could not be persisted: ${errorMessage(err)}`)
    }
  }

  private async persist(record: AuditEntry): Promise<void> {
    for (let attempt = 0; attempt <= PERSIST_RENUMBER_ATTEMPTS; attempt += 1) {
      const res = await this.pool!.query(
        `insert into audit (id, at, actor, action, target, outcome, axis, run_id, attribution, detail)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         on conflict (id) do nothing`,
        [
          record.id,
          record.at,
          record.actor,
          record.action,
          record.target ?? null,
          record.outcome,
          record.axis,
          record.runId ?? null,
          record.attribution ? JSON.stringify(record.attribution) : null,
          record.detail ? JSON.stringify(record.detail) : null,
        ],
      )
      if ((res.rowCount ?? 0) > 0) return
      // A conflict is two different situations wearing one shape, and they need opposite answers.
      // If the stored row IS this record — a write-behind retried after a failure — writing it
      // again under a fresh id would put the same event in the log twice, which is what the
      // original `do nothing` was protecting. If the stored row is somebody ELSE's event, this
      // record has not been written at all and dropping it is the silent loss being fixed.
      //
      // The comparison is every column, not a subset: two events agreeing on all ten are
      // indistinguishable to anyone reading the log afterwards, so collapsing them removes nothing
      // that could have been told apart. Any single difference means a distinct event.
      if (await this.storedRowMatches(record)) return
      // Re-read the high-water mark rather than incrementing blindly: the competing process is
      // still appending, so the next free number is whatever the TABLE says, not whatever this
      // process last used.
      this.seq = Math.max(this.seq, await this.maxDurableSeq())
      this.seq += 1
      record.id = `aud-${this.seq}`
    }
    this.logger.error(
      `audit row ${record.action} by ${record.actor} could not be given a free id after ` +
        `${PERSIST_RENUMBER_ATTEMPTS} attempts; it is in this process's mirror but NOT durable`,
    )
  }

  // Is the row already under this id the very record being written? Compared column by column,
  // through the same JSON encoding `persist` uses, so a jsonb round trip cannot make an identical
  // record look different and split it into a second row.
  private async storedRowMatches(record: AuditEntry): Promise<boolean> {
    const res = await this.pool!.query<AuditRow>(
      `select id, at, actor, action, target, outcome, axis, run_id, attribution, detail
         from audit where id = $1`,
      [record.id],
    )
    const stored = res.rows[0]
    if (!stored) return false
    // The RAW row, deliberately — not `toEntry`, which scrubs `detail` on the way out
    // (sanitizeStoredDetail). Comparing a scrubbed read against the unscrubbed record would make
    // every record carrying a redacted field look like somebody else's, and a retried write of one
    // would land a second time under a fresh id: the duplicate this comparison exists to prevent.
    return (
      stored.at === record.at &&
      stored.actor === record.actor &&
      stored.action === record.action &&
      (stored.target ?? null) === (record.target ?? null) &&
      stored.outcome === record.outcome &&
      stored.axis === record.axis &&
      (stored.run_id ?? null) === (record.runId ?? null) &&
      JSON.stringify(stored.attribution ?? null) === JSON.stringify(record.attribution ?? null) &&
      JSON.stringify(stored.detail ?? null) === JSON.stringify(record.detail ?? null)
    )
  }

  // The largest `aud-N` the table holds. `split_part` + cast, matching queryDurable's ordering:
  // `max(id)` as text would answer `aud-9` once nine rows exist, and every renumber after that
  // would collide again.
  private async maxDurableSeq(): Promise<number> {
    const res = await this.pool!.query<{ max: string | null }>(
      `select max((split_part(id, '-', 2))::bigint) as max from audit where id ~ '^aud-[0-9]+$'`,
    )
    return Number(res.rows[0]?.max ?? 0)
  }

  private async ensureTable(): Promise<void> {
    await runIdempotentDdl(
      this.pool!,
      `create table if not exists audit (
         id          text primary key,
         at          text not null,
         actor       text not null,
         action      text not null,
         target      text,
         outcome     text not null,
         axis        text not null,
         run_id      text,
         attribution jsonb,
         detail      jsonb
       )`,
    )
    // `existsSince` runs once per active JobRun that has ALREADY BREACHED its staleness threshold on
    // a given sweep tick (`watcher.service.ts` returns early for every JobRun `evaluate` clears) — a
    // small fraction of the active set, not every active JobRun. Without this index the audit table —
    // which grows without bound — would still be sequentially scanned on each of those reads.
    await runIdempotentDdl(
      this.pool!,
      'create index if not exists audit_action_target_at on audit (action, target, at)',
    )
    // `seq` is the numeric `N` of `aud-N`. GENERATED so existing rows are backfilled by the ALTER
    // itself (one table rewrite under ACCESS EXCLUSIVE) and rows written by an older replica during
    // a rolling deploy get it too; no insert path has to remember to set it.
    await runIdempotentDdl(
      this.pool!,
      `alter table audit add column if not exists seq bigint
         generated always as ((split_part(id, '-', 2))::bigint) stored`,
    )
    // queryDurable's two shapes: per-run (run_id equality, newest first) and global (newest first,
    // optionally bounded by `since`). Both end in the (at desc, seq desc) order the query uses.
    await runIdempotentDdl(
      this.pool!,
      `create index if not exists audit_run_at_seq on audit (run_id, at desc, seq desc)
         where run_id is not null`,
    )
    await runIdempotentDdl(
      this.pool!,
      'create index if not exists audit_at_seq on audit (at desc, seq desc)',
    )
  }
}
