import { KbSourceStateStore } from './kb-source-state.store'

const fakePool = () => {
  const calls: { text: string; values?: unknown[] }[] = []
  let next: { rows: unknown[] } = { rows: [] }
  return {
    calls,
    setRows: (rows: unknown[]) => {
      next = { rows }
    },
    pool: {
      query: (text: string, values?: unknown[]) => {
        calls.push({ text, values })
        return Promise.resolve(next)
      },
    },
  }
}

describe('KbSourceStateStore', () => {
  it('ensureTable creates kb_source_state idempotently, keyed by source', async () => {
    const f = fakePool()
    await new KbSourceStateStore(f.pool as never).ensureTable()
    expect(f.calls[0].text).toMatch(/CREATE TABLE IF NOT EXISTS kb_source_state/)
    expect(f.calls[0].text).toMatch(/source\s+text PRIMARY KEY/)
  })

  it('load returns null on miss and maps a row on hit', async () => {
    const f = fakePool()
    const store = new KbSourceStateStore(f.pool as never)
    expect(await store.load('gitlab')).toBeNull()
    f.setRows([
      {
        source: 'gitlab',
        content_fingerprint: 'sha-1',
        acl_fingerprint: 'acl-1',
        last_synced_at: new Date('2026-07-01T00:00:00Z'),
      },
    ])
    expect(await store.load('gitlab')).toEqual({
      source: 'gitlab',
      contentFingerprint: 'sha-1',
      aclFingerprint: 'acl-1',
      lastSyncedAt: '2026-07-01T00:00:00.000Z',
    })
  })

  it('load maps a null last_synced_at through as null', async () => {
    const f = fakePool()
    f.setRows([
      { source: 'erpnext', content_fingerprint: '', acl_fingerprint: '', last_synced_at: null },
    ])
    expect((await new KbSourceStateStore(f.pool as never).load('erpnext'))?.lastSyncedAt).toBeNull()
  })

  it('save upserts on the source key', async () => {
    const f = fakePool()
    await new KbSourceStateStore(f.pool as never).save({
      source: 'gitlab',
      contentFingerprint: 'sha-2',
      aclFingerprint: 'acl-2',
      lastSyncedAt: '2026-07-02T00:00:00Z',
    })
    expect(f.calls[0].text).toMatch(/ON CONFLICT \(source\) DO UPDATE/)
    expect(f.calls[0].values).toEqual(['gitlab', 'sha-2', 'acl-2', '2026-07-02T00:00:00Z'])
  })
})
