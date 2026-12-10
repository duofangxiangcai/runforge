import { Inject, Injectable, OnApplicationBootstrap } from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { KnownHostStore } from './known-host-store'
import { runIdempotentDdl } from '../core/db/ddl'

// Postgres binding of `KnownHostStore` (DESIGN §3 `terminal_known_host`). Idempotent DDL at bootstrap;
// (owner, host) primary key; upsert on re-trust. Mirrors PostgresProfileStore. `created_at` is when
// the host was FIRST trusted: a re-trust replaces the key but keeps it. The proxy only trusts a host
// it has no key for, so a re-trust is a race between two first connects, not a refresh.
@Injectable()
export class PostgresKnownHostStore extends KnownHostStore implements OnApplicationBootstrap {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    super()
  }

  async onApplicationBootstrap(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists terminal_known_host (
         owner      text not null,
         host       text not null,
         key        text not null,
         created_at timestamptz not null,
         primary key (owner, host)
       )`,
    )
  }

  async get(owner: string, host: string): Promise<string | undefined> {
    const { rows } = await this.pool.query<{ key: string }>(
      `select key from terminal_known_host where owner = $1 and host = $2`,
      [owner, host],
    )
    return rows[0]?.key
  }

  async trust(owner: string, host: string, key: string, now: string): Promise<void> {
    await this.pool.query(
      `insert into terminal_known_host (owner, host, key, created_at) values ($1, $2, $3, $4)
       on conflict (owner, host) do update set key = excluded.key`,
      [owner, host, key, now],
    )
  }
}
