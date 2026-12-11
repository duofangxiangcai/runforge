import type { Pool } from 'pg'
import { errorMessage } from '../../core/util/error-message'
import type { Queryable } from '../../engine/shell'

// STO Ledger and PendingItem (STO §2, §3). State lives only in Postgres (inv 5, K-239). The in-tx
// writer never begins or commits: ENG passes its move transaction, a store failure throws and aborts
// the move (inv 6); a stale `expect` is a result, never an error (E3).

export type LedgerName = string
export type LedgerState = 'open' | 'cleared' | 'promoted'
export interface LedgerEntry {
  ledger: LedgerName
  ownerStation: string
  key: string
  version: number
  state: LedgerState
  payload: unknown
  schemaVersion: number
  writtenByStation: string
  runId: string | null
  ticketRef: string | null
  updatedAt: string
}
export interface LedgerFilter {
  key?: string
  keys?: string[]
  state?: LedgerState
  runId?: string
  ticketRef?: string
}
export type LedgerReadResult =
  | { kind: 'content'; entries: LedgerEntry[] }
  | { kind: 'failed'; reason: 'core/store:io'; error: string }

// K-374 / fix-2 I-20: on a mismatch the current row comes back (under the row lock), so ENG
// recomputes its write and calls again in the same transaction.
export type LedgerWriteResult =
  | { outcome: 'written'; version: number }
  | { outcome: 'version-mismatch'; current: LedgerEntry | null }

export type PendingState = 'open' | 'acting' | 'settled' | 'disposed'
export interface PendingItem {
  id: string
  station: string
  runId: string | null
  ticketRef: string | null
  fromKind: string
  findings: unknown[]
  actions: string[]
  deadlineId: string | null
  workspaceRule: string | null
  state: PendingState
  lastEvidence: unknown
  version: number
  createdAt: string
}
// VEX's PendingItemDraft plus what ENG adds in the move (run, ticket, the Deadline it scheduled).
export interface NewPendingItem {
  id?: string // ENG passes it when it schedules the item's Deadline in the same move
  station: string
  from: { worker?: string; gate?: string }
  findings: unknown[]
  actions: string[]
  runId: string | null
  ticketRef?: string
  deadlineId?: string
  workspaceRule?: 'reclaimOnCreate' | 'keepUntilDeadline'
}

export class LedgerWriterRefused extends Error {
  constructor(ledger: string, station: string) {
    super(`station ${station} is not a writer of ledger ${ledger} (K-237)`)
    this.name = 'LedgerWriterRefused'
  }
}

interface LedgerRow {
  ledger: string
  owner_station: string
  key: string
  version: number
  state: LedgerState
  payload: unknown
  schema_version: number
  written_by_station: string
  run_id: string | null
  ticket_ref: string | null
  updated_at: Date
}
const LEDGER_COLS = `ledger, owner_station, key, version, state, payload, schema_version, written_by_station,
                     run_id, ticket_ref, updated_at`
const toEntry = (r: LedgerRow): LedgerEntry => ({
  ledger: r.ledger,
  ownerStation: r.owner_station,
  key: r.key,
  version: r.version,
  state: r.state,
  payload: r.payload,
  schemaVersion: r.schema_version,
  writtenByStation: r.written_by_station,
  runId: r.run_id,
  ticketRef: r.ticket_ref,
  updatedAt: r.updated_at.toISOString(),
})

interface PendingRow {
  id: string
  station: string
  run_id: string | null
  ticket_ref: string | null
  from_kind: string
  findings: unknown[]
  actions: string[]
  deadline_id: string | null
  workspace_rule: string | null
  state: PendingState
  last_evidence: unknown
  version: number
  created_at: Date
}
const toPending = (r: PendingRow): PendingItem => ({
  id: r.id,
  station: r.station,
  runId: r.run_id,
  ticketRef: r.ticket_ref,
  fromKind: r.from_kind,
  findings: r.findings,
  actions: r.actions,
  deadlineId: r.deadline_id,
  workspaceRule: r.workspace_rule,
  state: r.state,
  lastEvidence: r.last_evidence,
  version: r.version,
  createdAt: r.created_at.toISOString(),
})

