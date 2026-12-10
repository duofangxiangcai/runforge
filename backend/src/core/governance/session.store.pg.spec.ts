import { pgTestHarness } from '../testing/pg-test-harness'
import { AuthService } from './auth.service'
import { PgSessionStore } from './session.store'

// Against a real Postgres (skips cleanly without one, like the other *.pg.spec.ts files): the SQL of
// the session mirror, and a session surviving a second AuthService over the same table.
const db = pgTestHarness({ schema: 'auth_session_test' })

describe('PgSessionStore (Postgres)', () => {
  beforeAll(() => db.setup())
  afterAll(() => db.teardown())

  it('a session outlives the process and is stored as a hash only', async () => {
    if (!db.ok) return
    const wang = { username: 'wang', role: 'CN Developer', side: 'CN' as const }
    const first = new AuthService(new PgSessionStore(db.pool))
    await first.onApplicationBootstrap()
    const token = first.issueSession(wang)
    await new Promise((r) => setTimeout(r, 200))

    const { rows } = await db.pool.query<{ token_hash: string }>(
      'select token_hash from auth_session',
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].token_hash).not.toContain(token)

    const second = new AuthService(new PgSessionStore(db.pool))
    await second.onApplicationBootstrap()
    expect(second.authenticate(token)).toMatchObject(wang)

    second.revokeUser('wang')
    await new Promise((r) => setTimeout(r, 200))
    const left = await db.pool.query('select 1 from auth_session')
    expect(left.rowCount).toBe(0)
  })
})
