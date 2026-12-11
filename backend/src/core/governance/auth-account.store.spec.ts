import { UnauthorizedException } from '@nestjs/common'
import { AuthAccountStore, type AuthAccountProfile } from './auth-account.store'
import { AuthService } from './auth.service'
import { demoAccounts } from './demo-accounts'
import type { Identity } from './identity'
import { isPasswordHash, verifyPassword } from './password-hash'

// The real hashing and verification, with the cost turned down for this file: every bootstrap seeds
// three accounts, and the default parameters take ~0.35 s per hash. The stored value still names the
// parameters it was made with, so verifyPassword runs unchanged. The default cost itself is pinned in
// password-hash.spec.ts.
jest.mock('./password-hash', () => {
  const actual = jest.requireActual<typeof import('./password-hash')>('./password-hash')
  return {
    ...actual,
    hashPassword: jest.fn((pw: string) => actual.hashPassword(pw, { N: 1024, r: 8, p: 1 })),
    verifyPassword: jest.fn(actual.verifyPassword),
  }
})

// Pulls the `(col1, col2, ...)` list out of an `insert into auth_user (...)` (already
// lowercased/trimmed) so positional params can be mapped back to column names.
function parseInsertColumns(sql: string): string[] {
  const start = sql.indexOf('(')
  const end = sql.indexOf(')', start)
  return sql
    .slice(start + 1, end)
    .split(',')
    .map((c) => c.trim())
}

// Pulls the column names actually named in `on conflict (...) do update set col = ..., col2 = ...`
// (already lowercased/trimmed) so the fake only touches what the real SQL touches, instead of a
// hardcoded guess. This is what makes a regression that drops a column from the SET clause (e.g.
// reverting to the old "never downgraded" `set name = excluded.name` only) show up as a failing
// test rather than passing silently against stale fake behavior.
function parseSetColumns(sql: string): string[] {
  const setIdx = sql.indexOf('do update set')
  if (setIdx === -1) return []
  const afterSet = sql.slice(setIdx + 'do update set'.length)
  const endIdx = afterSet.indexOf('returning')
  const clause = endIdx === -1 ? afterSet : afterSet.slice(0, endIdx)
  return clause
    .split(',')
    .map((assignment) => assignment.trim().split('=')[0].trim())
    .filter(Boolean)
}

