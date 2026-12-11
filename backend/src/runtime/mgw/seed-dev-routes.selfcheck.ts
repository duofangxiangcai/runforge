// seed-dev-routes selfcheck. Run from backend/ with required env/DB:
//   set -a && . ./.env && set +a && npx ts-node --transpile-only src/runtime/mgw/seed-dev-routes.selfcheck.ts
// Works in a throwaway schema (sc_*), dropped at the end.
import { strict as assert } from 'node:assert'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { load } from 'js-yaml'
import { Pool } from 'pg'
import {
  DEV_ROUTES,
  E2E_AUTHOR,
  E2E_REVIEWER,
  OPENROUTER_REF,
  REVIEWER,
  seedDevRoutes,
} from './seed-dev-routes'

async function main(): Promise<void> {
  const schema = `sc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    options: `-c search_path=${schema}`,
  })
  const count = async (sql: string, p: unknown[] = []): Promise<number> =>
    Number((await pool.query(sql, p)).rows[0].n)
  try {
    await pool.query(`create schema "${schema}"`)
    const saved = process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_API_KEY

    // 1. no credential: every route seeded disabled, nothing stored
    const r1 = await seedDevRoutes(pool, {})
    assert.equal(r1.enabled.length, 0)
    assert.equal(r1.disabled.length, DEV_ROUTES.length)
    assert.equal(await count(`select count(*) n from provider_route where enabled`), 0)

    // 2. every purpose AGT's registry names has a route; the reviewer route is independent of every author model
    const reg = load(readFileSync(resolve(process.cwd(), 'agents/registry.yaml'), 'utf8')) as {
      tierTable: Array<{ tier: string; model: string }>
      agents: Array<{ purposes?: string[] }>
    }
    for (const p of new Set(reg.agents.flatMap((a) => a.purposes ?? []))) {
      assert.ok(
        (await count(`select count(*) n from purpose_route where purpose = $1`, [p])) >= 1,
        `purpose ${p} has a route`,
      )
    }
    for (const t of reg.tierTable) {
      assert.ok(
        (await count(`select count(*) n from purpose_route where model = $1`, [t.model])) >= 1,
        `tier model ${t.model} is routed`,
      )
    }
    const panel = (
      await pool.query(
        `select r.model from purpose_route pr join provider_route r on r.id = pr.route_id where pr.purpose = 'panel-review'`,
      )
    ).rows
    assert.equal(
      panel.length,
      1,
      'panel-review resolves to exactly one route (reviewer rows carry no model)',
    )
    // registry.yaml makes the reviewer model the opencode `standard` tier on purpose (no
    // opencode-go key); the panel judges spec/plan/code written on flash/strong, and MGW refuses a same-model
    // review per call (reviewOf). So: the reviewer route is no flash/strong author model (K-118).
    assert.ok(
      !reg.tierTable.some((t) => t.tier !== 'standard' && t.model === panel[0].model),
      'the reviewer route is no author model (K-118)',
    )
    assert.ok(
      (await count(
        `select count(*) n from purpose_route where purpose = 'attempt-agent:opencode' and model = $1`,
        ['xiaomi/mimo-v2.6-flash'],
      )) === 1,
      'standard-tier opencode authors are routed',
    )
    const single = await pool.query(
      `select purpose from purpose_route group by purpose having count(*) > 1 and purpose not like 'attempt-agent:%' and purpose not like 'inner-review%'`,
    )
    assert.deepEqual(single.rows, [], 'text purposes resolve with no model: exactly one row each')

    // 3. idempotent
    const before = await count(`select count(*) n from purpose_route`)
    await seedDevRoutes(pool, {})
    assert.equal(await count(`select count(*) n from purpose_route`), before)
    assert.equal(await count(`select count(*) n from provider_route`), DEV_ROUTES.length + 2) // + the two e2e stub routes, disabled

    // 4. with the key and a master key: sealed under the authRef, the OpenRouter routes enabled, the value never in clear
    const key = `sk-or-selfcheck-${randomUUID()}`
    const r2 = await seedDevRoutes(pool, {
      openrouterKey: key,
      masterKeyHex: randomBytes(32).toString('hex'),
      credentialPool: pool,
    })
    assert.equal(r2.credentialStored, true)
    assert.ok(
      r2.enabled.includes(REVIEWER) && r2.enabled.includes('openrouter:deepseek-v4.1-flash'),
    )
    assert.ok(r2.disabled.some((d) => d.route === 'anthropic:claude-sonnet'))
    const row = (
      await pool.query(
        `select auth_ref, ciphertext from ai_provider_credential where provider_id = 'openrouter'`,
      )
    ).rows[0]
    assert.equal(row.auth_ref, OPENROUTER_REF)
    assert.ok(
      !Buffer.from(row.ciphertext).toString('utf8').includes(key),
      'the credential is stored sealed',
    )

    // 5. e2e stub on: every purpose_route row on a stub route, reviewer rows on the reviewer route; off again: back
    const master = randomBytes(32).toString('hex')
    const r3 = await seedDevRoutes(pool, {
      openrouterKey: key,
      masterKeyHex: master,
      credentialPool: pool,
      e2e: true,
    })
    assert.equal(r3.e2e, true)
    assert.equal(
      await count(`select count(*) n from purpose_route where route_id not like 'e2e-stub:%'`),
      0,
    )
    assert.equal(
      await count(
        `select count(*) n from purpose_route where purpose = 'panel-review' and route_id = $1`,
        [E2E_REVIEWER],
      ),
      1,
    )
    assert.ok(
      (await count(
        `select count(*) n from purpose_route where purpose = 'attempt-agent:opencode' and route_id = $1`,
        [E2E_AUTHOR],
      )) >= 1,
    )
    assert.equal(
      await count(`select count(*) n from provider_route where id like 'e2e-stub:%' and enabled`),
      2,
    )
    assert.equal(
      await count(
        `select count(*) n from ai_provider_credential where auth_ref = 'aiprovider/e2e-stub'`,
      ),
      1,
    )
    await seedDevRoutes(pool, { openrouterKey: key, masterKeyHex: master, credentialPool: pool })
    assert.equal(
      await count(`select count(*) n from purpose_route where route_id like 'e2e-stub:%'`),
      0,
    )
    assert.equal(
      await count(`select count(*) n from provider_route where id like 'e2e-stub:%' and enabled`),
      0,
    )
    if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved
    console.log('seed-dev-routes selfcheck OK')
  } finally {
    await pool.query(`drop schema if exists "${schema}" cascade`).catch(() => undefined)
    await pool.end()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
