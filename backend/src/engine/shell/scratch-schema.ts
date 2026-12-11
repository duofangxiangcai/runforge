// Selfcheck scaffolding (not used by the app): a throw-away Postgres schema and the shared skip rule.
// Import it from the selfcheck directly ('engine/shell/scratch-schema'), not through index.ts.
import { randomUUID } from 'node:crypto'
import { Pool, type PoolConfig } from 'pg'

/** Dev Postgres from the env (backend/.env names or the container's POSTGRES_* names). */
export function selfcheckDbConfig(): PoolConfig {
  const env = process.env
  return {
    host: env.DB_HOST ?? '127.0.0.1',
    port: Number(env.DB_PORT ?? 15433),
    user: env.POSTGRES_USER ?? env.DB_USER,
    password: env.POSTGRES_PASSWORD ?? env.DB_PASSWORD,
    database: env.POSTGRES_DB ?? env.DB_NAME,
  }
}

/**
 * Runs `fn` with a pool whose search_path is a fresh schema `sc_<12 hex>` (no `public` fallback).
 * The schema is dropped afterwards, whatever happens after it was created.
 */
export async function withScratchSchema<T>(
  fn: (pool: Pool, schema: string) => Promise<T>,
  opts: { max?: number } = {},
): Promise<T> {
  const conn = selfcheckDbConfig()
  const schema = `sc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const admin = new Pool({ ...conn, max: 1 })
  try {
    await admin.query(`create schema ${schema}`)
    const pool = new Pool({ ...conn, max: opts.max ?? 6, options: `-c search_path=${schema}` })
    try {
      return await fn(pool, schema)
    } finally {
      await pool.end()
    }
  } finally {
    await admin
      .query(`drop schema if exists ${schema} cascade`)
      .catch((err) => console.error(`drop ${schema} failed:`, err))
    await admin.end()
  }
}

const skipped: string[] = []

/**
 * A part could not run for lack of a resource (DB, root, ...). Prints `SKIPPED: <reason>` when the
 * process exits; with SELFCHECK_REQUIRE_DB=1 the missing resource is a failure instead.
 */
export function skipPart(reason: string): void {
  if (process.env.SELFCHECK_REQUIRE_DB === '1')
    throw new Error(`SELFCHECK_REQUIRE_DB=1 but a part cannot run: ${reason}`)
  if (!skipped.length)
    process.on('exit', () => skipped.forEach((r) => console.log(`SKIPPED: ${r}`)))
  skipped.push(reason)
}