// In-process stand-in for a pg Pool emulating the `auth_user` table (username PK), so bootstrap DDL +
// seed and verify() are exercised without a live Postgres.
function makeFakePool() {
  const rows: {
    username: string
    password: string
    name: string
    role: string
    side: string
    auth_source: string
    email: string | null
    groups: string | null
    // A real driver row carries a `Date` for `timestamptz` — widened so a test can plant one, same as
    // the store's own `AccountRow` type.
    last_login_at: string | Date | null
  }[] = []
  const queries: string[] = []
  let failPasswordUpdate = false
  // Lower-cased member emails whose `users` row is archived.
  const archivedEmails = new Set<string>()
  return {
    rows,
    queries,
    archivedEmails,
    failPasswordUpdates() {
      failPasswordUpdate = true
    },

    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim().toLowerCase()
      queries.push(s.split('\n')[0].trim())
      if (s.startsWith('create table')) return { rows: [], rowCount: 0 }
      if (s.startsWith('alter table')) return { rows: [], rowCount: 0 }
      if (s.startsWith('select count')) return { rows: [{ n: rows.length }], rowCount: 1 }
      if (s.startsWith('select username, name, role, email, auth_source from auth_user')) {
        return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length }
      }
      if (s.startsWith('select 1 from users where lower(email)')) {
        const hit = archivedEmails.has((params as string[])[0])
        return { rows: [], rowCount: hit ? 1 : 0 }
      }
      if (s.startsWith('insert into auth_user') && s.includes('on conflict (username) do update')) {
        // upsertSsoAccount. Column names are read out of the actual SQL (see parseInsertColumns /
        // parseSetColumns above) rather than assumed, so on conflict only the columns the query's
        // own SET clause names get applied to an existing row — the fake honours what the SQL says,
        // it does not hardcode a fixed update.
        const insertColumns = parseInsertColumns(s)
        const setColumns = parseSetColumns(s)
        const paramMap = new Map(insertColumns.map((col, i) => [col, (params as string[])[i]]))
        const username = paramMap.get('username')!
        const existing = rows.find((r) => r.username === username)
        // Mirrors the real SQL's `where auth_user.auth_source = 'sso'` guard on the DO UPDATE: when
        // present, a conflict against a row whose auth_source isn't 'sso' updates nothing and
        // RETURNING yields zero rows — same as real Postgres. Read from the SQL text (not hardcoded)
        // so a query that drops the guard is caught by the same honesty posture as parseSetColumns.
        const hasSsoGuard = s.includes("where auth_user.auth_source = 'sso'")
        if (existing && hasSsoGuard && existing.auth_source !== 'sso') {
          return { rows: [], rowCount: 0 }
        }
        if (existing) {
          if (setColumns.includes('name')) existing.name = paramMap.get('name') ?? existing.name
          if (setColumns.includes('role')) existing.role = paramMap.get('role') ?? existing.role
          if (setColumns.includes('side')) existing.side = paramMap.get('side') ?? existing.side
          if (setColumns.includes('auth_source'))
            existing.auth_source = paramMap.get('auth_source') ?? existing.auth_source
          if (setColumns.includes('groups')) existing.groups = paramMap.get('groups') ?? null
          if (setColumns.includes('last_login_at'))
            existing.last_login_at = paramMap.get('last_login_at') ?? null
        } else {
          rows.push({
            username,
            password: paramMap.get('password')!,
            name: paramMap.get('name')!,
            role: paramMap.get('role')!,
            side: paramMap.get('side')!,
            auth_source: paramMap.get('auth_source')!,
            email: null,
            groups: paramMap.get('groups') ?? null,
            last_login_at: paramMap.get('last_login_at') ?? null,
          })
        }
        const r = rows.find((x) => x.username === username)!
        return {
          rows: [
            { username: r.username, name: r.name, role: r.role, side: r.side, email: r.email },
          ],
          rowCount: 1,
        }
      }
      if (s.startsWith('insert into auth_user')) {
        const [username, password, name, role, side] = params as string[]
        if (!rows.some((r) => r.username === username)) {
          rows.push({
            username,
            password,
            name,
            role,
            side,
            auth_source: 'local',
            email: null,
            groups: null,
            last_login_at: null,
          })
        }
        return { rows: [], rowCount: 1 }
      }
      if (
        s.startsWith(
          "select username, name, role, side, email, groups from auth_user where auth_source = 'sso'",
        )
      ) {
        const sso = rows.filter((r) => r.auth_source === 'sso')
        return {
          rows: sso.map(({ username, name, role, side, email, groups }) => ({
            username,
            name,
            role,
            side,
            email,
            groups,
          })),
          rowCount: sso.length,
        }
      }
      if (s.startsWith('update auth_user set role')) {
        const [role, username, groups] = params as (string | null)[]
        // Honours the SQL's own guards: SSO rows only, and only while the stored groups are still
        // the ones the new role was computed from (a concurrent login may have changed them).
        const row = rows.find(
          (r) =>
            r.username === username &&
            r.auth_source === 'sso' &&
            (!s.includes('groups is not distinct from') || r.groups === groups),
        )
        if (row && s.includes("auth_source = 'sso'")) row.role = role as string
        return { rows: [], rowCount: row ? 1 : 0 }
      }
      if (s.startsWith("select username from auth_user where auth_source <> 'sso' and role = $1")) {
        const [role] = params as string[]
        const local = rows.filter((r) => r.auth_source !== 'sso' && r.role === role)
        return { rows: local.map((r) => ({ username: r.username })), rowCount: local.length }
      }
      if (s.startsWith('select username, password from auth_user')) {
        // The bootstrap pass over plaintext rows. Honours the SQL's own filter: without the
        // `not like 'scrypt$%'` guard every local row comes back, so a hashed row would be re-hashed
        // and the idempotence test below goes red.
        const guarded = s.includes("password not like 'scrypt$%'")
        const local = rows.filter(
          (r) => r.auth_source === 'local' && (!guarded || !r.password.startsWith('scrypt$')),
        )
        return {
          rows: local.map(({ username, password }) => ({ username, password })),
          rowCount: local.length,
        }
      }
      if (s.startsWith('update auth_user set password')) {
        if (failPasswordUpdate) throw new Error('update failed')
        const [hash, username, old] = params as string[]
        // Honours the guards the SQL states: local rows only, and only while the stored value is
        // still the plaintext the hash was computed from.
        const row = rows.find(
          (r) =>
            r.username === username &&
            (!s.includes("auth_source = 'local'") || r.auth_source === 'local') &&
            (!s.includes('and password = $3') || r.password === old),
        )
        if (row) row.password = hash
        return { rows: [], rowCount: row ? 1 : 0 }
      }
      if (s.startsWith('select username, password')) {
        const [username] = params as string[]
        const row = rows.find((r) => r.username === username)
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
      }
      if (s.startsWith('select username, name, role, side, auth_source, groups, last_login_at')) {
        return {
          rows: rows.map(({ username, name, role, side, auth_source, groups, last_login_at }) => ({
            username,
            name,
            role,
            side,
            auth_source,
            groups,
            last_login_at,
          })),
          rowCount: rows.length,
        }
      }
      if (s.startsWith('select username, name, role, side, email from auth_user')) {
        return {
          rows: rows.map(({ username, name, role, side, email }) => ({
            username,
            name,
            role,
            side,
            email,
          })),
          rowCount: rows.length,
        }
      }
      throw new Error(`unexpected query: ${sql}`)
    },
  }
}