const EDIT: Record<'clear' | 'reopen' | 'promote', { from: LedgerState; to: LedgerState }> = {
  clear: { from: 'open', to: 'cleared' },
  reopen: { from: 'cleared', to: 'open' },
  promote: { from: 'open', to: 'promoted' },
}

export class LedgerStore {
  constructor(private readonly pool: Pool) {}

  // ---------------------------------------------------------------- reads (Sources via PH, HAC)

  /** Never an empty ledger on error (07 S6): a failure is `failed core/store:io`. */
  async read(ledger: LedgerName, filter: LedgerFilter = {}): Promise<LedgerReadResult> {
    try {
      const { rows } = await this.pool.query<LedgerRow>(
        `select ${LEDGER_COLS} from ledger_entry
          where ledger = $1
            and ($2::text is null or key = $2)
            and ($3::text[] is null or key = any($3))
            and ($4::text is null or state = $4)
            and ($5::uuid is null or run_id = $5)
            and ($6::text is null or ticket_ref = $6)
          order by key`,
        [
          ledger,
          filter.key ?? null,
          filter.keys ?? null,
          filter.state ?? null,
          filter.runId ?? null,
          filter.ticketRef ?? null,
        ],
      )
      return { kind: 'content', entries: rows.map(toEntry) }
    } catch (err) {
      return { kind: 'failed', reason: 'core/store:io', error: errorMessage(err) }
    }
  }

  async readPending(sel: {
    station?: string
    runId?: string
    state?: PendingState
  }): Promise<PendingItem[]> {
    const { rows } = await this.pool.query<PendingRow>(
      `select * from pending_item
        where ($1::text is null or station = $1) and ($2::uuid is null or run_id = $2)
          and ($3::text is null or state = $3)
        order by created_at`,
      [sel.station ?? null, sel.runId ?? null, sel.state ?? null],
    )
    return rows.map(toPending)
  }

  /** Read view handed to Sources through PH CallerViews; ledgers are global names, so it is not station-scoped. */
  ledgerReadView(): {
    read: (ledger: LedgerName, filter?: LedgerFilter) => Promise<LedgerReadResult>
  } {
    return { read: (ledger, filter) => this.read(ledger, filter) }
  }

  // ---------------------------------------------------------------- InTxWriter (ENG only)

  async writeLedger(
    tx: Queryable,
    w: {
      ledger: LedgerName
      key: string
      payload: unknown
      schemaVersion: number
      expect: number | 'absent'
      writerStation: string
      writers: string[]
      effectIdemKey: string
      runId: string
      ticketRef?: string
      ownerStation?: string // defaults to the first declared writer
    },
  ): Promise<LedgerWriteResult> {
    if (!w.writers.includes(w.writerStation))
      throw new LedgerWriterRefused(w.ledger, w.writerStation)
    const cur = await this.lockEntry(tx, w.ledger, w.key)
    if (w.expect === 'absent') {
      if (cur) return { outcome: 'version-mismatch', current: cur }
      await tx.query(
        `insert into ledger_entry (ledger, owner_station, key, version, state, payload, schema_version,
                                   written_by_station, run_id, ticket_ref, effect_idem_key)
         values ($1, $2, $3, 1, 'open', $4, $5, $6, $7, $8, $9)`,
        [
          w.ledger,
          w.ownerStation ?? w.writers[0],
          w.key,
          JSON.stringify(w.payload),
          w.schemaVersion,
          w.writerStation,
          w.runId,
          w.ticketRef ?? null,
          w.effectIdemKey,
        ],
      )
      return { outcome: 'written', version: 1 }
    }
    if (!cur || cur.version !== w.expect) return { outcome: 'version-mismatch', current: cur }
    await tx.query(
      `update ledger_entry set version = version + 1, payload = $3, schema_version = $4, written_by_station = $5,
              run_id = $6, ticket_ref = coalesce($7, ticket_ref), effect_idem_key = $8, updated_at = now()
        where ledger = $1 and key = $2`,
      [
        w.ledger,
        w.key,
        JSON.stringify(w.payload),
        w.schemaVersion,
        w.writerStation,
        w.runId,
        w.ticketRef ?? null,
        w.effectIdemKey,
      ],
    )
    return { outcome: 'written', version: cur.version + 1 }
  }

