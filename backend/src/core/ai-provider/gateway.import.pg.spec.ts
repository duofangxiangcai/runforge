// The env import on Postgres (design R-76, I-01 import sentinel, E4-1-6): the real statements in one
// transaction, credentials only as AES-GCM ciphertext, nothing overwritten, a second run writes
// nothing, and the setting row the import creates keeps verification mode on.
import type { PoolClient } from 'pg'
import { SecretStore } from '../secrets/secret-store'
import { pgTestHarness } from '../testing/pg-test-harness'
import { fakeLock } from './__fixtures__/gateway-harness'
import { AiProviderCredentialStore } from './ai-provider-credential.store'
import { GatewayService, type GatewayDeps } from './gateway.service'
import type { EnvImportPlan } from './index'
import { PostgresAiProviderRepository } from './postgres-ai-provider.repository'
import { PostgresRouteRepository } from './routes'

const db = pgTestHarness({ schema: 'ai_gateway_import_spec' })
const KEY = 'SENTINEL-4d6f2a1e-8b3c-4f7a-9e0d-1c2b3a4d5e66'
const MASTER = Buffer.from('cd'.repeat(32), 'hex')

const plan: EnvImportPlan = {
  providers: [
    {
      id: 'bridge',
      displayName: 'bridge (imported)',
      providerType: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1/api/model-bridge/v1',
      authKind: 'bearer',
      toolsSupported: false,
      billing: 'free',
      models: [{ modelId: 'sonnet', displayName: 'sonnet', enabled: true }],
      defaultModelId: 'sonnet',
    },
  ],
  credentials: [{ providerId: 'bridge', value: KEY }],
  routes: [{ purposeId: 'group:backend-text', providerId: 'bridge', modelId: 'sonnet' }],
  report: [
    { purposeId: 'kb-answer', old: { providerId: 'bridge', baseUrlOrigin: '', model: 'sonnet' } },
    { purposeId: 'kb-agentic', old: null },
  ],
}

describe('GatewayService.applyImport on Postgres', () => {
  const started: GatewayService[] = []

  async function start(): Promise<GatewayService> {
    const transaction: GatewayDeps['transaction'] = async (fn) => {
      const client: PoolClient = await db.pool.connect()
      try {
        await client.query('begin')
        const out = await fn(client)
        await client.query('commit')
        return out
      } catch (e) {
        await client.query('rollback')
        throw e
      } finally {
        client.release()
      }
    }
    const g = new GatewayService({
      pool: db.pool,
      providers: new PostgresAiProviderRepository(db.pool),
      secrets: new SecretStore(),
      routes: new PostgresRouteRepository(db.pool),
      lock: fakeLock(),
      holder: 'pg-spec:1',
      tokenSecret: null,
      credentials: new AiProviderCredentialStore(db.pool, MASTER),
      transaction,
    })
    await g.onModuleInit()
    started.push(g)
    return g
  }

  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    await new PostgresAiProviderRepository(db.pool).onModuleInit()
    await new AiProviderCredentialStore(db.pool, MASTER).onModuleInit()
  })
  afterAll(async () => {
    for (const g of started) await g.onModuleDestroy()
    await db.teardown()
  })

  it('imports once, seals the key, keeps verification on, and no table holds the key', async () => {
    if (!db.ok) return
    const g = await start()
    const report = await g.applyImport(plan)
    expect(report.find((e) => e.purposeId === 'kb-answer')).toMatchObject({ equal: true })
    expect(report.find((e) => e.purposeId === 'kb-agentic')).toMatchObject({ equal: true })

    const setting = await db.pool.query(
      'select verification_mode, imported_at, import_report::text as r from ai_gateway_setting',
    )
    expect(setting.rows[0]).toMatchObject({ verification_mode: true })
    expect(setting.rows[0].imported_at).not.toBeNull()

    // K14: every text/jsonb/bytea column of the tables the import writes, as text.
    const dump: string[] = []
    for (const t of [
      'ai_provider',
      'ai_provider_model',
      'ai_provider_credential',
      'ai_purpose_route',
      'ai_gateway_setting',
    ]) {
      const rows = await db.pool.query(`select * from ${t}`)
      dump.push(
        JSON.stringify(rows.rows, (_, v) => (Buffer.isBuffer(v) ? v.toString('latin1') : v)),
      )
    }
    expect(dump.join('\n')).not.toContain(KEY)
    const cred = await db.pool.query('select auth_ref from ai_provider_credential')
    expect(cred.rows).toEqual([{ auth_ref: 'aiprovider/bridge' }])

    // Idempotent: a second run (here a re-initialised instance) writes nothing new.
    const again = await start()
    expect(await again.applyImport(plan)).toEqual(report)
    const routes = await db.pool.query('select count(*)::int as n from ai_purpose_route')
    expect(routes.rows[0].n).toBe(1)
  })
})
