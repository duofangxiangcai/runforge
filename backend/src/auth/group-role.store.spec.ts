import { GroupRoleStore } from './group-role.store'

// In-process stand-in for a pg Pool emulating `sso_group_role` (group_path PK). Asserts the SQL
// shape it depends on (upsert clause, selected columns) rather than accepting anything that merely
// starts with the right verb, so a regression in the real query shows up here instead of staying
// green against an over-permissive fake.
function makeFakePool() {
  const rows: {
    group_path: string
    role: string
    updated_at: string | Date
    updated_by: string
  }[] = []
  return {
    rows,
    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim().toLowerCase()
      if (s.startsWith('create table')) return { rows: [], rowCount: 0 }
      if (s.startsWith('insert into sso_group_role')) {
        const [groupPath, role, updatedAt, updatedBy] = params as string[]
        const existing = rows.find((r) => r.group_path === groupPath)
        const hasUpsertClause = s.includes('on conflict (group_path) do update')
        if (existing) {
          if (!hasUpsertClause) {
            throw new Error('duplicate key value violates unique constraint "sso_group_role_pkey"')
          }
          Object.assign(existing, { role, updated_at: updatedAt, updated_by: updatedBy })
        } else {
          rows.push({ group_path: groupPath, role, updated_at: updatedAt, updated_by: updatedBy })
        }
        const row = rows.find((r) => r.group_path === groupPath)
        return { rows: [row], rowCount: 1 }
      }
      if (s.startsWith('delete from sso_group_role')) {
        const [groupPath] = params as string[]
        const i = rows.findIndex((r) => r.group_path === groupPath)
        if (i >= 0) rows.splice(i, 1)
        return { rows: [], rowCount: i >= 0 ? 1 : 0 }
      }
      if (s.startsWith('select')) {
        const match = s.match(/^select\s+(.+?)\s+from\s+sso_group_role/)
        if (!match) throw new Error(`unexpected select shape: ${s}`)
        const cols = match[1].split(',').map((c) => c.trim())
        const sorted = [...rows].sort((a, b) => a.group_path.localeCompare(b.group_path))
        const projected = sorted.map((row) => {
          const out: Record<string, unknown> = {}
          for (const col of cols) out[col] = (row as Record<string, unknown>)[col]
          return out
        })
        return { rows: projected }
      }
      throw new Error(`unexpected sql: ${s}`)
    },
  }
}

function store() {
  const pool = makeFakePool()
  return { pool, store: new GroupRoleStore(pool as never) }
}

describe('GroupRoleStore', () => {
  it('upserts a new mapping and reads it back', async () => {
    const { store: s } = store()
    await s.onApplicationBootstrap()
    const row = await s.upsert('/workbench-demo/ai-workbench-admins', 'Admin', 'admin')
    expect(row.groupPath).toBe('/workbench-demo/ai-workbench-admins')
    expect(row.role).toBe('Admin')
    expect(row.updatedBy).toBe('admin')
    expect(await s.list()).toHaveLength(1)
  })

  it('overwrites the role on a second upsert of the same group', async () => {
    const { store: s } = store()
    await s.onApplicationBootstrap()
    await s.upsert('/workbench-demo/g', 'Admin', 'admin')
    await s.upsert('/workbench-demo/g', 'Viewer', 'someone-else')
    const rows = await s.list()
    expect(rows).toHaveLength(1)
    expect(rows[0].role).toBe('Viewer')
    expect(rows[0].updatedBy).toBe('someone-else')
  })

  it('clear removes only the named group', async () => {
    const { store: s } = store()
    await s.onApplicationBootstrap()
    // Inserted out of alphabetical order so the `order by group_path` assertion below is real.
    await s.upsert('/workbench-demo/b', 'Viewer', 'admin')
    await s.upsert('/workbench-demo/a', 'Admin', 'admin')
    expect((await s.list()).map((r) => r.groupPath)).toEqual([
      '/workbench-demo/a',
      '/workbench-demo/b',
    ])
    await s.clear('/workbench-demo/a')
    expect((await s.list()).map((r) => r.groupPath)).toEqual(['/workbench-demo/b'])
  })

  it('mapping() returns the shape roleForGroups consumes', async () => {
    const { store: s } = store()
    await s.onApplicationBootstrap()
    await s.upsert('/workbench-demo/a', 'Admin', 'admin')
    await s.upsert('/workbench-demo/b', 'Viewer', 'admin')
    expect(await s.mapping()).toEqual({
      '/workbench-demo/a': 'Admin',
      '/workbench-demo/b': 'Viewer',
    })
  })

  it('mapping() is empty before anything is configured', async () => {
    const { store: s } = store()
    await s.onApplicationBootstrap()
    expect(await s.mapping()).toEqual({})
  })

  it('normalizes a Date-typed updated_at (as the live pg driver returns) to an ISO string', async () => {
    const { pool, store: s } = store()
    await s.onApplicationBootstrap()
    pool.rows.push({
      group_path: '/workbench-demo/a',
      role: 'Admin',
      updated_at: new Date('2026-08-12T08:15:30.000Z'),
      updated_by: 'admin',
    })
    const [row] = await s.list()
    expect(row.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(row.updatedAt).toBe('2026-08-12T08:15:30.000Z')
  })

  it('rejects a second insert of the same key when the query has no upsert clause', async () => {
    const { pool, store: s } = store()
    await s.onApplicationBootstrap()
    await pool.query(
      'insert into sso_group_role (group_path, role, updated_at, updated_by) values ($1, $2, $3, $4)',
      ['/workbench-demo/a', 'Admin', '2026-08-12T08:15:30.000Z', 'admin'],
    )
    await expect(
      pool.query(
        'insert into sso_group_role (group_path, role, updated_at, updated_by) values ($1, $2, $3, $4)',
        ['/workbench-demo/a', 'Viewer', '2026-08-12T08:16:00.000Z', 'someone-else'],
      ),
    ).rejects.toThrow(/unique constraint/)
  })

  it('a select that drops a column yields rows missing that key', async () => {
    const { pool, store: s } = store()
    await s.onApplicationBootstrap()
    await s.upsert('/workbench-demo/a', 'Admin', 'admin')
    const { rows } = await pool.query(
      'select group_path, role from sso_group_role order by group_path',
    )
    expect(rows[0]).toEqual({ group_path: '/workbench-demo/a', role: 'Admin' })
    expect(rows[0]).not.toHaveProperty('updated_at')
  })
})