  private async lockEntry(tx: Queryable, ledger: string, key: string): Promise<LedgerEntry | null> {
    const { rows } = await tx.query<LedgerRow>(
      `select ${LEDGER_COLS} from ledger_entry where ledger = $1 and key = $2 for update`,
      [ledger, key],
    )
    return rows[0] ? toEntry(rows[0]) : null
  }

  async createPendingItem(tx: Queryable, p: NewPendingItem): Promise<{ id: string }> {
    const { rows } = await tx.query<{ id: string }>(
      `insert into pending_item (id, station, run_id, ticket_ref, from_kind, findings, actions, deadline_id,
                                 workspace_rule, state, version)
       values (coalesce($9::uuid, gen_random_uuid()), $1, $2, $3, $4, $5, $6, $7, $8, 'open', 1) returning id`,
      [
        p.station,
        p.runId,
        p.ticketRef ?? null,
        p.from.gate ? `gate:${p.from.gate}` : p.from.worker ? `worker:${p.from.worker}` : 'station',
        JSON.stringify(p.findings),
        JSON.stringify(p.actions),
        p.deadlineId ?? null,
        p.workspaceRule ?? null,
        p.id ?? null,
      ],
    )
    return rows[0]
  }

  /** open -> acting (external acts) | settled (internal only); anything else is a version-mismatch. */
  async actOnPendingItem(
    tx: Queryable,
    a: { id: string; action: string; expect: number; externalActs: boolean },
  ): Promise<'acting' | 'settled' | 'version-mismatch'> {
    const { rows } = await tx.query<{ state: PendingState; version: number; actions: string[] }>(
      `select state, version, actions from pending_item where id = $1 for update`,
      [a.id],
    )
    const item = rows[0]
    if (!item || item.state !== 'open' || item.version !== a.expect) return 'version-mismatch'
    if (!item.actions.includes(a.action))
      throw new Error(`pending item ${a.id} has no action ${a.action}`)
    const next = a.externalActs ? 'acting' : 'settled'
    await tx.query(
      `update pending_item set state = $2, version = version + 1,
              done_at = case when $2 = 'settled' then now() end where id = $1`,
      [a.id, next],
    )
    return next
  }

  async settlePendingItem(tx: Queryable, id: string): Promise<void> {
    await this.transition(tx, id, 'acting', `state = 'settled', done_at = now()`)
  }

  async reopenPendingItem(
    tx: Queryable,
    id: string,
    evidence: { effect: string; failureReason?: string; refusal?: string; lastError?: string },
  ): Promise<void> {
    await this.transition(tx, id, 'acting', `state = 'open', last_evidence = $2`, [
      JSON.stringify(evidence),
    ])
  }

  /** Deadline dispose (LA `dropPendingItem`): open -> disposed. */
  async disposePendingItem(tx: Queryable, id: string): Promise<void> {
    await this.transition(tx, id, 'open', `state = 'disposed', done_at = now()`)
  }

  private async transition(
    tx: Queryable,
    id: string,
    from: PendingState,
    set: string,
    extra: unknown[] = [],
  ): Promise<void> {
    const { rowCount } = await tx.query(
      `update pending_item set ${set}, version = version + 1 where id = $1 and state = '${from}'`,
      [id, ...extra],
    )
    if (!rowCount) throw new Error(`pending item ${id} is not ${from}`)
  }

  // ---------------------------------------------------------------- HumanEdits (HAC, in its tx)

  async editLedger(
    tx: Queryable,
    e: {
      ledger: LedgerName
      key: string
      action: 'clear' | 'reopen' | 'promote'
      expect: number
      decisionRecordId: string
    },
  ): Promise<'written' | 'version-mismatch'> {
    const cur = await this.lockEntry(tx, e.ledger, e.key)
    const step = EDIT[e.action]
    // A stale view (wrong version, or the entry already moved on) is a mismatch, never an error.
    if (!cur || cur.version !== e.expect || cur.state !== step.from) return 'version-mismatch'
    await tx.query(
      `update ledger_entry set state = $3, version = version + 1, decision_record_id = $4, updated_at = now(),
              cleared_at = case when $3 = 'open' then null else now() end
        where ledger = $1 and key = $2`,
      [e.ledger, e.key, step.to, e.decisionRecordId],
    )
    return 'written'
  }
}
