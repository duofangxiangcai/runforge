// The page statements of the gateway (Task 2.13) on real Postgres: the one-statement price
// replacement, the settings upsert, the call list and the state strip's ledger facts.
import { SecretStore } from '../secrets/secret-store'
import { pgTestHarness } from '../testing/pg-test-harness'
import { fakeLock, provider } from './__fixtures__/gateway-harness'
import { GatewayService } from './gateway.service'
import { PostgresAiProviderRepository } from './postgres-ai-provider.repository'
import { PostgresRouteRepository } from './routes'

const db = pgTestHarness({ schema: 'ai_gateway_admin_spec' })

describe('gateway page statements on Postgres', () => {
  let gateway: GatewayService

  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    const repo = new PostgresAiProviderRepository(db.pool)
    await repo.onModuleInit()
    await repo.upsert(
      provider('a', 'http://127.0.0.1:9/v1', {
        models: [
          { modelId: 'm1', displayName: 'm1', enabled: true },
          { modelId: 'm2', displayName: 'm2', enabled: true },
        ],
      }),
    )
    gateway = new GatewayService({
      pool: db.pool,
      providers: repo,
      secrets: new SecretStore(),
      routes: new PostgresRouteRepository(db.pool),
      lock: fakeLock(),
      holder: 'pg-spec:1',
      tokenSecret: null,
    })
    await gateway.onModuleInit()
  })
  afterAll(async () => {
    await gateway?.onModuleDestroy()
    await db.teardown()
  })

  it('setPrices replaces the provider prices in one statement; left-out models lose theirs', async () => {
    if (!db.ok) return
    await gateway.setPrices('a', [
      { modelId: 'm1', inPerM: 3, outPerM: 15, cachedPerM: 0.3 },
      { modelId: 'm2', inPerM: 1, outPerM: 2 },
    ])
    expect(await gateway.priceList('a')).toEqual([
      { modelId: 'm1', inPerM: 3, outPerM: 15, cachedPerM: 0.3 },
      { modelId: 'm2', inPerM: 1, outPerM: 2 },
    ])
    await gateway.setPrices('a', [{ modelId: 'm2', inPerM: 4, outPerM: 5 }])
    expect(await gateway.priceList('a')).toEqual([{ modelId: 'm2', inPerM: 4, outPerM: 5 }])
    await gateway.setPrices('a', [])
    expect(await gateway.priceList('a')).toEqual([])
  })

  it('setVerificationMode inserts the setting row, then updates it, and reports the old value', async () => {
    if (!db.ok) return
    expect(await gateway.setVerificationMode(false, 'alice')).toEqual({ before: true })
    expect(await gateway.setVerificationMode(true, 'bob')).toEqual({ before: false })
    const row = await db.pool.query<{ verification_mode: boolean; updated_by: string }>(
      'select verification_mode, updated_by from ai_gateway_setting where id = 1',
    )
    expect(row.rows[0]).toEqual({ verification_mode: true, updated_by: 'bob' })
    expect(await gateway.importReport()).toEqual({ importedAt: null, entries: [] })
  })

  it('calls filters by outcome, newest first; state reads the ledger facts', async () => {
    if (!db.ok) return
    await db.pool.query(
      `insert into ai_call (started_at, caller_kind, caller_ref, purpose, call_class, outcome, reason, attempt_id)
       values (now() - interval '2 minutes', 'backend', 'r1', 'kb-answer', 'interactive', 'refused', 'purpose-unassigned', 7),
              (now() - interval '1 minute', 'backend', 'r2', 'kb-answer', 'interactive', 'ok', null, null)`,
    )
    const refused = await gateway.calls('refused', 10)
    expect(refused).toHaveLength(1)
    expect(refused[0]).toMatchObject({ reason: 'purpose-unassigned', attemptId: 7, written: true })
    expect((await gateway.calls(undefined, 10)).map((c) => c.callerRef)).toEqual(['r2', 'r1'])
    const state = await gateway.state()
    expect(state.unassignedUsed).toEqual(['kb-answer'])
    expect(state.today.incomplete).toBe(false)
  })
})