// The REAL AuthService, with `register` (the fixed-token test seam) recorded, so a test can prove the
// store never seeds a fixed bearer, and the sessions it opens are the service's own.
function makeFakeAuth() {
  const auth = new AuthService()
  const registered: { token: string; identity: Identity }[] = []
  const register = auth.register.bind(auth)
  auth.register = (token: string, identity: Identity) => {
    registered.push({ token, identity })
    register(token, identity)
  }
  return Object.assign(auth, { registered })
}

// Seeding is opt-in since F-25, and most tests below are about what a SEEDED store does — so the
// flag is set explicitly here rather than relied on. The gate itself is covered in its own describe
// at the bottom of this file, which owns and restores the variable.
async function bootstrapped() {
  process.env.SEED_DEMO_ACCOUNTS = 'true'
  const pool = makeFakePool()
  const auth = makeFakeAuth()
  const store = new AuthAccountStore(pool as never, auth as never)
  await store.onApplicationBootstrap()
  return { pool, auth, store }
}

describe('AuthAccountStore', () => {
  it('creates the table and seeds the demo accounts when empty', async () => {
    const { pool } = await bootstrapped()
    expect(pool.queries.some((q) => q.startsWith('create table'))).toBe(true)
    expect(pool.rows.map((r) => r.username).sort()).toEqual(['admin', 'becker', 'ops', 'wang'])
  })

  it('verify() returns the public profile (no password) on a correct match', async () => {
    const { store } = await bootstrapped()
    const profile = await store.verify('admin', 'demo')
    expect(profile).toEqual({ username: 'admin', name: 'A. Ostmann', role: 'Admin', side: 'DE' })
    expect(profile && 'password' in profile).toBe(false)
  })

  it('verify() leaves email unset for a demo account (no ERPNext identity)', async () => {
    const { store } = await bootstrapped()
    const profile = await store.verify('admin', 'demo')
    expect(profile?.email).toBeUndefined()
  })

  it('verify() resolves each seeded account to its role + side', async () => {
    const { store } = await bootstrapped()
    for (const a of demoAccounts) {
      const profile = await store.verify(a.username, a.password)
      expect(profile).toMatchObject({ role: a.role, side: a.side })
    }
  })

  it('verify() returns null on a wrong password', async () => {
    const { store } = await bootstrapped()
    expect(await store.verify('wang', 'nope')).toBeNull()
  })

  it('verify() refuses a member whose users row is archived, like a wrong password', async () => {
    const { store, pool } = await bootstrapped()
    expect(await store.verify('wang', 'demo')).not.toBeNull()
    pool.archivedEmails.add('wang@de.example.com')
    expect(await store.verify('wang', 'demo')).toBeNull()
  })

  it('revokeSessionsOfMember closes the sessions of the accounts behind that email', async () => {
    const { store, auth } = await bootstrapped()
    const wang = (await store.verify('wang', 'demo')) as AuthAccountProfile
    const becker = (await store.verify('becker', 'demo')) as AuthAccountProfile
    const wangToken = store.openSession(wang)
    const beckerToken = store.openSession(becker)
    await store.revokeSessionsOfMember('Wang@de.example.com')
    expect(() => auth.authenticate(wangToken)).toThrow(UnauthorizedException)
    expect(auth.authenticate(beckerToken)).toMatchObject({ username: 'becker' })
  })

  it('verify() returns null on an unknown user', async () => {
    const { store } = await bootstrapped()
    expect(await store.verify('ghost', 'demo')).toBeNull()
  })

  it('verify() rejects an SSO-provisioned account even with its sentinel password', async () => {
    const { store } = await bootstrapped()
    await store.upsertSsoAccount({
      username: 'sso@de.example.com',
      name: 'S',
      side: 'DE',
      role: 'Viewer',
      groups: [],
    })
    expect(await store.verify('sso@de.example.com', '!sso-no-login')).toBeNull()
  })
})

describe('findSsoIdentity (MCP lane)', () => {
  async function withSso() {
    process.env.SEED_DEMO_ACCOUNTS = 'false'
    const pool = makeFakePool()
    const store = new AuthAccountStore(pool as never, makeFakeAuth() as never)
    await store.ready()
    await store.upsertSsoAccount({
      username: 'p@de.example.com',
      name: 'P',
      side: 'DE',
      role: 'Viewer',
      groups: [],
    })
    return { pool, store }
  }

  it('resolves the SSO account, and refuses it once its member is archived', async () => {
    const { pool, store } = await withSso()
    expect(await store.findSsoIdentity('p@de.example.com')).toMatchObject({
      username: 'p@de.example.com',
    })
    pool.archivedEmails.add('p@de.example.com')
    expect(await store.findSsoIdentity('p@de.example.com')).toBeNull()
  })
})

