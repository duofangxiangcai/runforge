import { Inject, Injectable } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import type { DdlRunner } from '../../core/db/ddl'

// Timestamptz read from Postgres. Leases, heartbeats, Deadlines and Budgets compare these only,
// never the process clock (design §2.1, EXT §2.1 Clock).
export type DbTime = string & { __brand: 'DbTime' }

export type Queryable = Pick<DdlRunner, 'query'>

export const CLOCK = Symbol('CLOCK')

export interface Clock {
  // Inside a transaction: transaction time (`now()`), so every row the transaction writes agrees.
  // Outside: wall time at the server (`clock_timestamp()`).
  now(tx?: Queryable): Promise<DbTime>
  addSeconds(t: DbTime, s: number): DbTime
}

export function addSeconds(t: DbTime, s: number): DbTime {
  return new Date(Date.parse(t) + s * 1000).toISOString() as DbTime
}

@Injectable()
export class DbClock implements Clock {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async now(tx?: Queryable): Promise<DbTime> {
    const sql = tx
      ? `select to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t`
      : `select to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t`
    const res = await (tx ?? this.pool).query<{ t: string }>(sql)
    return res.rows[0].t as DbTime
  }

  addSeconds(t: DbTime, s: number): DbTime {
    return addSeconds(t, s)
  }
}
