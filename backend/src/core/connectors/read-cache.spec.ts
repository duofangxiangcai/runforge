import { ReadCache } from './read-cache'

describe('ReadCache', () => {
  it('produces a stable key regardless of arg key order', () => {
    const a = ReadCache.key('erpnext-relay', 'erpnext.relay.read', { id: 'x', n: 1 })
    const b = ReadCache.key('erpnext-relay', 'erpnext.relay.read', { n: 1, id: 'x' })
    expect(a).toBe(b)
  })

  it('misses, then hits within the TTL', () => {
    let now = 1000
    const cache = new ReadCache({ ttlMs: 100, clock: () => now })
    const key = ReadCache.key('c', 't', { id: '1' })
    expect(cache.get(key).hit).toBe(false)
    cache.set(key, { v: 42 })
    expect(cache.get(key)).toEqual({ hit: true, value: { v: 42 } })
    now = 1099
    expect(cache.get(key).hit).toBe(true)
  })

  it('expires after the TTL elapses', () => {
    let now = 0
    const cache = new ReadCache({ ttlMs: 100, clock: () => now })
    const key = ReadCache.key('c', 't', undefined)
    cache.set(key, 1)
    now = 100 // expiresAt is 100; <= now => expired
    expect(cache.get(key).hit).toBe(false)
    expect(cache.size).toBe(0) // expired entry is evicted on read
  })

  it('invalidates only the writing connector’s entries', () => {
    const cache = new ReadCache({ ttlMs: 10_000, clock: () => 0 })
    cache.set(ReadCache.key('erpnext-relay', 'a', {}), 1)
    cache.set(ReadCache.key('erpnext-relay', 'b', {}), 2)
    cache.set(ReadCache.key('gitlab', 'c', {}), 3)
    const dropped = cache.invalidateConnector('erpnext-relay')
    expect(dropped).toBe(2)
    expect(cache.get(ReadCache.key('gitlab', 'c', {})).hit).toBe(true)
    expect(cache.size).toBe(1)
  })

  it('takes the request time per call: fresh strictly inside the TTL, expired at the boundary', () => {
    const cache = new ReadCache({ ttlMs: 60_000 })
    cache.set('k', 'v', 1_000)
    expect(cache.get('k', 60_999)).toEqual({ hit: true, value: 'v' })
    expect(cache.get('k', 61_000).hit).toBe(false)
  })

  it('retainStale keeps an expired entry for peekStale; default drops it', () => {
    const keep = new ReadCache({ ttlMs: 10, retainStale: true })
    keep.set('k', 'v', 0)
    expect(keep.get('k', 10).hit).toBe(false)
    expect(keep.peekStale('k')).toBe('v')
    const drop = new ReadCache({ ttlMs: 10 })
    drop.set('k', 'v', 0)
    expect(drop.get('k', 10).hit).toBe(false)
    expect(drop.peekStale('k')).toBeUndefined()
  })
})
