import { resolveIdentity } from './identity'
import { IDENTITY_TABLE } from './identity-table'

describe('the alias table', () => {
  it('gives every person a unique id', () => {
    const ids = IDENTITY_TABLE.map((a) => a.person)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('resolves no spelling to two people', () => {
    const spellings = IDENTITY_TABLE.flatMap((a) => [
      ...a.usernames,
      ...a.emails,
      ...a.displayNames,
    ])
    for (const s of spellings) {
      expect(resolveIdentity(s, IDENTITY_TABLE).kind).toBe('resolved')
    }
  })

  it('resolves the spellings this repository actually writes', () => {
    for (const s of ['Alice Example', 'alice', 'alice@example.com']) {
      expect(resolveIdentity(s, IDENTITY_TABLE)).toMatchObject({ kind: 'resolved' })
    }
  })

  // GitLab reports the developer by the account name `mmg`, and an approval whose
  // reviewer does not resolve is refused, so that spelling has to name malte.
  it('resolves the GitLab username mmg to malte', () => {
    expect(resolveIdentity('mmg', IDENTITY_TABLE)).toMatchObject({
      kind: 'resolved',
      person: 'malte',
    })
  })

  // Task 4 fix round 2 (F5). `real-executors.source.ts`'s `resolvePair` treats an EMPTY half of a
  // claim ('' after trim) as "not supplied" and lets the other half resolve alone — that is only
  // safe because `resolveIdentity('')` can never accidentally match a real person, and
  // `resolveIdentity` itself has no empty-needle guard (`identity.ts`). This pins the data
  // invariant that makes it safe: one stray '' in any alias list would make an author-less commit
  // silently resolve to that person as the sole executor.
  it('contains no empty or whitespace-only spelling', () => {
    const spellings = IDENTITY_TABLE.flatMap((a) => [
      ...a.usernames,
      ...a.emails,
      ...a.displayNames,
    ])
    for (const s of spellings) {
      expect(s.trim()).not.toBe('')
    }
  })
})
