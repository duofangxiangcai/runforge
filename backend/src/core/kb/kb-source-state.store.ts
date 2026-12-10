import { Inject, Injectable } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../db/database.module'
import { runIdempotentDdl } from '../db/ddl'

// Persists each SourceReader's fingerprint state (spec 2026-07-07-kb-permissions-phase2-3 §2/§8) so a
// restart can restore "what did I last see" instead of forcing a full re-list of every configured
// source. One row per source; `save` always overwrites the full current state.
export interface SourceStateRow {
  source: string
  contentFingerprint: string
  aclFingerprint: string
  lastSyncedAt: string | null
}

@Injectable()
export class KbSourceStateStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async ensureTable(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `CREATE TABLE IF NOT EXISTS kb_source_state (
      source               text PRIMARY KEY,
      content_fingerprint  text NOT NULL DEFAULT '',
      acl_fingerprint      text NOT NULL DEFAULT '',
      last_synced_at       timestamptz
    )`,
    )
  }

  async load(source: string): Promise<SourceStateRow | null> {
    const res = await this.pool.query(
      'SELECT source, content_fingerprint, acl_fingerprint, last_synced_at FROM kb_source_state WHERE source = $1',
      [source],
    )
    const row = res.rows[0] as
      | {
          source: string
          content_fingerprint: string
          acl_fingerprint: string
          last_synced_at: Date | null
        }
      | undefined
    if (!row) {
      return null
    }
    return {
      source: row.source,
      contentFingerprint: row.content_fingerprint,
      aclFingerprint: row.acl_fingerprint,
      lastSyncedAt: row.last_synced_at ? new Date(row.last_synced_at).toISOString() : null,
    }
  }

  async save(row: SourceStateRow): Promise<void> {
    await this.pool.query(
      `INSERT INTO kb_source_state (source, content_fingerprint, acl_fingerprint, last_synced_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (source) DO UPDATE
         SET content_fingerprint = EXCLUDED.content_fingerprint,
             acl_fingerprint = EXCLUDED.acl_fingerprint,
             last_synced_at = EXCLUDED.last_synced_at`,
      [row.source, row.contentFingerprint, row.aclFingerprint, row.lastSyncedAt],
    )
  }
}
