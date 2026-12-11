import {
  buildSnapshot,
  commitTagView,
  tagPct,
  type CommitTagSnapshot,
  type RawTagCommit,
} from './commit-tag'

const COMMITS: RawTagCommit[] = [
  {
    authorEmail: 'Wang@cn.example.com',
    authorName: 'L. Wang',
    tagged: true,
    contribution: 'ai-reviewed',
  },
  { authorEmail: 'wang@cn.example.com', authorName: 'L. Wang', tagged: false },
  {
    authorEmail: 'becker@de.example.com',
    authorName: 'M. Becker',
    tagged: true,
    contribution: 'ai-auto',
  },
  {
    authorEmail: 'becker@de.example.com',
    authorName: 'M. Becker',
    tagged: true,
    contribution: 'human',
  }, // tagged, not AI
  { authorEmail: '', authorName: '', tagged: false }, // unattributable — org total only
]

describe('tagPct', () => {
  it('rounds to one decimal and is null when nothing measurable', () => {
    expect(tagPct(3, 4)).toBe(75)
    expect(tagPct(1, 3)).toBe(33.3)
    expect(tagPct(0, 0)).toBeNull()
  })
})

describe('buildSnapshot', () => {
  it('groups by lower-cased email and counts the org total over all commits', () => {
    const snap = buildSnapshot(COMMITS, '2026-06-23T06:00:00Z')
    // ai (ai-reviewed + ai-auto) ⊆ tagged ⊆ total; the `human`-tagged becker commit is tagged but not AI
    expect(snap.org).toEqual({ tagged: 3, ai: 2, total: 5 })
    const wang = snap.authors.find((a) => a.email === 'wang@cn.example.com')
    expect(wang).toEqual({
      email: 'wang@cn.example.com',
      name: 'L. Wang',
      tagged: 1,
      ai: 1,
      total: 2,
    })
    const becker = snap.authors.find((a) => a.email === 'becker@de.example.com')
    expect(becker).toEqual({
      email: 'becker@de.example.com',
      name: 'M. Becker',
      tagged: 2,
      ai: 1,
      total: 2,
    })
    // the empty-email commit counts toward the org total but produces no author row
    expect(snap.authors).toHaveLength(2)
  })
})

describe('commitTagView (role/identity gate)', () => {
  const snap: CommitTagSnapshot = buildSnapshot(COMMITS, '2026-06-23T06:00:00Z')

  it('Admin sees the org aggregate plus every author row', () => {
    const v = commitTagView(snap, true, null)
    expect(v.scope).toBe('org')
    expect(v.tagged).toBe(3)
    expect(v.ai).toBe(2) // org AI-contribution numerator (KPI #1)
    expect(v.total).toBe(5)
    expect(v.pct).toBe(60)
    expect(v.authors).toHaveLength(2)
  })

  it('a normal user sees only their own row, matched by email (case-insensitive)', () => {
    const v = commitTagView(snap, false, 'Wang@cn.example.com')
    expect(v.scope).toBe('self')
    expect(v.matched).toBe(true)
    expect(v.tagged).toBe(1)
    expect(v.ai).toBe(1) // only their own AI count
    expect(v.total).toBe(2)
    expect(v.pct).toBe(50)
    expect(v.authors).toBeUndefined() // never leaks other people's rows
  })

  it('a user with no matching email gets an empty self view (not an error, no leak)', () => {
    const v = commitTagView(snap, false, 'nobody@de.example.com')
    expect(v.scope).toBe('self')
    expect(v.matched).toBe(false)
    expect(v.tagged).toBe(0)
    expect(v.ai).toBe(0)
    expect(v.total).toBe(0)
    expect(v.pct).toBeNull()
    expect(v.authors).toBeUndefined()
  })

  it('a non-admin with no resolvable email also gets an empty self view', () => {
    const v = commitTagView(snap, false, null)
    expect(v.scope).toBe('self')
    expect(v.matched).toBe(false)
  })
})
