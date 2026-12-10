import { PostgresProfileStore } from './postgres-profile-store'
import type { ProfileInput } from './connection-profile'

interface Row {
  id: string
  owner: string
  label: string
  host: string
  port: number
  ssh_user: string
  auth_method: string
  auth_ref: string
  host_key_policy: string
  // Real `pg` hands timestamptz back as a Date (no custom parser is installed), so the fake does too.
  created_at: Date
  updated_at: Date
}

function makeFakePool() {
  const table: Row[] = []
  const log: string[] = []
  return {
    table,
    log,
    async query(sql: string, params: unknown[] = []) {
      log.push(sql.trim().split(/\s+/)[0].toLowerCase())
      const s = sql.trim().toLowerCase()
      if (s.startsWith('create table') || s.startsWith('create index')) {
        return { rows: [], rowCount: 0 }
      }
      if (s.startsWith('insert into connection_profile')) {
        const [
          id,
          owner,
          label,
          host,
          port,
          ssh_user,
          auth_method,
          auth_ref,
          host_key_policy,
          created_at,
          updated_at,
        ] = params as never[]
        table.push({
          id,
          owner,
          label,
          host,
          port,
          ssh_user,
          auth_method,
          auth_ref,
          host_key_policy,
          created_at: new Date(created_at),
          updated_at: new Date(updated_at),
        })
        return { rows: [table[table.length - 1]], rowCount: 1 }
      }
      if (s.startsWith('select') && s.includes('where id =')) {
        const [id, owner] = params as string[]
        const r = table.find((x) => x.id === id && x.owner === owner)
        return { rows: r ? [r] : [], rowCount: r ? 1 : 0 }
      }
      if (s.startsWith('select')) {
        const [owner] = params as string[]
        return { rows: table.filter((x) => x.owner === owner), rowCount: 0 }
      }
      if (s.startsWith('update connection_profile')) {
        const [
          label,
          host,
          port,
          ssh_user,
          auth_method,
          auth_ref,
          host_key_policy,
          updated_at,
          id,
          owner,
        ] = params as never[]
        const r = table.find((x) => x.id === id && x.owner === owner)
        if (r)
          Object.assign(r, {
            label,
            host,
            port,
            ssh_user,
            auth_method,
            auth_ref,
            host_key_policy,
            updated_at: new Date(updated_at),
          })
        return { rows: r ? [r] : [], rowCount: r ? 1 : 0 }
      }
      if (s.startsWith('delete from connection_profile')) {
        const [id, owner] = params as string[]
        const i = table.findIndex((x) => x.id === id && x.owner === owner)
        if (i >= 0) table.splice(i, 1)
        return { rows: [], rowCount: i >= 0 ? 1 : 0 }
      }
      throw new Error(`unexpected query: ${sql}`)
    },
  }
}

const DRAFT: ProfileInput = {
  label: 'Build',
  host: 'build01',
  port: 22,
  sshUser: 'ci',
  authMethod: 'key',
  authRef: 'ssh-build01',
  hostKeyPolicy: 'strict',
}
const NOW = '2026-06-09T00:00:00.000Z'

describe('PostgresProfileStore', () => {
  it('creates and reads back an owner-scoped profile', async () => {
    const pool = makeFakePool()
    const store = new PostgresProfileStore(pool as never)
    await store.onApplicationBootstrap()

    const created = await store.create('wang', DRAFT, NOW)
    expect(created.id).toMatch(/^prof-/)
    expect(created.owner).toBe('wang')

    const got = await store.get('wang', created.id)
    expect(got.host).toBe('build01')
    expect(await store.list('wang')).toHaveLength(1)
  })

  it("does not leak another owner's profile (404 on cross-owner get)", async () => {
    const pool = makeFakePool()
    const store = new PostgresProfileStore(pool as never)
    const created = await store.create('wang', DRAFT, NOW)
    await expect(store.get('becker', created.id)).rejects.toThrow(/not found/i)
    expect(await store.list('becker')).toHaveLength(0)
  })

  it('updates and deletes owner-scoped', async () => {
    const pool = makeFakePool()
    const store = new PostgresProfileStore(pool as never)
    const created = await store.create('wang', DRAFT, NOW)
    const updated = await store.update('wang', created.id, { ...DRAFT, label: 'Renamed' }, NOW)
    expect(updated.label).toBe('Renamed')
    await store.remove('wang', created.id)
    expect(await store.list('wang')).toHaveLength(0)
  })

  it('returns timestamps as ISO strings, not the Date objects pg hands back', async () => {
    const pool = makeFakePool()
    const store = new PostgresProfileStore(pool as never)
    const created = await store.create('wang', DRAFT, NOW)
    expect(created.createdAt).toBe(NOW)
    const [listed] = await store.list('wang')
    expect(listed.createdAt).toBe(NOW)
    expect(typeof (await store.get('wang', created.id)).updatedAt).toBe('string')
  })

  it('returns the persisted row from the write itself, without a follow-up select', async () => {
    const pool = makeFakePool()
    const store = new PostgresProfileStore(pool as never)
    const created = await store.create('wang', { ...DRAFT, extra: 'x' } as ProfileInput, NOW)
    expect(created).not.toHaveProperty('extra')
    pool.log.length = 0
    const later = '2026-06-10T00:00:00.000Z'
    const updated = await store.update('wang', created.id, { ...DRAFT, label: 'Renamed' }, later)
    expect(pool.log).toEqual(['update'])
    expect(updated).toMatchObject({ label: 'Renamed', createdAt: NOW, updatedAt: later })
  })

  it('fails loudly on a row whose enum column holds an impossible value', async () => {
    const pool = makeFakePool()
    const store = new PostgresProfileStore(pool as never)
    const created = await store.create('wang', DRAFT, NOW)
    pool.table[0].auth_method = 'totp'
    await expect(store.get('wang', created.id)).rejects.toThrow(/invalid auth_method/)
  })
})
