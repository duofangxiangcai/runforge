import { coverageView, pct, type CoverageSnapshot } from './coverage-snapshot'

const SNAP: CoverageSnapshot = {
  asOf: '2026-06-22T09:00:00Z',
  org: { covered: 132, total: 198 },
  authors: [
    { email: 'liyumeng@example.com', name: 'Li Yumeng', covered: 33, total: 44 },
    { email: 'chenjing@example.com', name: 'Chen Jing', covered: 11, total: 22 },
  ],
  repos: [{ path: 'workbench-demo/platform/jobmon', covered: 22, total: 33 }],
}

describe('pct', () => {
  it('rounds to one decimal and is null when nothing measurable', () => {
    expect(pct(132, 198)).toBe(66.7)
    expect(pct(33, 44)).toBe(75)
    expect(pct(0, 0)).toBeNull()
  })
})

describe('coverageView (role/identity gate)', () => {
  it('Admin sees the org aggregate plus every author row', () => {
    const v = coverageView(SNAP, true, null)
    expect(v.scope).toBe('org')
    expect(v.covered).toBe(132)
    expect(v.total).toBe(198)
    expect(v.pct).toBe(66.7)
    expect(v.authors).toHaveLength(2)
  })

  it('a normal user sees only their own row, matched by email (case-insensitive)', () => {
    const v = coverageView(SNAP, false, 'ChenJing@example.com')
    expect(v.scope).toBe('self')
    expect(v.matched).toBe(true)
    expect(v.covered).toBe(11)
    expect(v.total).toBe(22)
    expect(v.pct).toBe(50)
    expect(v.authors).toBeUndefined() // never leaks other people's rows
  })

  it('a user with no matching email gets an empty self view (not an error, no leak)', () => {
    const v = coverageView(SNAP, false, 'someone-else@example.com')
    expect(v.scope).toBe('self')
    expect(v.matched).toBe(false)
    expect(v.covered).toBe(0)
    expect(v.total).toBe(0)
    expect(v.pct).toBeNull()
    expect(v.authors).toBeUndefined()
  })

  it('a non-admin with no resolvable email also gets an empty self view', () => {
    const v = coverageView(SNAP, false, null)
    expect(v.scope).toBe('self')
    expect(v.matched).toBe(false)
  })
})
