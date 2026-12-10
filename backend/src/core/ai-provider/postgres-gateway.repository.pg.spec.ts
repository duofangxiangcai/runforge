import { AuditStore } from '../audit/audit.store'
import { RegistryService } from '../registry/registry.service'
import { SecretStore } from '../secrets/secret-store'
import { pgTestHarness } from '../testing/pg-test-harness'
import { AiProviderService } from './ai-provider.service'
import type { AiProvider } from './ai-provider.types'
import { PostgresAiProviderRepository } from './postgres-ai-provider.repository'

// The gateway fields of `ai_provider` through the current repository, against a real Postgres.
const db = pgTestHarness({ schema: 'ai_gateway_repo_spec' })

function provider(over: Partial<AiProvider> = {}): AiProvider {
  return {
    id: 'openrouter',
    displayName: 'OpenRouter',
    providerType: 'openai-compatible',
    baseUrl: 'http://openrouter.example.test/v1',
    location: 'cloud',
    status: 'enabled',
    builtin: false,
    authRef: 'aiprovider/openrouter',
    authKind: 'bearer',
    defaultModelId: 'm1',
    models: [{ modelId: 'm1', displayName: 'M1', enabled: true }],
    tags: [],
    updatedAt: '2026-10-28T00:00:00Z',
    updatedBy: 'admin',
    ...over,
  }
}

describe('PostgresAiProviderRepository gateway fields (Postgres)', () => {
  let repo: PostgresAiProviderRepository
  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    repo = new PostgresAiProviderRepository(db.pool)
    await repo.onModuleInit()
  })
  afterAll(() => db.teardown())

  it('round-trips every gateway field with its type', async () => {
    if (!db.ok) return
    const fields: Partial<AiProvider> = {
      billing: 'free',
      toolsSupported: false,
      proxyUrl: 'http://proxy.example.test:3128',
      budgetUsd: 12.75,
      budgetTokens: 5_000_000_000,
      budgetSince: '2026-10-01T00:00:00.000Z',
      dayBudgetUsd: 1.5,
      warnPct: 95,
      blockedReason: 'upstream-credential-rejected',
      blockedAt: '2026-10-28T08:00:00.000Z',
      imported: true,
      authMode: 'cli-login',
    }
    await repo.upsert(provider(fields))
    expect(await repo.get('openrouter')).toMatchObject(fields)
  })

  it('reads the column defaults for a row saved without gateway fields', async () => {
    if (!db.ok) return
    await repo.upsert(provider({ id: 'plain' }))
    const p = await repo.get('plain')
    expect(p).toMatchObject({ billing: 'paid', toolsSupported: true, warnPct: 80, imported: false })
    expect(p?.budgetUsd).toBeUndefined()
    expect(p?.authMode).toBeUndefined()
  })

  it('keeps price rows across a provider upsert', async () => {
    if (!db.ok) return
    await db.pool.query(
      `insert into ai_model_price (provider_id, model_id, price_in_per_m, price_out_per_m)
       values ('openrouter', 'm1', 3, 15)`,
    )
    await repo.upsert(provider({ displayName: 'Renamed' }))
    const { rows } = await db.pool.query(
      `select price_in_per_m::float8 as i, price_out_per_m::float8 as o from ai_model_price`,
    )
    expect(rows).toEqual([{ i: 3, o: 15 }])
  })

  it('refuses a provider id reserved in code (mock) at save, writing nothing', async () => {
    if (!db.ok) return
    const svc = new AiProviderService(
      repo,
      new SecretStore(),
      new RegistryService(),
      new AuditStore(),
    )
    await expect(svc.save(provider({ id: 'mock' }), {}, 'admin')).rejects.toMatchObject({
      status: 400,
    })
    expect(await repo.get('mock')).toBeUndefined()
  })
})
