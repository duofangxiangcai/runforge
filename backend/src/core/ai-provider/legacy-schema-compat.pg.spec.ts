import { AuditStore } from '../audit/audit.store'
import { RegistryService } from '../registry/registry.service'
import { SecretStore } from '../secrets/secret-store'
import { pgTestHarness } from '../testing/pg-test-harness'
import { LegacyAiProviderRepository } from './__fixtures__/legacy-ai-provider-repository'
import { AiProviderService } from './ai-provider.service'
import type { AiProvider } from './ai-provider.types'
import { BUILTIN_PROVIDER_ID } from './builtin-provider'
import { PostgresAiProviderRepository } from './postgres-ai-provider.repository'

// I-26, rollback: the previous build (repository at 2a829cc04, vendored in __fixtures__) starts on
// the schema the gateway widened, over every row kind the env importer creates, and its saves leave
// the gateway columns, prices and routes intact.
const db = pgTestHarness({ schema: 'ai_gateway_legacy_spec' })

const clock = () => '2026-10-28T00:00:00Z'

function row(id: string, over: Partial<AiProvider> = {}): AiProvider {
  return {
    id,
    displayName: id,
    providerType: 'openai-compatible',
    baseUrl: `http://${id}.example.test/v1`,
    location: 'cloud',
    status: 'enabled',
    builtin: false,
    authRef: `aiprovider/${id}`,
    authKind: 'bearer',
    defaultModelId: 'm1',
    models: [{ modelId: 'm1', displayName: 'M1', enabled: true }],
    tags: [],
    updatedAt: clock(),
    updatedBy: 'import',
    imported: true,
    ...over,
  }
}

const IMPORTED: AiProvider[] = [
  row('bridge', { billing: 'free', toolsSupported: false, location: 'local' }),
  row('openrouter', { budgetUsd: 25.5, budgetTokens: 3_000_000_000, warnPct: 70 }),
  row('opencode', { proxyUrl: 'http://proxy.example.test:3128', dayBudgetUsd: 4 }),
  row('anthropic-gateway', {
    providerType: 'claude',
    blockedReason: 'upstream-exhausted',
    blockedAt: '2026-10-27T12:00:00.000Z',
  }),
  row('claude', { providerType: 'claude', baseUrl: undefined, authMode: 'cli-login' }),
]

async function count(table: string): Promise<number> {
  const { rows } = await db.pool.query<{ n: string }>(`select count(*) as n from ${table}`)
  return Number(rows[0].n)
}

describe('the previous build on the widened schema (I-26)', () => {
  beforeAll(() => db.setup())
  afterAll(() => db.teardown())

  it('boots, reads and saves without touching gateway columns, prices or routes', async () => {
    if (!db.ok) return
    const current = new PostgresAiProviderRepository(db.pool)
    await current.onModuleInit()
    for (const p of IMPORTED) await current.upsert(p)
    await db.pool.query(
      `insert into ai_model_price (provider_id, model_id, price_in_per_m, price_out_per_m)
       values ('openrouter', 'm1', 3, 15), ('anthropic-gateway', 'm1', 5, 25)`,
    )
    await db.pool.query(
      `insert into ai_purpose_route (purpose_id, provider_id, model_id, imported, updated_by)
       values ('kb-answer', 'openrouter', 'm1', true, 'import'),
              ('attempt-agent', 'opencode', 'm1', true, 'import')`,
    )
    await db.pool.query(`insert into ai_gateway_setting (id) values (1)`)
    const before = await current.list()

    // Boot the previous build: the service's bootstrap over the vendored repository. It seeds the
    // built-in through the old INSERT (no gateway columns) and projects every row, the cli-login
    // row included, as an ordinary agent descriptor.
    const legacy = new LegacyAiProviderRepository(db.pool)
    const registry = new RegistryService()
    const svc = new AiProviderService(legacy, new SecretStore(), registry, new AuditStore(), clock)
    await svc.onApplicationBootstrap()
    for (const p of [...IMPORTED, { id: BUILTIN_PROVIDER_ID }]) {
      expect(await legacy.get(p.id)).toBeDefined()
    }
    expect(registry.resolve('claude:m1')).toBeTruthy()
    expect(registry.resolve('bridge:m1')).toBeTruthy()

    // An old-build save (Edit), a credential-less disable, and a raw old upsert.
    await svc.save({ ...(await legacy.get('openrouter'))!, displayName: 'OpenRouter' }, {}, 'admin')
    await svc.disable('anthropic-gateway', 'admin')
    await legacy.upsert({ ...(await legacy.get('claude'))!, displayName: 'Claude CLI' })

    const after = await current.list()
    const gatewayOf = (ps: AiProvider[], id: string) => {
      const p = ps.find((x) => x.id === id)!
      return {
        billing: p.billing,
        toolsSupported: p.toolsSupported,
        proxyUrl: p.proxyUrl,
        budgetUsd: p.budgetUsd,
        budgetTokens: p.budgetTokens,
        budgetSince: p.budgetSince,
        dayBudgetUsd: p.dayBudgetUsd,
        warnPct: p.warnPct,
        blockedReason: p.blockedReason,
        blockedAt: p.blockedAt,
        imported: p.imported,
        authMode: p.authMode,
      }
    }
    for (const { id } of IMPORTED) expect(gatewayOf(after, id)).toEqual(gatewayOf(before, id))
    expect(after.find((p) => p.id === 'openrouter')?.displayName).toBe('OpenRouter')
    expect(after.find((p) => p.id === 'claude')?.authMode).toBe('cli-login')
    // The built-in, written by the old INSERT, reads back with the column defaults.
    expect(after.find((p) => p.id === BUILTIN_PROVIDER_ID)).toMatchObject({
      billing: 'paid',
      toolsSupported: true,
      warnPct: 80,
      imported: false,
    })
    expect(await count('ai_model_price')).toBe(2)
    expect(await count('ai_purpose_route')).toBe(2)
    expect(await count('ai_gateway_setting')).toBe(1)
  })

  it('applies the DDL a second time without error (idempotent)', async () => {
    if (!db.ok) return
    await new PostgresAiProviderRepository(db.pool).onModuleInit()
    expect(await count('ai_model_price')).toBe(2)
  })
})
