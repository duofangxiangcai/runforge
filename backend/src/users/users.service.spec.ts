import { ConflictException, NotFoundException } from '@nestjs/common'
import { UsersService } from './users.service'
import { demoAccounts } from '../core/governance/demo-accounts'

// In-process stand-in for a pg Pool emulating the `users` table (auto-increment id), so the service's
// async CRUD is exercised — bootstrap DDL + real-account reconcile, create/returning, update/delete +
// not-found — with no live Postgres.
function makeFakePool() {
  const rows: {
    id: number
    name: string
    email: string
    role: string
    archived_at: string | null
  }[] = []
  const queries: string[] = []
  let nextId = 1
  return {
    rows,
    queries,

    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim().toLowerCase()
      queries.push(s.split('\n')[0].trim())
      if (s.startsWith('create table')) return { rows: [], rowCount: 0 }
      if (s.startsWith('create unique index')) return { rows: [], rowCount: 0 }
      if (s.startsWith('alter table')) return { rows: [], rowCount: 0 }
      if (s.startsWith('select count')) return { rows: [{ n: rows.length }], rowCount: 1 }
      // reconcile: delete the legacy placeholder rows (emails inline in SQL, no params)
      if (s.startsWith('delete from users') && s.includes('where email in')) {
        const before = rows.length
        const legacy = new Set(['ada@example.com', 'alan@example.com'])
        for (let i = rows.length - 1; i >= 0; i--) {
          if (legacy.has(rows[i].email)) rows.splice(i, 1)
        }
        return { rows: [], rowCount: before - rows.length }
      }
      // reconcile: existence check by email
      if (s.startsWith('select 1 from users where email')) {
        const [email] = params as [string]
        const hit = rows.filter((u) => u.email === email)
        return { rows: hit.map(() => ({ '?column?': 1 })), rowCount: hit.length }
      }
      if (s.startsWith('insert into users')) {
        const [name, email, role] = params as string[]
        if (rows.some((u) => u.email.toLowerCase() === email.toLowerCase())) {
          // `on conflict do nothing` turns the unique lower(email) violation into zero rows.
          if (s.includes('on conflict do nothing')) return { rows: [], rowCount: 0 }
          throw { code: '23505' } // emulate the unique lower(email) index
        }
        const row = { id: nextId++, name, email, role, archived_at: null }
        rows.push(row)
        return { rows: [row], rowCount: 1 }
      }
      if (s.startsWith('select id')) {
        const live = rows.filter((u) => u.archived_at === null)
        return { rows: [...live], rowCount: live.length }
      }
      // The soft-cancel write behind remove(): flips archived_at, never removes the row.
      if (s.startsWith('update users set archived_at')) {
        const [id] = params as [number]
        const row = rows.find((u) => u.id === id && u.archived_at === null)
        if (!row) return { rows: [], rowCount: 0 }
        row.archived_at = '2026-08-27T00:00:00.000Z'
        return { rows: [{ email: row.email }], rowCount: 1 }
      }
      if (s.startsWith('update users')) {
        const [name, email, role, id] = params as [string, string, string, number]
        const row = rows.find((u) => u.id === id)
        if (!row) return { rows: [], rowCount: 0 }
        if (rows.some((u) => u.id !== id && u.email.toLowerCase() === email.toLowerCase())) {
          throw { code: '23505' } // another row already owns this email
        }
        Object.assign(row, { name, email, role })
        return { rows: [row], rowCount: 1 }
      }
      if (s.startsWith('delete from users')) {
        const [id] = params as [number]
        const i = rows.findIndex((u) => u.id === id)
        if (i === -1) return { rows: [], rowCount: 0 }
        rows.splice(i, 1)
        return { rows: [], rowCount: 1 }
      }
      throw new Error(`unexpected query: ${sql}`)
    },
  }
}

// The login-account side of an archive, recorded: the members whose sessions were revoked.
const revoked: string[] = []
const accounts = { revokeSessionsOfMember: (email: string) => void revoked.push(email) }
beforeEach(() => (revoked.length = 0))

async function bootstrapped() {
  const pool = makeFakePool()
  const service = new UsersService(pool as never, accounts as never)
  await service.onModuleInit()
  await service.onApplicationBootstrap()
  return { pool, service }
}

const realNames = demoAccounts.map((a) => a.name)
const realRoles = demoAccounts.map((a) => a.role)

