import { Logger } from '@nestjs/common'
import { readdir, rm, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { DatabaseError } from 'pg'
import { sha256Hex } from '../../core/util/sha256'
import { errorMessage } from '../../core/util/error-message'
import type { HltService } from '../hlt/hlt.service'
import type { ArtifactClass, ArtifactStore } from './artifact.store'

// STO retention, erasure and disk pressure (STO §4 inv 1-2, 7-8; §7 reclaimTick / erase / disk).

const IDENT = /^[a-z_][a-z0-9_]*$/
const q = (id: string): string => {
  if (!IDENT.test(id)) throw new Error(`unsafe identifier in retention config: ${id}`)
  return `"${id}"`
}

// Which artifact classes each retention data class covers (STO §6.1).
export const ARTIFACT_DATA_CLASSES: Record<string, ArtifactClass[]> = {
  transcripts: ['transcript', 'log-tail'],
  checkpoints: ['checkpoint'],
  artifacts: ['deliverable', 'bundle', 'result'],
  recordings: ['recording'],
}

export interface ReclaimReport {
  rows: Record<string, number> // schema_table -> rows deleted
  artifacts: Record<string, number> // data class -> artifacts reclaimed
  tombstones: number
  tmpFiles: number
  errors: string[]
}

export interface RetentionOptions {
  batch: number
  maxBatchBytes: number
  tmpMaxAgeMin: number
  tableBudgetMs: number
  ssdPath: string
  shedPct: number
  alertPct: number
  artifactAlertPct: number
}

export const DEFAULT_RETENTION_OPTIONS: RetentionOptions = {
  batch: 500,
  maxBatchBytes: 2 * 1024 ** 3,
  tmpMaxAgeMin: 60,
  tableBudgetMs: 120_000,
  ssdPath: '/ssd',
  shedPct: 80,
  alertPct: 85,
  artifactAlertPct: 85,
}

interface Target {
  data_class: string
  schema_table: string
  time_column: string | null
  run_column: string | null
  run_expr: string | null
  guard_sql: string | null
  ticket_column: string | null
  erase_action: string
  batch: number
  days: number
  anchor: string
}

// Owning-Run id of a row (text; Run ids are uuid in ENG's tables and text elsewhere).
const runLink = (t: Target): string | null =>
  t.run_expr ?? (t.run_column ? `${q(t.run_column)}::text` : null)

// Targets that reach their Run through another table go first, the Run table itself last: a child is
// always judged while its parent row still exists, so deleting parents first never strands a child.
const order = (t: Target): number => (t.schema_table === 'run' ? 2 : t.run_expr ? 0 : 1)
const byOrder = (a: Target, b: Target): number =>
  order(a) - order(b) ||
  a.data_class.localeCompare(b.data_class) ||
  a.schema_table.localeCompare(b.schema_table)

export interface EraseResult {
  id: string
  ticketHash: string
  classes: Record<string, number>
  remaining: Record<string, number>
  completeAfter: string | null
}

export class Retention {
  private failingTicks = 0
  /** Artifacts reclaimed per data class since process start (STO §10 wb_artifacts_reclaimed_total). */
  readonly reclaimedTotal = new Map<string, number>()
  private readonly opts: RetentionOptions
  private ssdFallback = false
  private readonly log = new Logger('STO.retention')

  constructor(
    private readonly pool: Pool,
    private readonly store: ArtifactStore,
    private readonly hlt: Pick<HltService, 'raise' | 'recover' | 'reportDisk'>,
    opts: Partial<RetentionOptions> = {},
  ) {
    this.opts = { ...DEFAULT_RETENTION_OPTIONS, ...opts }
  }

  /** Loop `sto.reclaim` (10 min). Resumable batches; refs always win (K-095). */
  async reclaimTick(): Promise<ReclaimReport> {
    const report: ReclaimReport = {
      rows: {},
      artifacts: {},
      tombstones: 0,
      tmpFiles: 0,
      errors: [],
    }
    const startedAt = new Date()
    const targets = (
      await this.pool.query<Target>(
        `select t.*, p.days, p.anchor from retention_target t join retention_policy p using (data_class)`,
      )
    ).rows.sort(byOrder)
    const runEnded = await this.has('run_ended')
    for (const t of targets) {
      try {
        if (t.erase_action === 'artifact') {
          report.artifacts[t.data_class] = await this.reclaimArtifacts(t)
          continue
        }
        const cond = this.anchorCondition(t, runEnded)
        if (!cond || !(await this.has(t.schema_table))) continue
        report.rows[t.schema_table] =
          (report.rows[t.schema_table] ?? 0) +
          (await this.batchedDelete(t.schema_table, cond, t.days, t.batch))
      } catch (err) {
        // A child row still pointing at this one (FK) clears on a later tick once the child goes.
        if (err instanceof DatabaseError && err.code === '23503') continue
        report.errors.push(`${t.schema_table}: ${errorMessage(err)}`)
      }
    }
    try {
      const { rowCount } = await this.pool.query(
        `delete from artifact where state in ('reclaimed','erased') and coalesce(reclaimed_at, created_at) < now() - interval '30 days'`,
      )
      report.tombstones = rowCount ?? 0
      report.tmpFiles = await this.sweepTmp()
    } catch (err) {
      report.errors.push(errorMessage(err))
    }
    // W22: three failing ticks in a row raise (sto, reclaim-failing); never a Counter.
    if (report.errors.length > 0) {
      if (++this.failingTicks >= 3)
        await this.hlt.raise('sto', 'reclaim-failing', { errors: report.errors.slice(0, 5) })
    } else {
      if (this.failingTicks >= 3) await this.hlt.recover('sto', 'reclaim-failing')
      this.failingTicks = 0
    }
    for (const [cls, n] of Object.entries(report.artifacts))
      this.reclaimedTotal.set(cls, (this.reclaimedTotal.get(cls) ?? 0) + n)
    await this.pool
      .query(
        `insert into retention_run (kind, started_at, finished_at, rows, artifacts, tombstones, tmp_files, errors)
         values ('reclaim', $1, now(), $2, $3, $4, $5, $6)`,
        [
          startedAt,
          report.rows,
          report.artifacts,
          report.tombstones,
          report.tmpFiles,
          JSON.stringify(report.errors),
        ],
      )
      .catch((err) => report.errors.push(`retention_run: ${errorMessage(err)}`))
    return report
  }

  // The anchor condition over a target's columns; null = not reclaimed by this loop.
  private anchorCondition(t: Target, runEnded: boolean): string | null {
    const guard = t.guard_sql ? ` and (${t.guard_sql})` : ''
    switch (t.anchor) {
      case 'row-time':
      case 'computed': // pseudonym_map: expires_at is already the computed end of retention (days = 0)
        return t.time_column
          ? `${q(t.time_column)} < now() - make_interval(days => $1)${guard}`
          : null
      case 'done':
        return t.time_column
          ? `${q(t.time_column)} is not null and ${q(t.time_column)} < now() - make_interval(days => $1)${guard}`
          : null
      case 'run-end': {
        // ENG's run_ended view decides when a Run ended; STO never infers it.
        const link = runLink(t)
        return runEnded && link
          ? `${link} in (select run_id::text from run_ended where ended_at < now() - make_interval(days => $1))${guard}`
          : null
      }
      default:
        return null // visit-end (artifacts only), file-time (backup job)
    }
  }

  private async batchedDelete(
    table: string,
    cond: string,
    days: number,
    batch: number,
  ): Promise<number> {
    const started = Date.now()
    let total = 0
    for (;;) {
      const { rowCount } = await this.pool.query(
        `delete from ${q(table)} where ctid in (select ctid from ${q(table)} where ${cond} limit ${Number(batch)})`,
        [days],
      )
      total += rowCount ?? 0
      if (!rowCount || Date.now() - started > this.opts.tableBudgetMs) return total
    }
  }

  private async reclaimArtifacts(t: Target): Promise<number> {
    const classes = ARTIFACT_DATA_CLASSES[t.data_class]
    if (!classes) return 0
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      // FOR UPDATE blocks a concurrent addRef (FOR SHARE) until this batch commits (inv 1).
      const { rows } = await client.query<{ id: string; path: string; size: string }>(
        `select a.id, a.path, a.size from artifact a
          where a.state = 'stored' and a.class = any($1) and a.ttl_from < now() - make_interval(days => $2)
            and not exists (select 1 from artifact_ref r where r.artifact_id = a.id)
          order by a.ttl_from limit $3 for update skip locked`,
        [classes, t.days, Math.min(t.batch, this.opts.batch)],
      )
      let bytes = 0
      const taken: string[] = []
      for (const r of rows) {
        if (taken.length > 0 && bytes + Number(r.size) > this.opts.maxBatchBytes) break
        await this.store.unlinkFile(r.path)
        bytes += Number(r.size)
        taken.push(r.id)
      }
      await client.query(
        `update artifact set state = 'reclaimed', reclaimed_at = now() where id = any($1)`,
        [taken],
      )
      await client.query('commit')
      return taken.length
    } catch (err) {
      await client.query('rollback').catch(() => undefined)
      throw err
    } finally {
      client.release()
    }
  }

  private async sweepTmp(): Promise<number> {
    const dir = join(this.store.root, 'tmp')
    let names: string[]
    try {
      names = await readdir(dir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0
      throw err
    }
    let n = 0
    const cutoff = Date.now() - this.opts.tmpMaxAgeMin * 60_000
    for (const name of names) {
      const p = join(dir, name)
      const s = await stat(p).catch(() => null)
      if (s && s.mtimeMs < cutoff) {
        await rm(p, { recursive: true, force: true })
        n++
      }
    }
    return n
  }

  /**
   * Erasure by ticket (Admin entry, `POST /api/sto/erase`). Idempotent per ticket; the record holds only the hash
   * (inv 8). Every target that names the ticket, or reaches it through its Run, is cleared in passes: a child
   * blocked by a foreign key waits for the next pass. `finished_at` is set only when nothing is left.
   * A ticket with an open Run is refused: erasing under a live Run would break the Run.
   */
  async erase(ticketRef: string, by: string): Promise<EraseResult> {
    if (await this.has('run')) {
      const { rowCount } = await this.pool.query(
        `select 1 from run where ticket_ref = $1 and state in ('active','held') limit 1`,
        [ticketRef],
      )
      if (rowCount) throw new Error('ticket has an open Run; cancel or finish it before erasing')
    }
    // The ticket's Run ids are fixed up front: the Run row is deleted last, but every pass must still reach children.
    const runIds = (await this.has('run'))
      ? (
          await this.pool.query<{ id: string }>(
            `select id::text as id from run where ticket_ref = $1`,
            [ticketRef],
          )
        ).rows.map((r) => r.id)
      : []
    const ticketHash = sha256Hex(ticketRef)
    await this.pool.query(
      `insert into erasure_record (ticket_hash, requested_by) values ($1, $2) on conflict (ticket_hash) do nothing`,
      [ticketHash, by],
    )
    const targets = (
      await this.pool.query<Target>(
        `select t.*, p.days, p.anchor from retention_target t join retention_policy p using (data_class)
          where t.ticket_column is not null or t.run_column is not null or t.run_expr is not null`,
      )
    ).rows.sort(byOrder)
    const classes: Record<string, number> = {}
    const done = new Set<string>()
    for (let pass = 0; pass < 6; pass++) {
      let progress = 0
      let blocked = 0
      for (const t of targets) {
        const key = `${t.schema_table}|${t.ticket_column}|${runLink(t)}|${t.erase_action}`
        if (done.has(key) || !(await this.has(t.schema_table))) continue
        try {
          const n = await this.eraseTarget(t, ticketRef, runIds)
          done.add(key)
          if (n > 0) classes[t.schema_table] = (classes[t.schema_table] ?? 0) + n
          progress += n
        } catch (err) {
          if (!(err instanceof DatabaseError && err.code === '23503')) throw err
          blocked++ // a child still points here; the next pass clears the child first
        }
      }
      if (blocked === 0 || progress === 0) break
    }
    const remaining: Record<string, number> = {}
    for (const t of targets) {
      if (!(await this.has(t.schema_table))) continue
      const where = this.eraseWhere(t)
      if (!where || t.erase_action === 'artifact') continue
      const { rows } = await this.pool.query<{ n: string }>(
        `select count(*) as n from ${q(t.schema_table)} where ${where}`,
        [ticketRef, runIds],
      )
      if (Number(rows[0].n) > 0) remaining[t.schema_table] = Number(rows[0].n)
    }
    const complete = Object.keys(remaining).length === 0
    const { rows } = await this.pool.query<{ id: string; complete_after: Date | null }>(
      complete
        ? `update erasure_record set finished_at = now(), complete_after = now() + interval '14 days',
                  classes = $2 where ticket_hash = $1 returning id, complete_after`
        : `update erasure_record set classes = $2 where ticket_hash = $1 returning id, complete_after`,
      [ticketHash, JSON.stringify(classes)],
    )
    return {
      id: rows[0].id,
      ticketHash,
      classes,
      remaining,
      completeAfter: rows[0].complete_after?.toISOString() ?? null,
    }
  }

  // The row filter of one erase target: the ticket column and/or the Run link (Runs of this ticket).
  // $1 = ticket ref, $2 = text[] of the ticket's Run ids.
  private eraseWhere(t: Target): string | null {
    const parts: string[] = []
    if (t.ticket_column) parts.push(`${q(t.ticket_column)} = $1`)
    const link = runLink(t)
    if (link) parts.push(`${link} = any($2::text[])`)
    return parts.length
      ? `(${parts.join(' or ')}) and $1::text is not null and $2::text[] is not null`
      : null
  }

  private async eraseTarget(t: Target, ticketRef: string, runIds: string[]): Promise<number> {
    if (t.erase_action === 'artifact') return this.eraseArtifacts(ticketRef, runIds)
    const where = this.eraseWhere(t)
    if (!where) return 0
    if (t.erase_action === 'delete') {
      return this.batchedErase(
        `delete from ${q(t.schema_table)} where ctid in (select ctid from ${q(t.schema_table)} where ${where} limit ${Number(t.batch)})`,
        ticketRef,
        runIds,
      )
    }
    if (t.erase_action.startsWith('pseudonymise:')) {
      const cols = t.erase_action
        .slice('pseudonymise:'.length)
        .split(',')
        .map((c) => q(c.trim()))
      // Not-yet-pseudonymised rows only, so a re-run neither re-hashes nor counts them again.
      const fresh = cols
        .map((c) => `(${c} is not null and ${c}::text not like 'erased:%')`)
        .join(' or ')
      const set = cols
        .map((c) => `${c} = case when ${c} is null then null else 'erased:' || md5(${c}::text) end`)
        .join(', ')
      const { rowCount } = await this.pool.query(
        `update ${q(t.schema_table)} set ${set} where ${where} and (${fresh})`,
        [ticketRef, runIds],
      )
      return rowCount ?? 0
    }
    throw new Error(`unknown erase_action ${t.erase_action} on ${t.schema_table}`)
  }

  private async batchedErase(sql: string, ticketRef: string, runIds: string[]): Promise<number> {
    let total = 0
    for (;;) {
      const { rowCount } = await this.pool.query(sql, [ticketRef, runIds])
      total += rowCount ?? 0
      if (!rowCount) return total
    }
  }

  private async eraseArtifacts(ticketRef: string, runIds: string[]): Promise<number> {
    const { rows } = await this.pool.query<{ id: string; path: string }>(
      `select id, path from artifact where state = 'stored' and (ticket_ref = $1 or run_id::text = any($2::text[]))`,
      [ticketRef, runIds],
    )
    for (const r of rows) {
      await this.pool.query(`delete from artifact_ref where artifact_id = $1`, [r.id])
      await this.store.unlinkFile(r.path)
      await this.pool.query(
        `update artifact set state = 'erased', reclaimed_at = now(), name = 'erased', ticket_ref = null, meta = '{}'::jsonb
          where id = $1`,
        [r.id],
      )
    }
    // Tombstones (reclaimed / lost) keep no trace of the ticket either.
    await this.pool.query(
      `update artifact set name = 'erased', ticket_ref = null, meta = '{}'::jsonb where ticket_ref = $1 or run_id::text = any($2::text[])`,
      [ticketRef, runIds],
    )
    return rows.length
  }

  /** Loop `sto.disk` (30 s): one disk_sample, the shed/alert level ENG reads, HLT's disk alerts. */
  async sampleDisk(): Promise<{
    ssdUsedPct: number
    artifactUsedPct: number
    level: 'ok' | 'shed' | 'alert'
  }> {
    const used = async (p: string) => {
      const s = await statfs(p)
      return s.blocks > 0 ? (100 * (s.blocks - s.bfree)) / s.blocks : 0
    }
    // The configured SSD path unreadable: the artifact root stands in, but never silently (a wrong path would let
    // disk pressure go unseen): one warning, and a HealthAlert until the path reads again.
    const ssdUsedPct = await used(this.opts.ssdPath).then(
      async (v) => {
        if (this.ssdFallback) {
          this.ssdFallback = false
          await this.hlt.recover('sto:ssd-path', 'read-failed')
        }
        return v
      },
      async (err) => {
        if (!this.ssdFallback) {
          this.ssdFallback = true
          this.log.warn(
            `STO_SSD_PATH ${this.opts.ssdPath} unreadable (${errorMessage(err)}); disk pressure is read from the artifact root`,
          )
          await this.hlt.raise('sto:ssd-path', 'read-failed', {
            path: this.opts.ssdPath,
            error: errorMessage(err),
          })
        }
        return used(this.store.root)
      },
    )
    const artifactUsedPct = await used(this.store.root)
    const level =
      ssdUsedPct >= this.opts.alertPct ? 'alert' : ssdUsedPct >= this.opts.shedPct ? 'shed' : 'ok'
    await this.pool.query(
      `insert into disk_sample (at, ssd_used_pct, artifact_used_pct, level) values (clock_timestamp(), $1, $2, $3)
       on conflict (at) do nothing`,
      [ssdUsedPct, artifactUsedPct, level],
    )
    this.hlt.reportDisk({ ssdUsedPct, artifactUsedPct })
    if (artifactUsedPct >= this.opts.artifactAlertPct) await this.reclaimTick()
    return { ssdUsedPct, artifactUsedPct, level }
  }

  private async has(rel: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ v: string | null }>(
      `select to_regclass($1)::text as v`,
      [rel],
    )
    return rows[0].v !== null
  }
}
