// One row per model call in `ai_call` (design I-06, I-20). Inserted `in-flight` with its reservation
// at admission, or directly as `refused`; updated exactly once at settle, or by the boot sweep when
// the backend died mid-call. Nothing here ever stores a token or a key: free text passes the
// redactor and `requested_model` is whitelisted.
import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { Pool } from 'pg'
import { buildRedactor } from '../security/redaction'
import { errorMessage } from '../util/error-message'
import { declOf, type CallClass } from './purposes'
import type { RefusalCode } from './refusal'

export interface CallRow {
  id: string
  purpose: string
  callerKind: 'backend' | 'attempt' | 'host-cli' | 'client' | 'host' | 'run'
  callerRef: string
  ticketId?: string
  attemptId?: number
  jobRunId?: number
  providerId?: string
  requestedModel: string
  modelId?: string
  callClass: CallClass
  billing: 'paid' | 'free'
  agentId?: string
  agentVersion?: string
}

export interface SettleResult {
  usage: { in: number; out: number; cached: number } | null
  counted: number
  estimated: boolean
  costUsd: number | null
  costSource: 'reported' | 'price' | 'free' | 'unknown'
  outcome: 'ok' | 'error' | 'aborted'
  reason?: string
  detail?: string
  attempts: number
  waitMs: number
  durationMs: number
  firstOutputMs?: number
}

export interface RefusalEntry {
  at: string
  code: RefusalCode
  purpose: string
  callerKind: string
  callerRef: string
  detail?: string
  /** Refusals folded into this entry by coalescing (1 = a single one). */
  count: number
  /** False when the INSERT failed: the ring is then the only trace. */
  written: boolean
}

export class LedgerUnavailable extends Error {
  constructor(cause: unknown) {
    super(`ledger unavailable: ${errorMessage(cause)}`)
  }
}

export const DETAIL_MAX = 300
export const RING_SIZE = 200
export const COALESCE_WINDOW_MS = 10_000
export const RETENTION_DAYS = 90
// 3 tries over ~30 s (design I-06): wait 10 s, then 20 s.
const SETTLE_RETRY_DELAYS_MS = [10_000, 20_000]

export interface LedgerOptions {
  /** This instance's id, written to `instance_holder` of every in-flight row. */
  holder: string
  /** Keys and live tokens to scrub from free text; read on every write. */
  secrets?: () => string[]
  /** Model names allowed in `requested_model` besides purpose ids. */
  aliases?: ReadonlySet<string>
  now?: () => number
  settleRetryDelaysMs?: readonly number[]
}

