import { Inject, Injectable, OnApplicationBootstrap } from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { CoverageSnapshot, CoverageSnapshotStore } from './coverage-snapshot'
import { runIdempotentDdl } from '../core/db/ddl'

// Postgres binding of `CoverageSnapshotStore`. One row per refresh (append-only history); the dashboard
// reads the most recent. The table shape matches what `ops/coverage-kpi/coverage_batch.py` writes
// directly when run standalone, so either path produces the same `coverage_snapshot` rows.
@Injectable()
export class PgCoverageSnapshotStore
  extends CoverageSnapshotStore
  implements OnApplicationBootstrap
{
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    super()
  }

  async onApplicationBootstrap(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists coverage_snapshot (
         id      bigserial primary key,
         as_of   timestamptz not null,
         data    jsonb not null
       )`,
    )
  }

  async latest(): Promise<CoverageSnapshot | null> {
    const { rows } = await this.pool.query<{ data: CoverageSnapshot }>(
      `select data from coverage_snapshot order by id desc limit 1`,
    )
    return rows[0]?.data ?? null
  }

  async save(snapshot: CoverageSnapshot): Promise<void> {
    await this.pool.query(`insert into coverage_snapshot (as_of, data) values ($1, $2)`, [
      snapshot.asOf,
      JSON.stringify(snapshot),
    ])
  }
}