describe('upsertSsoAccount', () => {
  it('creates a new SSO user with the role and side the caller computed', async () => {
    const { store, pool } = await bootstrapped()
    const profile = await store.upsertSsoAccount({
      username: 'neu@de.example.com',
      name: 'N. Eu',
      side: 'DE',
      role: 'Viewer',
      groups: [],
    })
    expect(profile).toEqual({
      username: 'neu@de.example.com',
      name: 'N. Eu',
      role: 'Viewer',
      side: 'DE',
    })
    const row = pool.rows.find((r) => r.username === 'neu@de.example.com')
    expect(row?.auth_source).toBe('sso')
    expect(row?.password).not.toBe('') // unusable sentinel, never empty
  })

  // The side comes from the groups on every login, like the role: an account first provisioned on
  // the domain's side moves once its side group arrives.
  it('refreshes the side on a later login, like the role', async () => {
    const { store, pool } = await bootstrapped()
    // admin pre-promoted this account
    pool.rows.push({
      username: 'boss@de.example.com',
      password: '!sso-no-login',
      name: 'Old Name',
      role: 'Admin',
      side: 'DE',
      auth_source: 'sso',
      email: null,
      groups: null,
      last_login_at: null,
    })
    const profile = await store.upsertSsoAccount({
      username: 'boss@de.example.com',
      name: 'New Name',
      side: 'CN', // a side group now puts this account on CN
      role: 'Admin',
      groups: ['/workbench-demo/ai-workbench-admins'],
    })
    expect(profile).toEqual({
      username: 'boss@de.example.com',
      name: 'New Name',
      role: 'Admin',
      side: 'CN',
    })
  })

  // Knowing a user name used to be enough to act as that user: every account, SSO ones included,
  // had a `demo-<username>` bearer registered at boot. Nothing may be registered at boot any more.
  it('registers no bearer for any account at bootstrap', async () => {
    const { auth } = await bootstrapped()
    expect(auth.registered).toEqual([])
    for (const name of ['admin', 'becker', 'wang']) {
      expect(() => auth.authenticate(`demo-${name}`)).toThrow(UnauthorizedException)
    }
    expect(auth.sessionCount()).toBe(0)
  })

  it('registers no bearer for an SSO-provisioned user on upsert', async () => {
    const { store, auth } = await bootstrapped()
    await store.upsertSsoAccount({
      username: 'neu@de.example.com',
      name: 'N. Eu',
      side: 'DE',
      role: 'Viewer',
      groups: [],
    })
    expect(auth.registered).toEqual([])
    expect(() => auth.authenticate('demo-neu@de.example.com')).toThrow(UnauthorizedException)
    expect(auth.sessionCount()).toBe(0)
  })

  it('openSession hands out a random token that authenticates as the verified profile', async () => {
    const { store, auth } = await bootstrapped()
    const profile = await store.verify('admin', 'demo')
    const token = store.openSession(profile!)
    expect(token).not.toContain('admin')
    expect(auth.authenticate(token)).toEqual({ username: 'admin', role: 'Admin', side: 'DE' })
  })

  it('openSession carries an SSO account email into the principal', async () => {
    const { store, auth } = await bootstrapped()
    const token = store.openSession({
      username: 'p@de.example.com',
      name: 'P',
      role: 'Viewer',
      side: 'DE',
      email: 'p@de.example.com',
    })
    expect(auth.authenticate(token).email).toBe('p@de.example.com')
  })
})

describe('upsertSsoAccount (group-driven role)', () => {
  it('creates the account with the role the caller computed', async () => {
    const { store } = await bootstrapped()
    const p = await store.upsertSsoAccount({
      username: 'admin1@de.example.com',
      name: 'Anna Admin',
      side: 'DE',
      role: 'Admin',
      groups: ['/workbench-demo/ai-workbench-admins'],
    })
    expect(p.role).toBe('Admin')
  })

  // This one overturns the "existing row is NEVER downgraded" semantics this file used to have — but
  // it overturns it for SSO rows only, because the revocation loop (leaving the group means losing the
  // privilege) is exactly the point of this rework.
  it('downgrades an existing SSO account when its groups no longer map to Admin', async () => {
    const { store } = await bootstrapped()
    await store.upsertSsoAccount({
      username: 'admin1@de.example.com',
      name: 'Anna Admin',
      side: 'DE',
      role: 'Admin',
      groups: ['/workbench-demo/ai-workbench-admins'],
    })
    const after = await store.upsertSsoAccount({
      username: 'admin1@de.example.com',
      name: 'Anna Admin',
      side: 'DE',
      role: 'Viewer',
      groups: [],
    })
    expect(after.role).toBe('Viewer')
  })

  // A session stores only whose it is; the role is resolved per request from the profile the latest
  // login wrote. So a downgrade at the next SSO login reaches a session opened while still Admin.
  it('a downgrade at a later login reaches a session opened before it', async () => {
    const { store, auth } = await bootstrapped()
    const admin = await store.upsertSsoAccount({
      username: 'admin1@de.example.com',
      name: 'Anna Admin',
      side: 'DE',
      role: 'Admin',
      groups: ['/workbench-demo/ai-workbench-admins'],
    })
    const token = store.openSession(admin)
    expect(auth.authenticate(token).role).toBe('Admin')
    await store.upsertSsoAccount({
      username: 'admin1@de.example.com',
      name: 'Anna Admin',
      side: 'DE',
      role: 'Viewer',
      groups: [],
    })
    expect(auth.authenticate(token).role).toBe('Viewer')
  })
})

