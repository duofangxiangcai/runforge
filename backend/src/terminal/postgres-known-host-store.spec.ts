import { PostgresKnownHostStore } from './postgres-known-host-store'

interface Row {
  owner: string
  host: string
  key: string
  created_at: string
}

function makeFakePool() {
  const table: Row[] = []
  return {
    table,
    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim().toLowerCase()
      if (s.startsWith('create table')) return { rows: [], rowCount: 0 }
      if (s.startsWith('insert into terminal_known_host')) {
        const [owner, host, key, created_at] = params as string[]
        const existing = table.find((r) => r.owner === owner && r.host === host)
        if (existing) existing.key = key
        else table.push({ owner, host, key, created_at })
        return { rows: [], rowCount: 1 }
      }
      if (s.startsWith('select key')) {
        const [owner, host] = params as string[]
        const r = table.find((x) => x.owner === owner && x.host === host)
        return { rows: r ? [{ key: r.key }] : [], rowCount: r ? 1 : 0 }
      }
      throw new Error(`unexpected query: ${sql}`)
    },
  }
}

const NOW = '2026-06-09T00:00:00.000Z'

describe('PostgresKnownHostStore', () => {
  it('round-trips a trusted key and isolates owners', async () => {
    const pool = makeFakePool()
    const s = new PostgresKnownHostStore(pool as never)
    await s.onApplicationBootstrap()
    await s.trust('wang', 'h1', 'KEYA', NOW)
    expect(await s.get('wang', 'h1')).toBe('KEYA')
    expect(await s.get('becker', 'h1')).toBeUndefined()
    expect(await s.get('wang', 'h2')).toBeUndefined()
  })

  it('upserts on re-trust', async () => {
    const pool = makeFakePool()
    const s = new PostgresKnownHostStore(pool as never)
    await s.trust('wang', 'h1', 'KEYA', NOW)
    await s.trust('wang', 'h1', 'KEYB', NOW)
    expect(await s.get('wang', 'h1')).toBe('KEYB')
    expect(pool.table).toHaveLength(1)
  })
})
