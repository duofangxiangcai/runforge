import { byCodeUnit } from './order.util'

describe('byCodeUnit', () => {
  // The whole point of the comparator: every call site that passes it used to pass nothing, and a
  // rewrite that changed the resulting order would have changed stored digests with it.
  it('produces the same order a bare sort() does', () => {
    const input = ['delta', 'Alpha', 'alpha', 'Beta', '_leading', 'Ätzend', '10', '9']
    expect([...input].sort(byCodeUnit)).toEqual([...input].sort())
  })

  it('orders by code unit, so uppercase precedes lowercase', () => {
    expect(['a', 'B'].sort(byCodeUnit)).toEqual(['B', 'a'])
    expect(byCodeUnit('a', 'B')).toBeGreaterThan(0)
  })

  // Not locale collation: a comparator that consulted the host's ICU data would make the digests
  // built on top of it (wiki fingerprint, descriptor revision, canonical declaration) differ
  // between machines, and every one of those is a skip-unchanged key.
  it('does not fold case the way locale collation does', () => {
    expect(byCodeUnit('a', 'A')).toBeGreaterThan(0)
    expect(byCodeUnit('A', 'a')).toBeLessThan(0)
  })

  it('reports equality for identical strings', () => {
    expect(byCodeUnit('same', 'same')).toBe(0)
  })
})