// L-0121: local passwords at rest are scrypt hashes. A plaintext row (written before hashing existed,
// or by hand) still verifies once and is upgraded; a hashed row is never re-hashed.
describe('AuthAccountStore — password hashing (L-0121)', () => {
  function plaintextRow(username: string, password: string) {
    return {
      username,
      password,
      name: `Name of ${username}`,
      role: 'DE Developer',
      side: 'DE',
      auth_source: 'local',
      email: null,
      groups: null,
      last_login_at: null,
    }
  }

  it('seeds the demo accounts hashed, each with its own salt', async () => {
    const { pool } = await bootstrapped()
    for (const r of pool.rows) {
      expect(isPasswordHash(r.password)).toBe(true)
      expect(r.password).not.toContain('demo')
    }
    // All three demo passwords are equal; the stored values are not.
    expect(new Set(pool.rows.map((r) => r.password)).size).toBe(pool.rows.length)
  })

  it('verifies a hashed row and refuses a wrong password against it', async () => {
    const { store } = await bootstrapped()
    expect(await store.verify('becker', 'demo')).toMatchObject({ username: 'becker' })
    expect(await store.verify('becker', 'Demo')).toBeNull()
    expect(await store.verify('becker', '')).toBeNull()
  })

  it('hashes plaintext rows at bootstrap, leaves the SSO sentinel alone, and never re-hashes', async () => {
    delete process.env.SEED_DEMO_ACCOUNTS
    const pool = makeFakePool()
    pool.rows.push(plaintextRow('legacy', 'old-secret'), {
      ...plaintextRow('alice@example.com', '!sso-no-login'),
      auth_source: 'sso',
    })
    const store = new AuthAccountStore(pool as never, makeFakeAuth() as never)
    await store.onApplicationBootstrap()

    const legacy = pool.rows.find((r) => r.username === 'legacy')!
    expect(isPasswordHash(legacy.password)).toBe(true)
    expect(pool.rows.find((r) => r.auth_source === 'sso')!.password).toBe('!sso-no-login')
    expect(await store.verify('legacy', 'old-secret')).toMatchObject({ username: 'legacy' })

    // A second process booting on the same table changes nothing.
    const hashed = legacy.password
    await new AuthAccountStore(pool as never, makeFakeAuth() as never).onApplicationBootstrap()
    expect(legacy.password).toBe(hashed)
    expect(await store.verify('legacy', 'old-secret')).toMatchObject({ username: 'legacy' })
    expect(legacy.password).toBe(hashed)
  })

  it('verifies a plaintext row written after bootstrap once, then hashes it', async () => {
    const { store, pool } = await bootstrapped()
    pool.rows.push(plaintextRow('late', 'late-secret'))

    expect(await store.verify('late', 'late-secret')).toMatchObject({ username: 'late' })
    const row = pool.rows.find((r) => r.username === 'late')!
    expect(isPasswordHash(row.password)).toBe(true)
    expect(await verifyPassword(row.password, 'late-secret')).toEqual({ ok: true, legacy: false })
    // Still signs in, now against the hash.
    expect(await store.verify('late', 'late-secret')).toMatchObject({ username: 'late' })
  })

  it('refuses a wrong password against a plaintext row and leaves the row as it was', async () => {
    const { store, pool } = await bootstrapped()
    pool.rows.push(plaintextRow('late', 'late-secret'))

    expect(await store.verify('late', 'late-secre')).toBeNull()
    expect(await store.verify('late', 'late-secret!')).toBeNull()
    expect(pool.rows.find((r) => r.username === 'late')!.password).toBe('late-secret')
  })

  it('never takes the stored hash itself for the password', async () => {
    const { store, pool } = await bootstrapped()
    const stored = pool.rows.find((r) => r.username === 'wang')!.password
    expect(await store.verify('wang', stored)).toBeNull()
  })

  it('still signs a plaintext row in when writing its hash fails', async () => {
    const { store, pool } = await bootstrapped()
    pool.rows.push(plaintextRow('late', 'late-secret'))
    pool.failPasswordUpdates()

    expect(await store.verify('late', 'late-secret')).toMatchObject({ username: 'late' })
    expect(pool.rows.find((r) => r.username === 'late')!.password).toBe('late-secret')
  })

  it('spends a hash check on an unknown user and on an SSO account too', async () => {
    const { store } = await bootstrapped()
    await store.upsertSsoAccount({
      username: 'alice@example.com',
      name: 'Alice',
      side: 'DE',
      role: 'Viewer',
      groups: [],
    })
    const calls = jest.mocked(verifyPassword)
    calls.mockClear()

    expect(await store.verify('ghost', 'demo')).toBeNull()
    expect(await store.verify('alice@example.com', '!sso-no-login')).toBeNull()
    expect(calls).toHaveBeenCalledTimes(2)
    for (const [stored] of calls.mock.calls) expect(isPasswordHash(stored)).toBe(true)
  })
})

