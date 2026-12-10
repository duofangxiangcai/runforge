import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../db/database.module'
import { seedPrompts } from './prompt-repository'
import type { PromptRepository } from './prompt-repository'
import type { EntryPoint, Locale, Prompt, PromptSource } from './prompt-shape'
import { runIdempotentDdl } from '../db/ddl'

// The `prompt` table as it comes back from Postgres (snake_case columns).
interface PromptRow {
  entry_point: string
  locale: string
  content: string
  updated_at: string
  updated_by: string
  source: string
}

function toPrompt(row: PromptRow): Prompt {
  return {
    entryPoint: row.entry_point as EntryPoint,
    locale: row.locale as Locale,
    content: row.content,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    source: row.source as PromptSource,
  }
}

// The Postgres binding of the `PromptRepository` port (DESIGN-0023 §Faces — "a repository over the
// `prompt` table on `core/db`"). It is the real-deployment counterpart to `InMemoryPromptRepository`:
// the same read-only `byEntryPoint` port, but the rows now live in the team Postgres (schema pinned
// by the pool's search_path), making the DB the source of truth instead of a boot-time seed.
//
// The port is intentionally synchronous (the pure lookup/fallback/cache logic above it never changes),
// so this repository keeps a full in-memory snapshot of the tiny, read-mostly `prompt` table and
// serves `byEntryPoint` from it. The snapshot is loaded once at bootstrap; an external edit to the
// table takes effect at the next restart (DESIGN-0023 §Risks, cache staleness).
@Injectable()
export class PostgresPromptRepository implements PromptRepository, OnApplicationBootstrap {
  private readonly logger = new Logger(PostgresPromptRepository.name)
  private snapshot: Prompt[] = []

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // Bring the `prompt` table into existence (idempotent DDL), seed the demo corpus on first run, then
  // load the snapshot — all before any face serves a lookup.
  async onApplicationBootstrap(): Promise<void> {
    await this.ensureTable()
    await this.seedIfEmpty()
    await this.loadSnapshot()
    this.logger.log(`Loaded ${this.snapshot.length} prompt rows from Postgres`)
  }

  byEntryPoint(entryPoint: string): readonly Prompt[] {
    return this.snapshot.filter((r) => r.entryPoint === entryPoint)
  }

  ruleCount(): number {
    return new Set(this.snapshot.map((r) => r.entryPoint)).size
  }

  // Read the whole table into the in-memory snapshot.
  private async loadSnapshot(): Promise<void> {
    const res = await this.pool.query<PromptRow>(
      'select entry_point, locale, content, updated_at, updated_by, source from prompt',
    )
    this.snapshot = res.rows.map(toPrompt)
  }

  private async ensureTable(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists prompt (
         entry_point text not null,
         locale      text not null,
         content     text not null,
         updated_at  text not null,
         updated_by  text not null,
         source      text not null,
         primary key (entry_point, locale)
       )`,
    )
  }

  // Populate the demo corpus only when the table is empty. `on conflict do nothing` keeps it
  // idempotent across restarts and never clobbers an external edit to an existing (entry_point, locale).
  private async seedIfEmpty(): Promise<void> {
    const { rows } = await this.pool.query<{ n: number }>('select count(*)::int as n from prompt')
    if (Number(rows[0].n) > 0) {
      return
    }
    for (const p of seedPrompts()) {
      await this.pool.query(
        `insert into prompt (entry_point, locale, content, updated_at, updated_by, source)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (entry_point, locale) do nothing`,
        [p.entryPoint, p.locale, p.content, p.updatedAt, p.updatedBy, p.source],
      )
    }
  }
}