describe('UsersService (Postgres)', () => {
  it('creates the table, drops the legacy role check, and reconciles to the real accounts', async () => {
    const { pool, service } = await bootstrapped()
    expect(pool.queries.some((q) => q.startsWith('create table'))).toBe(true)
    expect(pool.queries.some((q) => q.startsWith('alter table'))).toBe(true)
    const all = await service.findAll()
    expect(all.map((u) => u.name)).toEqual(realNames)
    expect(all.map((u) => u.role)).toEqual(realRoles)
    expect(all.map((u) => u.email)).toEqual(demoAccounts.map((a) => `${a.username}@de.example.com`))
  })

  it('reconcile is idempotent — a second bootstrap does not duplicate accounts', async () => {
    const { service } = await bootstrapped()
    await service.onApplicationBootstrap()
    expect(await service.findAll()).toHaveLength(demoAccounts.length)
  })

  // The member row of a demo account can already exist under another spelling (the Users page
  // edited it, or the boot-time member provisioning wrote it a moment earlier in the other
  // bootstrap hook). A select-then-insert misses it and the insert then hits the unique lower(email)
  // index, which used to surface as a ConflictException and abort the boot.
  it('reconcile survives a member row that already holds the email under another spelling', async () => {
    const pool = makeFakePool()
    pool.rows.push({
      id: 99,
      name: 'L. Wang',
      email: 'Wang@de.example.com',
      role: 'CN Developer',
      archived_at: null,
    })
    const service = new UsersService(pool as never, accounts as never)
    await service.onModuleInit()

    await expect(service.onApplicationBootstrap()).resolves.toBeUndefined()
    expect(pool.rows.filter((u) => u.email.toLowerCase() === 'wang@de.example.com')).toHaveLength(1)
  })

  it('create() inserts and returns the new user with a generated id', async () => {
    const { service } = await bootstrapped()
    const created = await service.create({
      name: 'Grace Hopper',
      email: 'grace@de.example.com',
      role: 'DE Developer',
    })
    expect(created.id).toBe(demoAccounts.length + 1)
    expect(await service.findAll()).toHaveLength(demoAccounts.length + 1)
  })

  it('update() changes the row and returns it', async () => {
    const { service } = await bootstrapped()
    const updated = await service.update(2, {
      name: 'M. Becker (lead)',
      email: 'becker@de.example.com',
      role: 'Admin',
    })
    expect(updated.name).toBe('M. Becker (lead)')
    expect(updated.role).toBe('Admin')
  })

  it('bootstrap creates the unique lower(email) index', async () => {
    const { pool } = await bootstrapped()
    expect(pool.queries.some((q) => q.startsWith('create unique index'))).toBe(true)
  })

  it('create() rejects a duplicate email with ConflictException', async () => {
    const { service } = await bootstrapped()
    await expect(
      service.create({ name: 'Dup', email: 'becker@de.example.com', role: 'DE Developer' }),
    ).rejects.toBeInstanceOf(ConflictException)
  })

  it('update() rejects changing to an email another user owns', async () => {
    const { service } = await bootstrapped()
    await expect(
      service.update(1, { name: 'x', email: 'becker@de.example.com', role: 'CN Developer' }),
    ).rejects.toBeInstanceOf(ConflictException)
  })

  it('update() throws NotFoundException for an unknown id', async () => {
    const { service } = await bootstrapped()
    await expect(
      service.update(999, { name: 'x', email: 'x@de.example.com', role: 'CN Developer' }),
    ).rejects.toBeInstanceOf(NotFoundException)
  })

  it('remove() takes the row out of the roster', async () => {
    const { service } = await bootstrapped()
    await service.remove(1)
    expect((await service.findAll()).map((u) => u.id)).toEqual([2, 3, 4])
  })

  it('remove() throws NotFoundException for an unknown id', async () => {
    const { service } = await bootstrapped()
    await expect(service.remove(999)).rejects.toBeInstanceOf(NotFoundException)
  })
})

// SSO provisioning only writes `auth_user`; ensureFromSso is what lets a first-time SSO sign-in show
// up in the `/api/users` member picker. Deliberately unbootstrapped (no demo-account reconcile noise)
// since ensureFromSso only ever runs the select-then-insert path.
describe('UsersService.ensureFromSso', () => {
  it('creates a directory row for a first-time SSO user', async () => {
    const pool = makeFakePool()
    const service = new UsersService(pool as never, accounts as never)
    await service.ensureFromSso('dev2@cn.example.com', 'Li Dev', 'Viewer')
    expect(pool.rows).toEqual([
      { id: 1, name: 'Li Dev', email: 'dev2@cn.example.com', role: 'Viewer', archived_at: null },
    ])
  })

  it('is a no-op when the directory already has that email', async () => {
    const pool = makeFakePool()
    const service = new UsersService(pool as never, accounts as never)
    await service.ensureFromSso('dev2@cn.example.com', 'Li Dev', 'Viewer')
    await service.ensureFromSso('dev2@cn.example.com', 'Li Dev (renamed)', 'Admin')
    expect(pool.rows).toHaveLength(1)
    expect(pool.rows[0].name).toBe('Li Dev')
    expect(pool.rows[0].role).toBe('Viewer')
  })
})

// F-01 remediation: retirement is a soft-cancel write (the governance envelope refuses destructive
// action names outright), so the row is marked archived and drops out of the roster rather than
// being deleted. `remove()` keeps its name — it is the route handler's verb — but must no longer
// issue a DELETE.
describe('UsersService.remove — soft archive', () => {
  it('marks the row archived instead of deleting it', async () => {
    const { pool, service } = await bootstrapped()
    await service.remove(1)
    expect(pool.rows).toHaveLength(demoAccounts.length)
    expect(pool.rows.find((u) => u.id === 1)?.archived_at).toBeTruthy()
  })

  it('revokes the sessions of the archived member', async () => {
    const { pool, service } = await bootstrapped()
    await service.remove(1)
    expect(revoked).toEqual([pool.rows.find((u) => u.id === 1)?.email])
  })

  it('revokes nothing when the row is not archived (404)', async () => {
    const { service } = await bootstrapped()
    await expect(service.remove(999)).rejects.toBeInstanceOf(NotFoundException)
    expect(revoked).toEqual([])
  })

  it('hides an archived row from findAll()', async () => {
    const { service } = await bootstrapped()
    await service.remove(1)
    expect((await service.findAll()).map((u) => u.id)).toEqual([2, 3, 4])
  })

  it('throws NotFoundException when the row is already archived', async () => {
    const { service } = await bootstrapped()
    await service.remove(1)
    await expect(service.remove(1)).rejects.toBeInstanceOf(NotFoundException)
  })

  it('bootstrap adds the archived_at column', async () => {
    const { pool } = await bootstrapped()
    expect(pool.queries.some((q) => q.includes('archived_at'))).toBe(true)
  })
})
