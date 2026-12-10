import { pgTestHarness } from '../testing/pg-test-harness'
import { AI_PURPOSE_ROUTE_TABLE } from './gateway-ddl'
import { PostgresRouteRepository } from './routes'

const db = pgTestHarness({ schema: 'ai_routes_spec' })

describe('PostgresRouteRepository (Postgres)', () => {
  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    await db.pool.query(AI_PURPOSE_ROUTE_TABLE)
  })
  afterAll(() => db.teardown())

  it('round-trips a row and keeps the previous value on overwrite', async () => {
    if (!db.ok) return
    const repo = new PostgresRouteRepository(db.pool)
    const base = {
      purposeId: 'kb-answer',
      providerId: 'a',
      modelId: 'm1',
      prevProviderId: null,
      prevModelId: null,
      imported: false,
    }
    await repo.upsert(base, 'u')
    await repo.upsert({ ...base, providerId: 'b', prevProviderId: 'a', prevModelId: 'm1' }, 'u')
    expect(await repo.list()).toEqual([
      { ...base, providerId: 'b', prevProviderId: 'a', prevModelId: 'm1' },
    ])
    await repo.delete('kb-answer')
    expect(await repo.list()).toEqual([])
  })
})
