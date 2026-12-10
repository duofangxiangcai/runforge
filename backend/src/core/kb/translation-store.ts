import { Inject, Injectable } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../db/database.module'
import { runIdempotentDdl } from '../db/ddl'

// The translation cache (spec 2026-06-10-kb-ai-translation-cache §2): one Postgres row per
// (document, target language), overwritten when the source changes. Row count is structurally
// bounded at docs × languages — no LRU, no eviction, no process memory. `content_hash` is the
// staleness key, compared against the document's existing skip-unchanged hash on every read.

export type TargetLang = 'de' | 'zh'

export interface TranslationRow {
  docId: string
  lang: TargetLang
  contentHash: string
  body: string
  model: string
  createdAt: string
}

@Injectable()
export class PostgresTranslationStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async ensureTable(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `CREATE TABLE IF NOT EXISTS kb_translation (
      doc_id       text NOT NULL,
      lang         text NOT NULL,
      content_hash text NOT NULL,
      body         text NOT NULL,
      model        text NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (doc_id, lang)
    )`,
    )
  }

  async get(docId: string, lang: TargetLang): Promise<TranslationRow | null> {
    const res = await this.pool.query(
      'SELECT doc_id, lang, content_hash, body, model, created_at FROM kb_translation WHERE doc_id = $1 AND lang = $2',
      [docId, lang],
    )
    const row = res.rows[0] as
      | {
          doc_id: string
          lang: TargetLang
          content_hash: string
          body: string
          model: string
          created_at: Date
        }
      | undefined
    if (!row) {
      return null
    }
    return {
      docId: row.doc_id,
      lang: row.lang,
      contentHash: row.content_hash,
      body: row.body,
      model: row.model,
      createdAt: new Date(row.created_at).toISOString(),
    }
  }

  async upsert(row: Omit<TranslationRow, 'createdAt'>): Promise<void> {
    await this.pool.query(
      `INSERT INTO kb_translation (doc_id, lang, content_hash, body, model)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (doc_id, lang) DO UPDATE
         SET content_hash = EXCLUDED.content_hash, body = EXCLUDED.body,
             model = EXCLUDED.model, created_at = now()`,
      [row.docId, row.lang, row.contentHash, row.body, row.model],
    )
  }

  // Hygiene on tombstone (spec §2): orphan rows would never be served, but don't keep them.
  async deleteForDoc(docId: string): Promise<void> {
    await this.pool.query('DELETE FROM kb_translation WHERE doc_id = $1', [docId])
  }
}
