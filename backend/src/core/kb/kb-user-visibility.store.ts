import { Inject, Injectable } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../db/database.module'
import { runIdempotentDdl } from '../db/ddl'

// The key used to be `(username, doc_id)`, and `source` is part of the identity of a row: two
// sources that report the same `(username, doc_id)` pair are two independent grants, and under the
// narrow key the second one was discarded by `ON CONFLICT DO NOTHING` and `loadAll(source)` could
// never return it. A fresh boot then restored a SMALLER grant set than the in-memory truth this
// table mirrors, which is an authorization loss rather than a stale read.
//
// Conditional rather than an unconditional drop/add: re-adding the constraint on every boot
// rebuilds the index, and this runs on every start. The new key is a superset of the old one, so no
// existing row can violate it. `to_regclass` returns NULL for a table that is not there, which
// yields no row and skips the block — harmless, though `ensureTable` has just created it.
const WIDEN_KEY_DDL = `DO $$
DECLARE
  pk_name text;
  pk_cols text[];
BEGIN
  SELECT con.conname, array_agg(att.attname ORDER BY att.attnum)
    INTO pk_name, pk_cols
    FROM pg_constraint con
    JOIN pg_attribute att
      ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
   WHERE con.conrelid = to_regclass('kb_user_visibility') AND con.contype = 'p'
   GROUP BY con.conname;
  IF pk_name IS NOT NULL AND NOT ('source' = ANY (pk_cols)) THEN
    EXECUTE format('ALTER TABLE kb_user_visibility DROP CONSTRAINT %I', pk_name);
    EXECUTE 'ALTER TABLE kb_user_visibility ADD CONSTRAINT kb_user_visibility_pkey
             PRIMARY KEY (username, doc_id, source)';
  END IF;
END
$$`

// Persists KbVisibilityService's materialized grants (spec §2/§3) for restart durability and audit.
// This is a mirror, not the source of truth — the in-memory KbVisibilityService always wins on a live
// process; this store only lets a fresh boot restore the last-known-good grants before the first
// refresh completes. `replaceForSource` mirrors KbVisibilityService.applyGrants's "replace, don't merge"
// semantics: a reader always reports its full current membership, never a diff.
@Injectable()
export class KbUserVisibilityStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async ensureTable(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `CREATE TABLE IF NOT EXISTS kb_user_visibility (
      username text NOT NULL,
      doc_id   text NOT NULL,
      source   text NOT NULL,
      PRIMARY KEY (username, doc_id, source)
    )`,
    )
    await runIdempotentDdl(this.pool, WIDEN_KEY_DDL)
    await runIdempotentDdl(
      this.pool,
      `CREATE INDEX IF NOT EXISTS kb_user_visibility_username_idx ON kb_user_visibility (username)`,
    )
  }

  // Best-effort mirror: this table self-heals on the next successful refresh, so a partial failure mid-
  // write is acceptable (no transaction) — consistent with the rest of this codebase's KB stores.
  async replaceForSource(
    source: string,
    rows: { username: string; docId: string }[],
  ): Promise<void> {
    await this.pool.query('DELETE FROM kb_user_visibility WHERE source = $1', [source])
    for (const row of rows) {
      await this.pool.query(
        `INSERT INTO kb_user_visibility (username, doc_id, source) VALUES ($1, $2, $3)
         ON CONFLICT (username, doc_id, source) DO NOTHING`,
        [row.username, row.docId, source],
      )
    }
  }

  async loadAll(source: string): Promise<{ username: string; docId: string }[]> {
    const res = await this.pool.query<{ username: string; doc_id: string }>(
      'SELECT username, doc_id FROM kb_user_visibility WHERE source = $1',
      [source],
    )
    return res.rows.map((r) => ({ username: r.username, docId: r.doc_id }))
  }
}
