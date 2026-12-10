import { Logger } from '@nestjs/common'
import type { Pool } from 'pg'
import { runIdempotentDdl } from '../../db/ddl'
import type { NotificationPort } from '../../../notification/notification.port'
import {
  publishAbandonNotice,
  type AbandonNotice,
  type AbandonNoticeInput,
  type AbandonNoticePort,
} from './abandon-notice'

// The durable half of `AbandonNoticePort`, beside `InMemoryAbandonNotices` and behind the same
// token (WP-41.19): a notice that told a developer their draft expired has to survive the restart
// that may be what ended the run. Shaped like `pg-run-store.ts`: a jsonb document per run.
//
// Keyed by the RUN with `on conflict do update`, the in-memory store's `byRun.set`: a sweep that
// wrote the notice and failed to close the run writes it again on the next pass, and the inbox
// holds one entry. `username` is a column of its own because `inboxOf` filters on it.

const NOTICE_DDL = `CREATE TABLE IF NOT EXISTS doc_agent_abandon_notice (
  run      text PRIMARY KEY,
  username text NOT NULL,
  notice   jsonb NOT NULL
)`

const NOTICE_USER_INDEX = `CREATE INDEX IF NOT EXISTS doc_agent_abandon_notice_username_idx
  ON doc_agent_abandon_notice (username)`

export class PostgresAbandonNotices implements AbandonNoticePort {
  private readonly nowMs: () => number
  private readonly notifications?: NotificationPort
  private readonly logger = new Logger(PostgresAbandonNotices.name)

  constructor(
    private readonly pool: Pool,
    opts: { now?: () => number; notifications?: NotificationPort } = {},
  ) {
    this.nowMs = opts.now ?? (() => Date.now())
    this.notifications = opts.notifications
  }

  async ensureTables(): Promise<void> {
    await runIdempotentDdl(this.pool, NOTICE_DDL)
    await runIdempotentDdl(this.pool, NOTICE_USER_INDEX)
  }

  async notify(input: AbandonNoticeInput): Promise<AbandonNotice> {
    const written: AbandonNotice = { ...input, at: new Date(this.nowMs()).toISOString() }
    await this.pool.query(
      `INSERT INTO doc_agent_abandon_notice (run, username, notice) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (run) DO UPDATE SET username = EXCLUDED.username, notice = EXCLUDED.notice`,
      [written.run, written.username, JSON.stringify(written)],
    )
    if (this.notifications) {
      await publishAbandonNotice(this.notifications, written, this.logger)
    }
    return written
  }

  async inboxOf(username: string): Promise<AbandonNotice[]> {
    const res = await this.pool.query(
      `SELECT notice FROM doc_agent_abandon_notice WHERE username = $1
       ORDER BY notice->>'at'`,
      [username],
    )
    return res.rows.map((row) => (row as { notice: AbandonNotice }).notice)
  }
}
