import { RelayTextTranslationStore } from './relay-text-translation.store'

describe('RelayTextTranslationStore.getMany', () => {
  // Postgres refuses a statement with more than 65535 bind parameters. A per-key placeholder list
  // grew by two per key, so a large enough read failed whole; two array parameters never grow.
  it('binds two array parameters however many keys it is handed', async () => {
    const query = jest.fn(async () => ({
      rows: [{ text_hash: 'h1', lang: 'de', text: 'Hallo' }],
    }))
    const store = new RelayTextTranslationStore({ query } as never)
    const keys = Array.from({ length: 40_000 }, (_, i) => ({ hash: `h${i}`, lang: 'de' }))

    const found = await store.getMany(keys)

    const [, params] = query.mock.calls[0] as unknown as [string, unknown[]]
    expect(params).toHaveLength(2)
    expect(params[0] as string[]).toHaveLength(40_000)
    expect(found.get('h1:de')).toBe('Hallo')
  })
})
