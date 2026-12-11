// Fresh-database selfcheck for the schema registry (needs Postgres). Run from backend/ with required env/DB:
//   cd backend && set -a && . ../infra/pg.env && set +a && \
//   DB_HOST=127.0.0.1 DB_PORT=15433 npx ts-node --transpile-only src/engine/shell/schema-fresh.selfcheck.ts
// Loads every file under src/ that calls registerSchema, then, each in its own throw-away schema:
//  1. all units in dependency order on an empty schema pass in one go, and a second full pass (ungated,
//     so every statement really runs again) is a no-op;
//  2. every unit's own closure (the unit plus its transitive dependsOn) passes on an empty schema, so a
//     missing dependsOn cannot hide behind registration order (the tie-break of the full pass).
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Pool } from 'pg'
import { applySchemas, registeredSchemas } from './schema-registry'

const SRC = join(__dirname, '..', '..')
const PREFIX = 'selfcheck_fresh'

function schemaFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : schemaFiles(path)
    if (
      !/\.ts$/.test(name) ||
      /\.(selfcheck|spec|d)\.ts$/.test(name) ||
      name === 'schema-registry.ts'
    )
      return []
    return /\bregisterSchema\(\{/.test(readFileSync(path, 'utf8')) ? [path] : []
  })
}

const pools: Pool[] = []
function poolFor(schema: string): Pool {
  const pool = new Pool({
    host: process.env.DB_HOST ?? '127.0.0.1',
    port: Number(process.env.DB_PORT ?? 15433),
    user: process.env.POSTGRES_USER ?? process.env.DB_USER,
    password: process.env.POSTGRES_PASSWORD ?? process.env.DB_PASSWORD,
    database: process.env.POSTGRES_DB ?? process.env.DB_NAME,
    max: 2,
    options: `-c search_path=${schema},public`, // same shape as the app's pinned search_path
  })
  pools.push(pool)
  return pool
}

async function inFreshSchema<T>(
  admin: Pool,
  schema: string,
  fn: (pool: Pool) => Promise<T>,
): Promise<T> {
  await admin.query(`drop schema if exists ${schema} cascade`)
  await admin.query(`create schema ${schema}`)
  const pool = poolFor(schema)
  try {
    return await fn(pool)
  } finally {
    await pool.end()
    await admin.query(`drop schema if exists ${schema} cascade`)
  }
}

async function main(): Promise<void> {
  for (const file of schemaFiles(SRC)) await import(file)
  const names = registeredSchemas().map((u) => u.name)
  assert.ok(names.length >= 33, `expected >= 33 registered units, found ${names.length}`)

  const admin = poolFor('public')
  try {
    await inFreshSchema(admin, `${PREFIX}_all`, async (pool) => {
      const applied = await applySchemas(pool)
      assert.equal(applied.length, names.length, 'every registered unit applies')
      assert.deepEqual(await applySchemas(pool), applied, 'second pass is idempotent')
    })
    const failures: string[] = []
    for (const name of names) {
      await inFreshSchema(admin, `${PREFIX}_unit`, async (pool) => {
        await applySchemas(pool, [name]).catch((e: Error) =>
          failures.push(`${name}: ${e.message.split('\n')[0]}`),
        )
      })
    }
    assert.deepEqual(
      failures,
      [],
      `units whose dependsOn closure does not apply alone:\n${failures.join('\n')}`,
    )
  } finally {
    await admin.end()
  }
  console.log(
    `schema-fresh selfcheck OK (${names.length} units: fresh pass, idempotent re-run, per-unit closure)`,
  )
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
