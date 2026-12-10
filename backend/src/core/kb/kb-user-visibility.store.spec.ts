import { KbUserVisibilityStore } from './kb-user-visibility.store'

const fakePool = () => {
  const calls: { text: string; values?: unknown[] }[] = []
  const rows: { username: string; doc_id: string; source: string }[] = []
  return {
    calls,
    rows,
    pool: {
      query: (text: string, values?: unknown[]) => {
        calls.push({ text, values })
        const t = text.trim()
        if (t.startsWith('DELETE FROM kb_user_visibility')) {
          const [source] = values as string[]
          const remaining = rows.filter((r) => r.source !== source)
          rows.length = 0
          rows.push(...remaining)
          return Promise.resolve({ rows: [] })
        }
        if (t.startsWith('INSERT INTO kb_user_visibility')) {
          const [username, docId, source] = values as string[]
          // The conflict target is read off the statement rather than hard-coded, so this fake
          // cannot silently disagree with the key the DDL declares — which is exactly how the
          // (username, doc_id) key went unnoticed.
          const target = /ON CONFLICT \(([^)]*)\)/.exec(t)?.[1] ?? ''
          const key = target.split(',').map((c) => c.trim())
          const incoming: Record<string, string> = {
            username,
            doc_id: docId,
            source,
          }
          if (
            !rows.some((r) => key.every((c) => (r as Record<string, string>)[c] === incoming[c]))
          ) {
            rows.push({ username, doc_id: docId, source })
          }
          return Promise.resolve({ rows: [] })
        }
        if (t.startsWith('SELECT username, doc_id FROM kb_user_visibility')) {
          const [source] = values as string[]
          return Promise.resolve({ rows: rows.filter((r) => r.source === source) })
        }
        return Promise.resolve({ rows: [] })
      },
    },
  }
}

describe('KbUserVisibilityStore', () => {
  it('ensureTable creates kb_user_visibility idempotently with the (username, doc_id, source) key', async () => {
    const f = fakePool()
    await new KbUserVisibilityStore(f.pool as never).ensureTable()
    expect(f.calls[0].text).toMatch(/CREATE TABLE IF NOT EXISTS kb_user_visibility/)
    expect(f.calls[0].text).toMatch(/PRIMARY KEY \(username, doc_id, source\)/)
  })

  it('ensureTable widens the key of a table created before source was part of it', async () => {
    const f = fakePool()
    await new KbUserVisibilityStore(f.pool as never).ensureTable()
    const migration = f.calls.find((c) => c.text.includes('DROP CONSTRAINT'))
    expect(migration).toBeDefined()
    expect(migration?.text).toMatch(/PRIMARY KEY \(username, doc_id, source\)/)
  })

  // A doc_id is source-prefixed by convention today, so the two sources rarely collide in practice —
  // but the key decides what the table CAN hold, and with source outside it the second source's row
  // was discarded by ON CONFLICT DO NOTHING and loadAll(source) could never return it. The mirror
  // then restores a smaller grant set than the in-memory truth it exists to mirror, which is an
  // authorization loss on the next boot.
  it('stores the same (username, doc_id) for two sources independently', async () => {
    const f = fakePool()
    const store = new KbUserVisibilityStore(f.pool as never)
    await store.ensureTable()
    await store.replaceForSource('gitlab', [{ username: 'wang', docId: 'shared-doc' }])
    await store.replaceForSource('erpnext', [{ username: 'wang', docId: 'shared-doc' }])
    expect(await store.loadAll('gitlab')).toEqual([{ username: 'wang', docId: 'shared-doc' }])
    expect(await store.loadAll('erpnext')).toEqual([{ username: 'wang', docId: 'shared-doc' }])
  })

  it('replaceForSource wipes the source and writes the new rows', async () => {
    const f = fakePool()
    const store = new KbUserVisibilityStore(f.pool as never)
    await store.replaceForSource('gitlab', [{ username: 'wang', docId: 'gitlab:a' }])
    await store.replaceForSource('gitlab', [{ username: 'wang', docId: 'gitlab:b' }])
    expect(await store.loadAll('gitlab')).toEqual([{ username: 'wang', docId: 'gitlab:b' }])
  })

  // Every other case here replaces one source with exactly one row, so "wrote the rows" and "wrote
  // rows[0]" are indistinguishable. A mirror that dropped the rest silently loses grants: the row set is
  // what a fresh boot restores before the first refresh completes, so the loss is an authorization loss.
  // No ORDER BY on the read, so membership is asserted, not order.
  it('replaceForSource writes every grant row, not just the first', async () => {
    const f = fakePool()
    const store = new KbUserVisibilityStore(f.pool as never)
    const grants = [
      { username: 'wang', docId: 'gitlab:a' },
      { username: 'becker', docId: 'gitlab:a' },
      { username: 'wang', docId: 'gitlab:b' },
    ]
    await store.replaceForSource('gitlab', grants)
    const loaded = await store.loadAll('gitlab')
    expect(loaded).toHaveLength(grants.length)
    expect(loaded).toEqual(expect.arrayContaining(grants))
  })

  it('replaceForSource never touches another source', async () => {
    const f = fakePool()
    const store = new KbUserVisibilityStore(f.pool as never)
    await store.replaceForSource('gitlab', [{ username: 'wang', docId: 'gitlab:a' }])
    await store.replaceForSource('erpnext', [{ username: 'becker', docId: 'erpnext:x' }])
    expect(await store.loadAll('gitlab')).toEqual([{ username: 'wang', docId: 'gitlab:a' }])
  })

  it('loadAll returns [] for a source with no rows', async () => {
    const f = fakePool()
    expect(await new KbUserVisibilityStore(f.pool as never).loadAll('erpnext')).toEqual([])
  })
})
