import { DatabaseError } from 'pg'
import type { Pool, PoolClient } from 'pg'
import { sha256Hex } from '../util/sha256'

// Which file creates which table: docs/schema-index.md. There is no migration framework, so that
// index is the only list of the schema; schema-index.spec.ts keeps it in step with the source.

// Postgres codes raised when two connections run the SAME `... if not exists` DDL at the same time.
// `if not exists` only skips objects that exist when the statement starts, so the check and the
// catalog insert are not atomic: the loser of the race gets a hard error instead of a no-op.
// - 23505 unique_violation, e.g. `duplicate key value violates unique constraint
//   "pg_class_relname_nsp_index"` — the classic outcome for concurrent CREATE [UNIQUE] INDEX.
// - 42P07 duplicate_table (relation already exists), 42710 duplicate_object (constraint, type).
// - 42701 duplicate_column, the same race for `alter table ... add column if not exists`.
const CONCURRENT_DDL_CODES = new Set(['23505', '42P07', '42710', '42701'])

// 23505 is ALSO how Postgres reports a `create unique index` that the DATA refuses:
//   ERROR:  could not create unique index "users_email_lower"
//   DETAIL: Key (lower(email))=(a@b) is duplicated.
// That is not a race, it is the index failing to exist, and swallowing it would retire the
// constraint the calling code documents as database-enforced while the bootstrap reports success.
// The catalog race says `duplicate key value violates unique constraint "pg_..."`; the data conflict
// says `could not create unique index`, so the two are told apart by the message Postgres prints.
const INDEX_REFUSED_BY_DATA = /could not create unique index/i

// Anything that can run a statement: the pool itself, or a client checked out to keep the statement
// on one connection (`create extension` / `create schema` in pgvector-kb-store run on a client
// because the same connection then pins the search_path). NOT for use inside an open transaction: a
// swallowed error leaves the transaction aborted, and every statement after it fails with 25P02
// while the reason has just been suppressed.
export type DdlRunner = Pick<Pool | PoolClient, 'query'>

export function isConcurrentDdlRace(error: unknown): boolean {
  return (
    error instanceof DatabaseError &&
    error.code !== undefined &&
    CONCURRENT_DDL_CODES.has(error.code) &&
    !INDEX_REFUSED_BY_DATA.test(error.message)
  )
}

// Boot-time DDL gate. Every ensureTables() re-ran its ~160 `if not exists` statements on every boot
// and each ALTER/CREATE INDEX still takes a lock. A gated pool keeps a registry table
// (`schema_ddl_applied`, one row per statement fingerprint = sha256 of the statement text, in the
// pinned app schema) and skips a statement whose fingerprint is recorded. A changed statement has a
// new fingerprint, so it runs and is recorded; a statement that throws is never recorded. The
// registry is only append-only, so rolling back to an older image finds its old fingerprints present
// (skip) or absent (run once, harmless because every statement is idempotent).
// Only pools passed to enableDdlGate are gated (DatabaseModule); mocks and test-harness pools run
// every statement as before. Two instances booting at once both run the DDL (already race tolerant)
// and both record with `on conflict do nothing`.
// Staleness: a table dropped by hand is not recreated while its fingerprint is recorded; set
// SCHEMA_DDL_ALWAYS=1 for one boot to force every statement again (it still records them).
interface DdlGate {
  applied: Set<string>
}
const gates = new WeakMap<object, Promise<DdlGate | null>>()

const fingerprint = (sql: string): string => sha256Hex(sql)

export async function enableDdlGate(pool: Pool, force = false): Promise<void> {
  const load = async (): Promise<DdlGate | null> => {
    try {
      await runPlain(
        pool,
        'create table if not exists schema_ddl_applied (fingerprint text primary key, applied_at timestamptz not null default now())',
      )
      if (force) return { applied: new Set() }
      const rows = await pool.query<{ fingerprint: string }>(
        'select fingerprint from schema_ddl_applied',
      )
      return { applied: new Set(rows.rows.map((r) => r.fingerprint)) }
    } catch {
      return null // fail open: the registry is an optimisation, never a reason to refuse to boot
    }
  }
  gates.set(pool, load())
  await gates.get(pool)
}

async function runPlain(runner: DdlRunner, sql: string): Promise<void> {
  try {
    await runner.query(sql)
  } catch (error) {
    if (!isConcurrentDdlRace(error)) {
      throw error
    }
  }
}

// Runs DDL that is idempotent BY INTENT (`create table/index if not exists`) and tolerates losing
// the catalog race against another connection running the same statement. The object exists either
// way once this resolves, which is the whole contract of an `ensureTables()`.
//
// Deliberately narrow: only the catalog-collision codes are swallowed, so a syntax error, a
// permission problem or a unique index the data refuses still fails the bootstrap.
export async function runIdempotentDdl(runner: DdlRunner, sql: string): Promise<void> {
  const gate = await gates.get(runner)
  if (!gate) return runPlain(runner, sql)
  const key = fingerprint(sql)
  if (gate.applied.has(key)) return
  await runPlain(runner, sql)
  try {
    await runner.query(
      'insert into schema_ddl_applied (fingerprint) values ($1) on conflict do nothing',
      [key],
    )
    gate.applied.add(key)
  } catch {
    // not recorded: the statement simply runs again next boot
  }
}
