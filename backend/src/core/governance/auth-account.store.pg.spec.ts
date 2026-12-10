import { pgTestHarness } from '../testing/pg-test-harness'
import { AuthAccountStore } from './auth-account.store'
import { AuthService } from './auth.service'
import { isPasswordHash } from './password-hash'

// L-0121 against a real Postgres: the in-process fake in auth-account.store.spec.ts honours the SQL
// text, this proves the SQL itself — the `not like 'scrypt$%'` filter and the update guarded on the
// old plaintext. Convention of the other *.pg.spec.ts files: skip cleanly when no database is
// reachable, fail loudly under WORKFLOW_PG_REQUIRED=1, keep to an own schema.
const SCHEMA = 'auth_account_hashing_test'
const db = pgTestHarness({ schema: SCHEMA })

describe('AuthAccountStore password hashing (Postgres)', () => {
  const seedFlag = process.env.SEED_DEMO_ACCOUNTS

  beforeAll(async () => {
    delete process.env.SEED_DEMO_ACCOUNTS
    await db.setup()
  })

  afterAll(async () => {
    if (seedFlag === undefined) delete process.env.SEED_DEMO_ACCOUNTS
    else process.env.SEED_DEMO_ACCOUNTS = seedFlag
    await db.teardown()
  })

  async function password(username: string): Promise<string> {
    const { rows } = await db.pool.query<{ password: string }>(
      'select password from auth_user where username = $1',
      [username],
    )
    return rows[0].password
  }

  it('hashes plaintext local rows once at bootstrap and keeps them verifiable', async () => {
    if (!db.ok) return
    await new AuthAccountStore(db.pool, new AuthService()).ready()
    await db.pool.query(
      `insert into auth_user (username, password, name, role, side, auth_source) values
         ('legacy', 'old-secret', 'Legacy', 'DE Developer', 'DE', 'local'),
         ('alice@example.com', '!sso-no-login', 'Alice', 'Viewer', 'DE', 'sso')`,
    )

    const store = new AuthAccountStore(db.pool, new AuthService())
    await store.ready()
    const hashed = await password('legacy')
    expect(isPasswordHash(hashed)).toBe(true)
    expect(await password('alice@example.com')).toBe('!sso-no-login')

    await new AuthAccountStore(db.pool, new AuthService()).ready()
    expect(await password('legacy')).toBe(hashed)
    expect(await store.verify('legacy', 'old-secret')).toMatchObject({ username: 'legacy' })
    expect(await store.verify('legacy', 'wrong')).toBeNull()
    expect(await password('legacy')).toBe(hashed)
  })

  it('upgrades a plaintext row written after bootstrap on its first successful login', async () => {
    if (!db.ok) return
    const store = new AuthAccountStore(db.pool, new AuthService())
    await store.ready()
    await db.pool.query(
      `insert into auth_user (username, password, name, role, side, auth_source)
       values ('late', 'late-secret', 'Late', 'DE Developer', 'DE', 'local')`,
    )

    expect(await store.verify('late', 'wrong')).toBeNull()
    expect(await password('late')).toBe('late-secret')
    expect(await store.verify('late', 'late-secret')).toMatchObject({ username: 'late' })
    expect(isPasswordHash(await password('late'))).toBe(true)
    expect(await store.verify('late', 'late-secret')).toMatchObject({ username: 'late' })
  })
})
