import { RelayTitleTranslationStore } from './relay-title-translation.store'

function fakePool() {
  const rows = new Map<string, Record<string, unknown>>()
  return {
    rows,
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (/^create table/i.test(sql)) return { rows: [] }
      if (/^insert/i.test(sql)) {
        const [hash, de, en, zh, model] = params
        rows.set(String(hash), { subject_hash: hash, de, en, zh, model })
        return { rows: [] }
      }
      if (/^select/i.test(sql) && /any\(\$1\)/.test(sql)) {
        const hashes = params[0] as string[]
        return { rows: hashes.flatMap((h) => (rows.has(h) ? [rows.get(h)] : [])) }
      }
      if (/^select/i.test(sql)) {
        const row = rows.get(String(params[0]))
        return { rows: row ? [row] : [] }
      }
      return { rows: [] }
    }),
  }
}

describe('RelayTitleTranslationStore', () => {
  it('returns null on miss, the row on hit', async () => {
    const pool = fakePool()
    const store = new RelayTitleTranslationStore(pool as never)
    expect(await store.get('h1')).toBeNull()
    await store.put('h1', { de: 'd', en: 'e', zh: 'z' }, 'claude')
    expect(await store.get('h1')).toEqual({ de: 'd', en: 'e', zh: 'z' })
  })

  // The ticket list asks for every title it shows, so the lookup is one round trip for the whole
  // page rather than one per row.
  it('reads many titles in one query and returns only the hits', async () => {
    const pool = fakePool()
    const store = new RelayTitleTranslationStore(pool as never)
    await store.put('h1', { de: 'd1', en: 'e1', zh: 'z1' }, 'claude')
    await store.put('h2', { de: 'd2', en: 'e2', zh: 'z2' }, 'claude')
    pool.query.mockClear()

    const hits = await store.getMany(['h1', 'h2', 'h3'])

    expect(pool.query).toHaveBeenCalledTimes(1)
    expect([...hits.keys()].sort()).toEqual(['h1', 'h2'])
    expect(hits.get('h2')).toEqual({ de: 'd2', en: 'e2', zh: 'z2' })
  })

  it('does not query for an empty list', async () => {
    const pool = fakePool()
    const store = new RelayTitleTranslationStore(pool as never)
    expect((await store.getMany([])).size).toBe(0)
    expect(pool.query).not.toHaveBeenCalled()
  })

  it('treats a failed read as a miss and skips a failed write instead of throwing', async () => {
    const pool = { query: jest.fn(async () => Promise.reject(new Error('pool exhausted'))) }
    const store = new RelayTitleTranslationStore(pool as never)
    const warn = jest.spyOn(store['logger'], 'warn').mockImplementation(() => undefined)

    await expect(store.get('h1')).resolves.toBeNull()
    await expect(store.getMany(['h1'])).resolves.toEqual(new Map())
    await expect(store.put('h1', { de: 'd', en: 'e', zh: 'z' }, 'm')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(3)
  })
})
