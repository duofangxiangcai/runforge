import { PostgresTranslationStore } from './translation-store'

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

describe('PostgresTranslationStore', () => {
  it('ensureTable creates kb_translation idempotently with the (doc_id, lang) key', async () => {
    const f = fakePool()
    await new PostgresTranslationStore(f.pool as never).ensureTable()
    expect(f.calls[0].text).toMatch(/CREATE TABLE IF NOT EXISTS kb_translation/)
    expect(f.calls[0].text).toMatch(/PRIMARY KEY \(doc_id, lang\)/)
  })

  it('get returns null on miss and maps a row on hit', async () => {
    const f = fakePool()
    const store = new PostgresTranslationStore(f.pool as never)
    expect(await store.get('gitlab:a', 'zh')).toBeNull()
    f.setRows([
      {
        doc_id: 'gitlab:a',
        lang: 'zh',
        content_hash: 'h1',
        body: '# 你好',
        model: 'm',
        created_at: new Date('2026-06-10T00:00:00Z'),
      },
    ])
    expect(await store.get('gitlab:a', 'zh')).toEqual({
      docId: 'gitlab:a',
      lang: 'zh',
      contentHash: 'h1',
      body: '# 你好',
      model: 'm',
      createdAt: '2026-06-10T00:00:00.000Z',
    })
    expect(f.calls[1].values).toEqual(['gitlab:a', 'zh'])
  })

  it('upsert overwrites on (doc_id, lang) conflict', async () => {
    const f = fakePool()
    await new PostgresTranslationStore(f.pool as never).upsert({
      docId: 'gitlab:a',
      lang: 'de',
      contentHash: 'h2',
      body: 'Hallo',
      model: 'm',
    })
    expect(f.calls[0].text).toMatch(/ON CONFLICT \(doc_id, lang\) DO UPDATE/)
    expect(f.calls[0].values).toEqual(['gitlab:a', 'de', 'h2', 'Hallo', 'm'])
  })

  it('deleteForDoc removes every language row of a document', async () => {
    const f = fakePool()
    await new PostgresTranslationStore(f.pool as never).deleteForDoc('gitlab:a')
    expect(f.calls[0].text).toMatch(/DELETE FROM kb_translation WHERE doc_id = \$1/)
    expect(f.calls[0].values).toEqual(['gitlab:a'])
  })
})
