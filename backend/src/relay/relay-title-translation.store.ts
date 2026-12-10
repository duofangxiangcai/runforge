import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { runIdempotentDdl } from '../core/db/ddl'
import type { TrilingualTitle } from '../core/kb/kb-shape'
import { errorMessage } from '../core/util/error-message'

export type { TrilingualTitle }

// Postgres cache of subject -> trilingual title (DESIGN 2026-06-10-2A §2.3). Keyed by sha256(subject)
// so repeated reads never re-hit the model. Local only — never touches ERPNext.
//
// Best-effort on purpose: a cache that is down must cost a model call, not the title. A failed read
// answers "miss" and a failed write is logged and skipped, so a DB hiccup cannot throw away a
// translation the model already produced or break the ticket list.
@Injectable()
export class RelayTitleTranslationStore implements OnApplicationBootstrap {
  private readonly logger = new Logger(RelayTitleTranslationStore.name)

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onApplicationBootstrap(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists relay_title_translation (
         subject_hash text primary key,
         de text not null,
         en text not null,
         zh text not null,
         model text,
         created_at timestamptz not null default now()
       )`,
    )
  }

  async get(hash: string): Promise<TrilingualTitle | null> {
    try {
      const { rows } = await this.pool.query<{ de: string; en: string; zh: string }>(
        `select de, en, zh from relay_title_translation where subject_hash = $1`,
        [hash],
      )
      return rows[0] ? { de: rows[0].de, en: rows[0].en, zh: rows[0].zh } : null
    } catch (err) {
      this.logger.warn(`Title cache read failed, treated as a miss: ${errorMessage(err)}`)
      return null
    }
  }

  // Many titles in one round trip, for the ticket list. Only the hits come back; a hash with no row is
  // simply absent from the map.
  async getMany(hashes: string[]): Promise<Map<string, TrilingualTitle>> {
    const out = new Map<string, TrilingualTitle>()
    if (hashes.length === 0) return out
    try {
      const { rows } = await this.pool.query<{
        subject_hash: string
        de: string
        en: string
        zh: string
      }>(
        `select subject_hash, de, en, zh from relay_title_translation where subject_hash = any($1)`,
        [hashes],
      )
      for (const r of rows) out.set(r.subject_hash, { de: r.de, en: r.en, zh: r.zh })
    } catch (err) {
      this.logger.warn(`Title cache read failed, treated as all misses: ${errorMessage(err)}`)
    }
    return out
  }

  async put(hash: string, title: TrilingualTitle, model: string): Promise<void> {
    try {
      await this.pool.query(
        `insert into relay_title_translation (subject_hash, de, en, zh, model)
         values ($1, $2, $3, $4, $5)
         on conflict (subject_hash) do update
           set de = excluded.de, en = excluded.en, zh = excluded.zh, model = excluded.model`,
        [hash, title.de, title.en, title.zh, model],
      )
    } catch (err) {
      this.logger.warn(`Title cache write failed and was skipped: ${errorMessage(err)}`)
    }
  }
}
