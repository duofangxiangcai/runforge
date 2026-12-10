import { describe, it, expect } from 'vitest'
import { byCodeUnit } from './order'

describe('byCodeUnit', () => {
  // The rail sorts station ids with this so the same descriptor draws the same rail everywhere. A
  // comparator that read the browser's language settings would make the drawing depend on them.
  it('produces the same order a bare sort() does', () => {
    const input = ['s-delta', 'S-Alpha', 's-alpha', 'S-Beta', '_start', '10', '9']
    expect([...input].sort(byCodeUnit)).toEqual([...input].sort())
  })

  it('orders by code unit, so uppercase precedes lowercase', () => {
    expect(['a', 'B'].sort(byCodeUnit)).toEqual(['B', 'a'])
    expect(byCodeUnit('a', 'B')).toBeGreaterThan(0)
  })

  it('reports equality for identical strings', () => {
    expect(byCodeUnit('same', 'same')).toBe(0)
  })
})
