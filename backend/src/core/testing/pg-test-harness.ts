import { Pool, type PoolConfig } from 'pg'

// Test-only scaffolding for the Postgres-backed specs. Roughly forty specs used to carry their own
// copy of the same block: read WORKFLOW_PG_*, probe the database, create a private schema, pin
// `search_path`, drop the schema again, and decide between "skip" and "fail" by WORKFLOW_PG_REQUIRED.
// The copies had drifted (different probes, a few that never dropped their schema, two skip
// idioms), so this is the one place that block now lives.
//
// Skip semantics, unchanged from the handwritten copies: when the database is unreachable the suite
// logs one `SKIP: workflow Postgres unreachable` warning (the line `jest-db-skip-reporter.js`
// collects) and every test returns early on `!db.ok`; when WORKFLOW_PG_REQUIRED=1 (CI) the same
// condition throws instead, because a quiet skip would false-green the coverage gate.
//
// Never import this from production code.

export const PG_REQUIRED = process.env.WORKFLOW_PG_REQUIRED === '1'

export const SKIP_MESSAGE = 'SKIP: workflow Postgres unreachable'

/** The connection the pg specs share, read from the same WORKFLOW_PG_* variables as before. */
export function pgTestConfig(): PoolConfig {
  return {
    host: process.env.WORKFLOW_PG_HOST ?? 'localhost',
    port: Number(process.env.WORKFLOW_PG_PORT ?? 5432),
    user: process.env.WORKFLOW_PG_USER ?? 'postgres',
    password: process.env.WORKFLOW_PG_PASSWORD ?? 'postgres',
    database: process.env.WORKFLOW_PG_DB ?? 'workbench_workflow_test',
  }
}

/**
 * For suites without an early-return idiom (a shared contract run inside one `describe`): the whole
 * block is skipped locally and runs in CI, where WORKFLOW_PG_REQUIRED=1 guarantees a database.
 */
export const describeDb = PG_REQUIRED ? describe : describe.skip

export interface PgTestHarnessOptions {
  /** Private schema for this suite. Omit for a suite that only needs the connection (no DDL). */
  schema?: string
  /** Overrides, for the harness's own spec. */
  config?: PoolConfig
  required?: boolean
}

export interface PgTestHarness {
  /** True once `setup()` reached the database. Every test starts with `if (!db.ok) return`. */
  readonly ok: boolean
  /** The pooled connection, pinned to the suite's schema. Throws before `setup()` or when skipped. */
  readonly pool: Pool
  readonly schema: string | undefined
  /** Call from `beforeAll`. Creates the schema fresh (dropping a leftover one) and opens the pool. */
  setup(): Promise<void>
  /** Call from `afterAll`. Drops the schema and ends the pool; a no-op when the suite was skipped. */
  teardown(): Promise<void>
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/
// setup() and teardown() run `drop schema ... cascade` against a database that several developers and
// CI share, so only a name that is visibly spec-private may be dropped.
const SPEC_PRIVATE_SUFFIX = /_(spec|test)$/

export function pgTestHarness(options: PgTestHarnessOptions = {}): PgTestHarness {
  const { schema } = options
  if (schema !== undefined && !SCHEMA_NAME.test(schema)) {
    throw new Error(
      `pgTestHarness: schema name ${JSON.stringify(schema)} is not a plain identifier`,
    )
  }
  if (schema !== undefined && (schema === 'public' || !SPEC_PRIVATE_SUFFIX.test(schema))) {
    throw new Error(
      `pgTestHarness: refusing schema ${JSON.stringify(schema)}; it is dropped with cascade, so the name must end in _spec or _test and must not be public`,
    )
  }
  const required = options.required ?? PG_REQUIRED
  let pool: Pool | undefined
  let ok = false

  return {
    get ok() {
      return ok
    },
    get pool() {
      if (!pool)
        throw new Error('pgTestHarness: no pool (setup() not called, or the suite skipped)')
      return pool
    },
    schema,
    async setup() {
      const config = options.config ?? pgTestConfig()
      // The schema is dropped, then created, never adopted: tables are built by `create table if not
      // exists` (no migration framework), so a schema left by an earlier run would hide a column added
      // to the DDL since. Cheap, because the schema is private to one spec file.
      //
      // A separate bootstrap pool: a pooled client resolves `search_path` when it connects, so the
      // suite's own pool must not exist before the schema does.
      const bootstrap = new Pool(config)
      try {
        await bootstrap.query('select 1')
        if (schema) {
          await bootstrap.query(`drop schema if exists ${schema} cascade`)
          await bootstrap.query(`create schema ${schema}`)
        }
        ok = true
      } catch (err) {
        if (required) {
          throw new Error(`WORKFLOW_PG_REQUIRED=1 but Postgres is unreachable: ${String(err)}`)
        }
        console.warn(SKIP_MESSAGE)
      } finally {
        await bootstrap.end()
      }
      if (!ok) return
      pool = new Pool(schema ? { ...config, options: `-c search_path=${schema}` } : config)
    },
    async teardown() {
      if (!pool) return
      try {
        if (schema) await pool.query(`drop schema if exists ${schema} cascade`)
      } finally {
        await pool.end()
        pool = undefined
        ok = false
      }
    },
  }
}