interface Window {
  id: string
  startedAt: number
  count: number
  detail?: string
  entry: RefusalEntry
  timer: NodeJS.Timeout
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export class Ledger {
  private readonly log = new Logger(Ledger.name)
  private readonly entries: RefusalEntry[] = []
  private readonly windows = new Map<string, Window>()
  private readonly now: () => number
  private readonly retryDelays: readonly number[]

  constructor(
    private readonly pool: Pick<Pool, 'query'>,
    private readonly opts: LedgerOptions,
  ) {
    this.now = opts.now ?? Date.now
    this.retryDelays = opts.settleRetryDelaysMs ?? SETTLE_RETRY_DELAYS_MS
  }

  async insertInFlight(
    row: CallRow,
    reserved: { tokens: number; usd: number | null; counted: number },
  ): Promise<void> {
    try {
      await this.insert(row, 'in-flight', null, undefined, reserved)
    } catch (e) {
      this.push(row, 'ledger-unavailable', errorMessage(e), 1, false)
      throw new LedgerUnavailable(e)
    }
  }

  async settle(id: string, r: SettleResult): Promise<void> {
    const params = [
      id,
      r.durationMs,
      r.waitMs,
      r.firstOutputMs ?? null,
      r.usage?.in ?? null,
      r.usage?.out ?? null,
      r.usage?.cached ?? null,
      r.counted,
      r.estimated,
      r.costUsd,
      r.costSource,
      r.attempts,
      r.outcome,
      r.reason ?? null,
      this.clip(r.detail),
    ]
    for (let i = 0; ; i++) {
      try {
        await this.pool.query(
          `update ai_call set duration_ms = $2, wait_ms = $3, first_output_ms = $4,
             tokens_in = $5, tokens_out = $6, tokens_cached = $7, tokens_counted = $8,
             tokens_estimated = $9, cost_usd = $10, cost_source = $11, attempts = $12,
             outcome = $13, reason = $14, detail = $15
           where id = $1 and outcome = 'in-flight'`,
          params,
        )
        return
      } catch (e) {
        if (i >= this.retryDelays.length) {
          // The row stays in-flight; the next boot sweep books it at its reservation.
          this.log.error(`ledger settle failed for ${id}: ${errorMessage(e)}`)
          return
        }
        await sleep(this.retryDelays[i])
      }
    }
  }

  async refuse(
    row: CallRow,
    code: RefusalCode,
    detail?: string,
    coalesceKey?: string,
  ): Promise<void> {
    if (!coalesceKey) {
      await this.writeRefusal(row, code, detail, randomUUID(), 1, undefined)
      return
    }
    const open = this.windows.get(coalesceKey)
    if (open && this.now() - open.startedAt < COALESCE_WINDOW_MS) {
      open.count++
      open.entry.count++
      return
    }
    if (open) await this.closeWindow(coalesceKey)
    // Registered before the INSERT is awaited, so a burst of concurrent refusals folds into it.
    const id = randomUUID()
    const entry = this.push(row, code, detail, 1, true)
    const win: Window = {
      id,
      startedAt: this.now(),
      count: 1,
      detail,
      entry,
      timer: setTimeout(() => void this.closeWindow(coalesceKey), COALESCE_WINDOW_MS),
    }
    win.timer.unref()
    this.windows.set(coalesceKey, win)
    if (!(await this.writeRefusal(row, code, detail, id, 1, entry))) {
      clearTimeout(win.timer)
      if (this.windows.get(coalesceKey) === win) this.windows.delete(coalesceKey)
    }
  }

  /** Writes every open coalescing window out (shutdown, tests). */
  async flush(): Promise<void> {
    await Promise.all([...this.windows.keys()].map((k) => this.closeWindow(k)))
  }

  /** Books every `in-flight` row as `interrupted` at its reservation. Idempotent. */
  async sweep(
    holder: string,
    sweepOpts: { onlyOtherHolders: boolean },
  ): Promise<{ rows: number; tokens: number; usd: number }> {
    const res = await this.pool.query<{
      reserved_tokens: string | null
      reserved_usd: string | null
    }>(
      `update ai_call set outcome = 'interrupted', reason = 'backend-restart',
         cost_source = 'reservation', tokens_counted = reserved_counted,
         tokens_estimated = true, cost_usd = reserved_usd,
         duration_ms = greatest(0, (extract(epoch from (now() - started_at)) * 1000)::integer)
       where outcome = 'in-flight' and ($2::boolean = false or instance_holder is distinct from $1)
       returning reserved_tokens, reserved_usd`,
      [holder, sweepOpts.onlyOtherHolders],
    )
    let tokens = 0
    let usd = 0
    for (const r of res.rows) {
      tokens += Number(r.reserved_tokens ?? 0)
      usd += Number(r.reserved_usd ?? 0)
    }
    return { rows: res.rows.length, tokens, usd }
  }

  ring(): readonly RefusalEntry[] {
    return this.entries
  }

  async retention(): Promise<number> {
    const res = await this.pool.query(
      `delete from ai_call where started_at < now() - ($1 || ' days')::interval`,
      [String(RETENTION_DAYS)],
    )
    return res.rowCount ?? 0
  }

  private redact(text: string): string {
    return buildRedactor(this.opts.secrets?.() ?? [])(text)
  }

  private clip(text: string | undefined, max = DETAIL_MAX): string | null {
    return text === undefined ? null : this.redact(text).slice(0, max)
  }

  /** A purpose id in scope or a known alias; anything else (a token pasted into `model`) is 'other'. */
  private requestedModel(name: string): string {
    return declOf(name) || this.opts.aliases?.has(name) ? name : 'other'
  }

  private async insert(
    row: CallRow,
    outcome: 'in-flight' | 'refused',
    reason: string | null,
    detail: string | null | undefined,
    reserved?: { tokens: number; usd: number | null; counted: number },
    id = row.id,
  ): Promise<void> {
    await this.pool.query(
      `insert into ai_call (id, caller_kind, caller_ref, purpose, ticket_id, attempt_id, job_run_id,
         provider_id, requested_model, model_id, call_class, billing, outcome, reason, detail,
         reserved_tokens, reserved_usd, reserved_counted, instance_holder, agent_id, agent_version)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [
        id,
        row.callerKind,
        this.redact(row.callerRef),
        row.purpose,
        row.ticketId ?? null,
        row.attemptId ?? null,
        row.jobRunId ?? null,
        row.providerId ?? null,
        this.requestedModel(row.requestedModel),
        row.modelId ?? null,
        row.callClass,
        row.billing,
        outcome,
        reason,
        detail ?? null,
        reserved?.tokens ?? null,
        reserved?.usd ?? null,
        reserved?.counted ?? null,
        this.opts.holder,
        row.agentId ?? null,
        row.agentVersion ?? null,
      ],
    )
  }

  private push(
    row: CallRow,
    code: RefusalCode,
    detail: string | undefined,
    count: number,
    written: boolean,
  ): RefusalEntry {
    const entry: RefusalEntry = {
      at: new Date(this.now()).toISOString(),
      code,
      purpose: row.purpose,
      callerKind: row.callerKind,
      callerRef: this.redact(row.callerRef),
      detail: this.clip(detail) ?? undefined,
      count,
      written,
    }
    this.entries.push(entry)
    if (this.entries.length > RING_SIZE) this.entries.shift()
    return entry
  }

  /** Never throws: a refusal that cannot be recorded still has to be answered. */
  private async writeRefusal(
    row: CallRow,
    code: RefusalCode,
    detail: string | undefined,
    id: string,
    count: number,
    existing: RefusalEntry | undefined,
  ): Promise<boolean> {
    const entry = existing ?? this.push(row, code, detail, count, true)
    try {
      await this.insert(
        row,
        'refused',
        code,
        this.refusalDetail(detail, count, existing),
        undefined,
        id,
      )
      return true
    } catch (e) {
      entry.written = false
      this.log.error(`ledger refusal not written (${code}): ${errorMessage(e)}`)
      return false
    }
  }

  // A coalesced row carries {"count":n,"detail":"..."}; the whole string stays within DETAIL_MAX.
  private refusalDetail(detail: string | undefined, count: number, coalesced?: RefusalEntry) {
    if (!coalesced) return this.clip(detail)
    const inner = this.clip(detail, DETAIL_MAX - 40)
    return JSON.stringify({ count, ...(inner ? { detail: inner } : {}) })
  }

  private async closeWindow(key: string): Promise<void> {
    const win = this.windows.get(key)
    if (!win) return
    this.windows.delete(key)
    clearTimeout(win.timer)
    if (win.count <= 1) return
    try {
      await this.pool.query(`update ai_call set detail = $2 where id = $1`, [
        win.id,
        this.refusalDetail(win.detail, win.count, win.entry),
      ])
    } catch (e) {
      this.log.error(`ledger coalesce count not written: ${errorMessage(e)}`)
    }
  }
}
