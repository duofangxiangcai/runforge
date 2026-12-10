// I-17 pg variant: a 402 block written by one gateway instance is read back by the next one on the
// same tables (module re-init), and the real ledger SQL books the call and the refusal.
import { SecretStore } from '../secrets/secret-store'
import { pgTestHarness } from '../testing/pg-test-harness'
import { startMockUpstream, type MockUpstream } from '../testing/mock-upstream'
import { fakeLock, provider } from './__fixtures__/gateway-harness'
import { GatewayService } from './gateway.service'
import { PostgresAiProviderRepository } from './postgres-ai-provider.repository'
import { PostgresRouteRepository } from './routes'

const db = pgTestHarness({ schema: 'ai_gateway_service_spec' })
const KEY = 'sk-pg-spec-0123456789abcdef'
const input = { system: 'You answer.', userText: 'Say done.' }

describe('GatewayService on Postgres', () => {
  let mock: MockUpstream
  const started: GatewayService[] = []
  const secrets = new SecretStore()

  async function start(): Promise<GatewayService> {
    const g = new GatewayService({
      pool: db.pool,
      providers: new PostgresAiProviderRepository(db.pool),
      secrets,
      routes: new PostgresRouteRepository(db.pool),
      lock: fakeLock(),
      holder: 'pg-spec:1',
      tokenSecret: null,
    })
    await g.onModuleInit()
    started.push(g)
    return g
  }

  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    await new PostgresAiProviderRepository(db.pool).onModuleInit()
    mock = await startMockUpstream({ key: KEY })
  })
  afterAll(async () => {
    for (const g of started) await g.onModuleDestroy()
    await mock?.close()
    await db.teardown()
  })

  it('I-17: a 402 blocks the provider across a module re-init; nothing else reaches the mock', async () => {
    if (!db.ok) return
    const p = provider('a', `${mock.url}/v1`)
    await new PostgresAiProviderRepository(db.pool).upsert(p)
    secrets.provide(p.authRef, { kind: 'bearer', value: KEY })
    await new PostgresRouteRepository(db.pool).upsert(
      {
        purposeId: 'textgen:relay',
        providerId: 'a',
        modelId: 'm1',
        prevProviderId: null,
        prevModelId: null,
        imported: false,
      },
      'spec',
    )
    const g = await start()
    await mock.mode('status-402')
    await expect(
      g.text({ purpose: 'textgen:relay' }, input, { maxTokens: 64 }),
    ).rejects.toMatchObject({
      code: 'upstream-exhausted',
    })
    await g.onModuleDestroy() // waits for the settle and block writes

    const again = await start()
    await mock.mode('ok')
    await expect(again.text({ purpose: 'textgen:relay' }, input)).rejects.toMatchObject({
      code: 'upstream-exhausted',
    })
    expect(mock.requests).toHaveLength(1)
    const rows = await db.pool.query<{ outcome: string; reason: string; detail: string | null }>(
      'select outcome, reason, detail from ai_call order by started_at',
    )
    expect(rows.rows).toMatchObject([
      { outcome: 'error', reason: 'status-402' },
      { outcome: 'refused', reason: 'upstream-exhausted' },
    ])
    expect(rows.rows[0].detail).toContain('forwarded max_tokens 64')
    const blocked = await db.pool.query(
      'select blocked_reason, blocked_at from ai_provider where id = $1',
      ['a'],
    )
    expect(blocked.rows[0].blocked_reason).toBe('upstream-exhausted')
    expect(blocked.rows[0].blocked_at).not.toBeNull()
  })
})
