import { InMemoryKnownHostStore } from './known-host-store'

const NOW = '2026-06-09T00:00:00.000Z'

describe('InMemoryKnownHostStore', () => {
  it('remembers a trusted key per owner+host', async () => {
    const s = new InMemoryKnownHostStore()
    expect(await s.get('wang', 'h1')).toBeUndefined()
    await s.trust('wang', 'h1', 'KEYA', NOW)
    expect(await s.get('wang', 'h1')).toBe('KEYA')
    expect(await s.get('becker', 'h1')).toBeUndefined()
  })

  it('overwrites the key on re-trust (tofu refresh)', async () => {
    const s = new InMemoryKnownHostStore()
    await s.trust('wang', 'h1', 'KEYA', NOW)
    await s.trust('wang', 'h1', 'KEYB', NOW)
    expect(await s.get('wang', 'h1')).toBe('KEYB')
  })

  it('keeps (owner, host) pairs apart even when the values contain the old space delimiter', async () => {
    const s = new InMemoryKnownHostStore()
    await s.trust('a b', 'c', 'KEYA', NOW)
    expect(await s.get('a', 'b c')).toBeUndefined()
  })
})
