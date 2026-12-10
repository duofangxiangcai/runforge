// I-01 K14 on real Postgres: provider credentials are sentinels, the gateway books an ok call and a
// refusal, mints and renews attempt tokens and writes its setting; then every text, jsonb and bytea
// column of every table in the schema is dumped and grepped. No sentinel and no `aiw1.` may appear.
// `harness_attempt.claim_spec` is dumped by harness/attempt/attempt.repo.claim.pg.spec.ts (the
// module boundary keeps the harness out of this file).
import { randomBytes } from 'node:crypto'
import { SecretStore } from '../secrets/secret-store'
import { pgTestHarness } from '../testing/pg-test-harness'
import { startMockUpstream, type MockUpstream } from '../testing/mock-upstream'
import { fakeLock, provider, TOKEN_SECRET } from './__fixtures__/gateway-harness'
import { AiProviderCredentialStore } from './ai-provider-credential.store'
import { GatewayService } from './gateway.service'
import { PostgresAiProviderRepository } from './postgres-ai-provider.repository'
import { PostgresRouteRepository } from './routes'

const db = pgTestHarness({ schema: 'ai_gateway_sentinel_spec' })
const KEY = `SENTINEL-${crypto.randomUUID()}`
const input = { system: 'You answer.', userText: 'Say done.' }

describe('K14: no key and no token in any stored column', () => {
  let mock: MockUpstream
  let gateway: GatewayService | undefined

  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    mock = await startMockUpstream({ key: KEY })
  })
  afterAll(async () => {
    await gateway?.onModuleDestroy()
    await mock?.close()
    await db.teardown()
  })

  it('dumps every text/jsonb/bytea column after calls, refusals, grants and a setting write', async () => {
    if (!db.ok) return
    const repo = new PostgresAiProviderRepository(db.pool)
    await repo.onModuleInit()
    const p = provider('a', `${mock.url}/v1`)
    await repo.upsert(p)
    const credentials = new AiProviderCredentialStore(db.pool, randomBytes(32))
    await credentials.onModuleInit()
    await credentials.save('a', p.authRef, { kind: 'bearer', value: KEY })
    const secrets = new SecretStore()
    secrets.provide(p.authRef, { kind: 'bearer', value: KEY })
    const routes = new PostgresRouteRepository(db.pool)
    for (const purposeId of ['textgen:relay', 'attempt-agent:claude-code', 'inner-review'])
      await routes.upsert(
        {
          purposeId,
          providerId: 'a',
          modelId: 'm1',
          prevProviderId: null,
          prevModelId: null,
          imported: false,
        },
        'spec',
      )
    gateway = new GatewayService({
      pool: db.pool,
      providers: repo,
      secrets,
      routes,
      lock: fakeLock(),
      holder: 'pg-spec:1',
      tokenSecret: TOKEN_SECRET,
    })
    await gateway.onModuleInit()
    gateway.registerAttemptLiveness({ isLive: async () => true, running: async () => 1 })
    await gateway.setVerificationMode(false, 'spec')

    await gateway.text({ purpose: 'textgen:relay', ref: 'k14' }, input)
    await expect(gateway.text({ purpose: 'kb-answer', ref: 'k14' }, input)).rejects.toMatchObject({
      code: 'purpose-unassigned',
    })
    const access = gateway.grantAttempt(
      { attemptId: 9, purposes: ['attempt-agent:claude-code'], ttlMs: 60_000, reviewer: true },
      'http://backend:3002',
    )
    expect(access.token).toMatch(/^aiw1\./)
    expect(gateway.renewAttemptToken(access.token!, Date.now() + 120_000)).toMatch(/^aiw1\./)
    await gateway.onModuleDestroy() // settles the ledger writes
    gateway = undefined

    const columns = await db.pool.query<{ table_name: string; column_name: string }>(
      `select table_name, column_name from information_schema.columns
        where table_schema = current_schema()
          and data_type in ('text', 'character varying', 'jsonb', 'json', 'bytea')`,
    )
    const tables = new Set(columns.rows.map((c) => c.table_name))
    for (const t of ['ai_provider', 'ai_provider_credential', 'ai_call', 'ai_purpose_route'])
      expect(tables).toContain(t)
    let dumped = 0
    for (const { table_name, column_name } of columns.rows) {
      const table = `"${table_name}"`
      const rows = await db.pool.query<{ v: string | null }>(
        `select "${column_name}"::text as v from ${table}`,
      )
      for (const { v } of rows.rows) {
        if (v === null) continue
        dumped++
        expect({ table_name, column_name, hasKey: v.includes(KEY) }).toEqual({
          table_name,
          column_name,
          hasKey: false,
        })
        expect({ table_name, column_name, hasToken: v.includes('aiw1.') }).toEqual({
          table_name,
          column_name,
          hasToken: false,
        })
      }
    }
    expect(dumped).toBeGreaterThan(0)
    const calls = await db.pool.query('select 1 from ai_call')
    expect(calls.rows.length).toBeGreaterThanOrEqual(2)
  })
})