describe('upsertSsoAccount vs a colliding local account', () => {
  // The lock-out mitigation ("the local admin is always a way back in") rests on SSO recompute never
  // touching a local row. What actually prevented this before was accidental (seeded local usernames
  // contain no `@`) — this proves the real guard: a local row whose username happens to look like an
  // email must survive an SSO sign-in under the same username untouched.
  it('leaves the local row untouched and throws instead of producing a profile', async () => {
    const { store, pool } = await bootstrapped()
    pool.rows.push({
      username: 'admin@de.example.com',
      password: 'super-secret',
      name: 'Local Admin',
      role: 'Admin',
      side: 'DE',
      auth_source: 'local',
      email: null,
      groups: null,
      last_login_at: null,
    })

    await expect(
      store.upsertSsoAccount({
        username: 'admin@de.example.com',
        name: 'Attacker-Controlled Name',
        side: 'DE',
        role: 'Viewer',
        groups: [],
      }),
    ).rejects.toThrow()

    const row = pool.rows.find((r) => r.username === 'admin@de.example.com')!
    expect(row.auth_source).toBe('local')
    expect(row.role).toBe('Admin')
    expect(row.name).toBe('Local Admin')
    expect(row.password).toBe('super-secret')
  })
})

describe('listAccounts', () => {
  it('returns local and sso rows with their source, groups and last login', async () => {
    const { store } = await bootstrapped()
    await store.upsertSsoAccount({
      username: 'dev2@cn.example.com',
      name: 'Li Dev',
      side: 'CN',
      role: 'Viewer',
      groups: [],
    })
    const list = await store.listAccounts()
    const sso = list.find((a) => a.username === 'dev2@cn.example.com')
    expect(sso).toBeDefined()
    expect(sso!.authSource).toBe('sso')
    expect(sso!.groups).toEqual([])
    expect(sso!.lastLoginAt).not.toBeNull()
    // the seeded local accounts are in the list too, and their source is local
    expect(list.some((a) => a.username === 'admin' && a.authSource === 'local')).toBe(true)
  })

  it('degrades a null groups column (a row written before the column existed) to []', async () => {
    const { store, pool } = await bootstrapped()
    pool.rows.push({
      username: 'legacy@de.example.com',
      password: '!sso-no-login',
      name: 'Legacy',
      role: 'Viewer',
      side: 'DE',
      auth_source: 'sso',
      email: null,
      groups: null,
      last_login_at: null,
    })
    const list = await store.listAccounts()
    expect(list.find((a) => a.username === 'legacy@de.example.com')?.groups).toEqual([])
  })

  it('degrades a non-JSON groups value to [] instead of throwing', async () => {
    const { store, pool } = await bootstrapped()
    pool.rows.push({
      username: 'bad1@de.example.com',
      password: '!sso-no-login',
      name: 'Bad',
      role: 'Viewer',
      side: 'DE',
      auth_source: 'sso',
      email: null,
      groups: 'not json',
      last_login_at: null,
    })
    const list = await store.listAccounts()
    expect(list.find((a) => a.username === 'bad1@de.example.com')?.groups).toEqual([])
  })

  it('degrades a well-formed JSON value that is not an array to []', async () => {
    const { store, pool } = await bootstrapped()
    pool.rows.push({
      username: 'bad2@de.example.com',
      password: '!sso-no-login',
      name: 'Bad',
      role: 'Viewer',
      side: 'DE',
      auth_source: 'sso',
      email: null,
      groups: '{"a":1}',
      last_login_at: null,
    })
    const list = await store.listAccounts()
    expect(list.find((a) => a.username === 'bad2@de.example.com')?.groups).toEqual([])
  })

  it('filters non-string members out of an otherwise-valid array', async () => {
    const { store, pool } = await bootstrapped()
    pool.rows.push({
      username: 'mixed@de.example.com',
      password: '!sso-no-login',
      name: 'Mixed',
      role: 'Viewer',
      side: 'DE',
      auth_source: 'sso',
      email: null,
      groups: '["/workbench-demo/a", 42, null]',
      last_login_at: null,
    })
    const list = await store.listAccounts()
    expect(list.find((a) => a.username === 'mixed@de.example.com')?.groups).toEqual([
      '/workbench-demo/a',
    ])
  })

  it('formats a real Postgres Date object as ISO-8601 (no custom pg-types parser is installed)', async () => {
    const { store, pool } = await bootstrapped()
    pool.rows.push({
      username: 'dateobj@de.example.com',
      password: '!sso-no-login',
      name: 'Date Obj',
      role: 'Viewer',
      side: 'DE',
      auth_source: 'sso',
      email: null,
      groups: null,
      last_login_at: new Date('2026-08-12T08:15:30.000Z'),
    })
    const list = await store.listAccounts()
    const row = list.find((a) => a.username === 'dateobj@de.example.com')
    expect(row?.lastLoginAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(row?.lastLoginAt).toBe('2026-08-12T08:15:30.000Z')
  })

  it('degrades an unparseable last_login_at string to null instead of throwing', async () => {
    const { store, pool } = await bootstrapped()
    pool.rows.push({
      username: 'baddate1@de.example.com',
      password: '!sso-no-login',
      name: 'Bad Date',
      role: 'Viewer',
      side: 'DE',
      auth_source: 'sso',
      email: null,
      groups: null,
      last_login_at: 'not a date',
    })
    const list = await store.listAccounts()
    expect(list.find((a) => a.username === 'baddate1@de.example.com')?.lastLoginAt).toBeNull()
  })

  it('degrades an Invalid Date object to null instead of throwing', async () => {
    const { store, pool } = await bootstrapped()
    pool.rows.push({
      username: 'baddate2@de.example.com',
      password: '!sso-no-login',
      name: 'Bad Date',
      role: 'Viewer',
      side: 'DE',
      auth_source: 'sso',
      email: null,
      groups: null,
      last_login_at: new Date('nope'),
    })
    const list = await store.listAccounts()
    expect(list.find((a) => a.username === 'baddate2@de.example.com')?.lastLoginAt).toBeNull()
  })
})

describe('fake pool SET-clause honesty (regression guard for the group-driven downgrade tests)', () => {
  it('only updates the columns actually named in the SQL SET clause', async () => {
    const { pool } = await bootstrapped()
    pool.rows.push({
      username: 'guard@de.example.com',
      password: '!sso-no-login',
      name: 'Old Name',
      role: 'Admin',
      side: 'DE',
      auth_source: 'sso',
      email: null,
      groups: null,
      last_login_at: null,
    })
    // Simulates a regression back to the old "never downgraded" SQL, whose SET clause touched only
    // `name`. If the fake ever went back to hardcoding the update instead of reading the SQL, this
    // would still overwrite role/groups/last_login_at and the assertions below would fail.
    await pool.query(
      `insert into auth_user (username, password, name, role, side, auth_source, groups, last_login_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (username) do update set name = excluded.name
       returning username, name, role, side, email`,
      [
        'guard@de.example.com',
        '!sso-no-login',
        'New Name',
        'Viewer',
        'CN',
        'sso',
        '[]',
        '2026-01-01T00:00:00.000Z',
      ],
    )
    const row = pool.rows.find((r) => r.username === 'guard@de.example.com')!
    expect(row.name).toBe('New Name') // named in the SET clause -> updated
    expect(row.role).toBe('Admin') // NOT named in the SET clause -> must stay untouched
    expect(row.side).toBe('DE')
    expect(row.groups).toBeNull()
    expect(row.last_login_at).toBeNull()
  })
})

// F-25: seedIfEmpty() ran unconditionally, so EVERY fresh deployment — production included — came up
// with `admin`/`demo` holding the Admin role and a `demo-admin` gateway bearer registered alongside
// it. Seeding is now opt-in and defaults to OFF; these tests fail against the unconditional version.
describe('AuthAccountStore — demo-account seeding is opt-in (F-25)', () => {
  const saved = process.env.SEED_DEMO_ACCOUNTS

  afterEach(() => {
    if (saved === undefined) delete process.env.SEED_DEMO_ACCOUNTS
    else process.env.SEED_DEMO_ACCOUNTS = saved
  })

  async function boot() {
    const pool = makeFakePool()
    const auth = makeFakeAuth()
    const store = new AuthAccountStore(pool as never, auth as never)
    await store.onApplicationBootstrap()
    return { pool, auth, store }
  }

  it('seeds nothing into an empty table when the flag is unset', async () => {
    delete process.env.SEED_DEMO_ACCOUNTS
    const { pool } = await boot()
    expect(pool.rows).toHaveLength(0)
  })

  it('seeds nothing when the flag is false', async () => {
    process.env.SEED_DEMO_ACCOUNTS = 'false'
    const { pool } = await boot()
    expect(pool.rows).toHaveLength(0)
  })

  it('registers no gateway bearer when nothing was seeded', async () => {
    delete process.env.SEED_DEMO_ACCOUNTS
    const { auth } = await boot()
    expect(auth.registered).toHaveLength(0)
  })

  it('still creates the table when seeding is off', async () => {
    delete process.env.SEED_DEMO_ACCOUNTS
    const { pool } = await boot()
    expect(pool.queries.some((q) => q.startsWith('create table'))).toBe(true)
  })

  it('cannot be switched on by a truthy-looking value that is not "true"', async () => {
    process.env.SEED_DEMO_ACCOUNTS = '1'
    const { pool } = await boot()
    expect(pool.rows).toHaveLength(0)
  })

  it('seeds the demo accounts when the flag is exactly "true"', async () => {
    process.env.SEED_DEMO_ACCOUNTS = 'true'
    const { pool } = await boot()
    expect(pool.rows.map((r) => r.username).sort()).toEqual(['admin', 'becker', 'ops', 'wang'])
  })
})

// A role comes from the account's Keycloak groups through the Admin's group -> role mapping. When the
// Admin changes the mapping, an SSO account's role changes with it at once, in the table and in every
// open session, instead of waiting for that person's next login. Local accounts keep their seeded role.
describe('agent marker (WP-41.40 D1)', () => {
  const agent = { username: 'bot', name: 'Bot', role: 'Agent', side: 'DE' as const }

  it('marks a session of a role-Agent account via:agent, and leaves a person unmarked', async () => {
    const { store, auth } = await bootstrapped()
    expect(auth.authenticate(store.openSession(agent)).via).toBe('agent')
    const person = await store.verify('admin', 'demo')
    expect(auth.authenticate(store.openSession(person!))).not.toHaveProperty('via')
  })

  it('applyRoleMapping adds and drops the marker on open sessions', async () => {
    const { store, auth } = await bootstrapped()
    const p = await store.upsertSsoAccount({
      username: 'r@de.example.com',
      name: 'R',
      side: 'DE',
      role: 'Viewer',
      groups: ['/g'],
    })
    const token = store.openSession(p)
    await store.applyRoleMapping(() => 'Agent')
    expect(auth.authenticate(token).via).toBe('agent')
    await store.applyRoleMapping(() => 'Viewer')
    expect(auth.authenticate(token)).not.toHaveProperty('via')
  })
})

describe('applyRoleMapping', () => {
  it('recomputes SSO roles from the stored groups and reaches open sessions', async () => {
    const { store, auth, pool } = await bootstrapped()
    const p = await store.upsertSsoAccount({
      username: 'admin1@de.example.com',
      name: 'Anna Admin',
      side: 'DE',
      role: 'Admin',
      groups: ['/workbench-demo/ai-workbench-admins'],
    })
    const token = store.openSession(p)
    // The admins group no longer maps to Admin.
    const changed = await store.applyRoleMapping((groups) =>
      groups.includes('/workbench-demo/ai-workbench-admins') ? 'Viewer' : 'Admin',
    )
    expect(changed).toBe(1)
    expect(auth.authenticate(token).role).toBe('Viewer')
    expect(pool.rows.find((r) => r.username === 'admin1@de.example.com')?.role).toBe('Viewer')
  })

  it('leaves local accounts and unchanged roles alone', async () => {
    const { store, pool } = await bootstrapped()
    await store.upsertSsoAccount({
      username: 'v@de.example.com',
      name: 'V',
      side: 'DE',
      role: 'Viewer',
      groups: [],
    })
    const changed = await store.applyRoleMapping(() => 'Viewer')
    expect(changed).toBe(0)
    expect(pool.rows.find((r) => r.username === 'admin')?.role).toBe('Admin')
  })
})

// The guard against an Admin locking every Admin out: how many accounts would hold Admin under a
// proposed mapping, counting SSO accounts by their stored groups and local Admins as they are.
describe('adminsUnder', () => {
  it('counts SSO accounts the proposed mapping makes Admin, plus local Admins', async () => {
    const { store } = await bootstrapped() // seeds the local admin
    await store.upsertSsoAccount({
      username: 'a1@de.example.com',
      name: 'A1',
      side: 'DE',
      role: 'Admin',
      groups: ['/workbench-demo/admins'],
    })
    expect(
      await store.adminsUnder((g) => (g.includes('/workbench-demo/admins') ? 'Admin' : 'Viewer')),
    ).toBe(2)
    expect(await store.adminsUnder(() => 'Viewer')).toBe(1)
  })

  it('is zero when no local Admin exists and no SSO account would be Admin', async () => {
    delete process.env.SEED_DEMO_ACCOUNTS
    const pool = makeFakePool()
    const store = new AuthAccountStore(pool as never, makeFakeAuth() as never)
    await store.onApplicationBootstrap()
    await store.upsertSsoAccount({
      username: 'a1@de.example.com',
      name: 'A1',
      side: 'DE',
      role: 'Admin',
      groups: ['/workbench-demo/admins'],
    })
    expect(await store.adminsUnder(() => 'Viewer')).toBe(0)
  })
})

describe('applyRoleMapping vs a concurrent login', () => {
  // A login between the read and the write changed the stored groups: the role computed from the
  // old groups must not overwrite what that login just wrote.
  it('does not write a role computed from groups that have changed since it read them', async () => {
    const { store, pool } = await bootstrapped()
    await store.upsertSsoAccount({
      username: 'a1@de.example.com',
      name: 'A1',
      side: 'DE',
      role: 'Admin',
      groups: ['/workbench-demo/admins'],
    })
    const changed = await store.applyRoleMapping((groups) => {
      // The concurrent login lands while the mapping is being applied.
      const row = pool.rows.find((r) => r.username === 'a1@de.example.com')!
      row.groups = JSON.stringify(['/workbench-demo/other'])
      return groups.includes('/workbench-demo/admins') ? 'Viewer' : 'Admin'
    })
    expect(changed).toBe(0)
    expect(pool.rows.find((r) => r.username === 'a1@de.example.com')?.role).toBe('Admin')
  })
})
