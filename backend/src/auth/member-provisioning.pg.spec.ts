import 'dotenv/config'
import { Logger } from '@nestjs/common'
import { userRef } from '../core/logging/user-ref'
import { pgTestHarness } from '../core/testing/pg-test-harness'
import { AuthAccountStore } from '../core/governance/auth-account.store'
import { AuthService } from '../core/governance/auth.service'
import { demoAccounts } from '../core/governance/demo-accounts'
import { UsersService } from '../users/users.service'
import { MemberProvisioning } from './member-provisioning'

// A login account is only half an account: the notification inbox, project membership and every
// `user:` audience resolve a person through their member row in `users`, found by the account email
// convention (`subscriberIdFor`). A local `auth_user` row without that member row signs in and then
// gets 403 on every inbox call. These run the real bootstrap against a real Postgres, because the
// whole defect lives in which table a row lands in.
//
// Convention of the other *.pg.spec.ts files: skip cleanly when no database is reachable, fail
// loudly under WORKFLOW_PG_REQUIRED=1, and keep to an own schema.
const SCHEMA = 'member_provisioning_test'
const db = pgTestHarness({ schema: SCHEMA })

async function members(): Promise<Array<{ email: string; name: string; role: string }>> {
  const { rows } = await db.pool.query<{ email: string; name: string; role: string }>(
    'select email, name, role from users order by email',
  )
  return rows
}

async function addLocalAccount(username: string, extra: { email?: string } = {}): Promise<void> {
  await db.pool.query(
    `insert into auth_user (username, password, name, role, side, auth_source, email)
     values ($1, 'pw', $2, 'DE Developer', 'DE', 'local', $3)`,
    [username, `Name of ${username}`, extra.email ?? null],
  )
}

describe('MemberProvisioning (Postgres)', () => {
  let users: UsersService
  let accounts: AuthAccountStore
  let warnings: string[]
  const seedFlag = process.env.SEED_DEMO_ACCOUNTS

  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
  })

  afterAll(async () => {
    await db.teardown()
  })

  beforeEach(async () => {
    if (!db.ok) return
    await db.pool.query(`drop schema if exists ${SCHEMA} cascade`)
    await db.pool.query(`create schema ${SCHEMA}`)
    delete process.env.SEED_DEMO_ACCOUNTS
    accounts = new AuthAccountStore(db.pool, new AuthService())
    users = new UsersService(db.pool, accounts)
    warnings = []
    jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
    if (seedFlag === undefined) delete process.env.SEED_DEMO_ACCOUNTS
    else process.env.SEED_DEMO_ACCOUNTS = seedFlag
  })

  // The tables are created by two different bootstraps whose order Nest does not promise, so the
  // provisioning must not depend on either having run first.
  async function boot(): Promise<void> {
    await new MemberProvisioning(accounts, users).onApplicationBootstrap()
  }

  it('gives a local account added outside the seed a member row under the inbox email', async () => {
    if (!db.ok) return
    await accounts.ready()
    await addLocalAccount('mmg')

    await boot()

    expect(await members()).toEqual([
      { email: 'mmg@de.example.com', name: 'Name of mmg', role: 'DE Developer' },
    ])
  })

  it('uses the account email when one is stored, as the inbox does', async () => {
    if (!db.ok) return
    await accounts.ready()
    await addLocalAccount('kim', { email: 'Kim.Lee@example.com' })

    await boot()

    expect((await members()).map((m) => m.email)).toEqual(['kim.lee@example.com'])
  })

  it('gives every seeded demo account a member row, whichever bootstrap runs first', async () => {
    if (!db.ok) return
    process.env.SEED_DEMO_ACCOUNTS = 'true'

    await boot()

    expect((await members()).map((m) => m.email).sort()).toEqual(
      demoAccounts.map((a) => `${a.username}@de.example.com`).sort(),
    )
  })

  it('is idempotent and leaves an existing member row as the Users page edited it', async () => {
    if (!db.ok) return
    await accounts.ready()
    await users.ensureTables()
    await addLocalAccount('mmg')
    await db.pool.query(
      `insert into users (name, email, role) values ('Edited Name', 'MMG@de.example.com', 'Admin')`,
    )

    await boot()
    await boot()

    expect(await members()).toEqual([
      { email: 'MMG@de.example.com', name: 'Edited Name', role: 'Admin' },
    ])
  })

  // A retired member is archived, not deleted. Bringing the row back because the login still exists
  // would undo a retirement nobody asked to undo, so it stays retired and the gap is reported.
  it('does not revive an archived member, and warns about the account instead', async () => {
    if (!db.ok) return
    await accounts.ready()
    await users.ensureTables()
    await addLocalAccount('gone')
    await db.pool.query(
      `insert into users (name, email, role, archived_at) values ('Gone', 'gone@de.example.com', 'Viewer', now())`,
    )

    await boot()

    const { rows } = await db.pool.query<{ n: number }>('select count(*)::int as n from users')
    expect(rows[0].n).toBe(1)
    expect(
      warnings.some(
        (w) => w.includes(userRef('gone')) && w.includes(userRef('gone@de.example.com')),
      ),
    ).toBe(true)
  })

  // SSO accounts get their member row on sign-in (`ensureFromSso`); one that has none (that write
  // failed, or the row was archived) is not provisioned here, only reported, by name.
  it('warns at boot for an SSO account without a member row and provisions nothing for it', async () => {
    if (!db.ok) return
    await accounts.ready()
    await db.pool.query(
      `insert into auth_user (username, password, name, role, side, auth_source)
       values ('alice@example.com', '!sso-no-login', 'Alice', 'Viewer', 'DE', 'sso')`,
    )

    await boot()

    expect(await members()).toEqual([])
    expect(warnings.some((w) => w.includes(userRef('alice@example.com')))).toBe(true)
  })

  it('gives two accounts on one email a single member row and warns that they share it', async () => {
    if (!db.ok) return
    await accounts.ready()
    await addLocalAccount('kim', { email: 'shared@example.com' })
    await addLocalAccount('lee', { email: 'Shared@Example.com' })

    await boot()

    expect((await members()).map((m) => m.email)).toEqual(['shared@example.com'])
    const shared = warnings.filter((w) => w.includes(userRef('shared@example.com')))
    expect(shared).toHaveLength(1)
    expect(shared[0]).toEqual(expect.stringContaining(userRef('kim')))
    expect(shared[0]).toEqual(expect.stringContaining(userRef('lee')))
  })

  // Both bootstrap hooks write the demo accounts' member rows, and Nest may run them in either
  // order or interleaved. Neither may fail the boot on the other's row.
  it('runs beside the Users bootstrap without either failing on the other', async () => {
    if (!db.ok) return
    process.env.SEED_DEMO_ACCOUNTS = 'true'

    await users.onModuleInit() // Nest finishes every onModuleInit before any bootstrap hook
    await expect(Promise.all([users.onApplicationBootstrap(), boot()])).resolves.toBeDefined()

    expect((await members()).map((m) => m.email).sort()).toEqual(
      demoAccounts.map((a) => `${a.username}@de.example.com`).sort(),
    )
  })

  it('warns about nothing when every account has its member row', async () => {
    if (!db.ok) return
    await accounts.ready()
    await addLocalAccount('mmg')

    await boot()

    expect(warnings).toEqual([])
  })
})
