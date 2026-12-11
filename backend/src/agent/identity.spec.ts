import { resolveIdentity, type IdentityAlias } from './identity'

const TABLE: readonly IdentityAlias[] = [
  {
    person: 'lorin',
    usernames: ['alice'],
    emails: ['alice@example.com'],
    displayNames: ['Alice Example'],
  },
  {
    person: 'leon',
    usernames: ['bob'],
    emails: ['bob@example.com'],
    displayNames: ['Bob Example'],
  },
]

describe('resolving an identity onto one shape', () => {
  it('resolves a bare username', () => {
    expect(resolveIdentity('alice', TABLE)).toEqual({
      kind: 'resolved',
      person: 'lorin',
      via: 'username',
    })
  })

  it('resolves a display name lifted from a commit trailer', () => {
    expect(resolveIdentity('Alice Example', TABLE)).toEqual({
      kind: 'resolved',
      person: 'lorin',
      via: 'display-name',
    })
  })

  it('ignores case and surrounding whitespace', () => {
    expect(resolveIdentity('  ALICE EXAMPLE ', TABLE)).toMatchObject({
      kind: 'resolved',
      person: 'lorin',
    })
  })

  it('reports ambiguity rather than picking, when two spellings disagree', () => {
    const conflicting: readonly IdentityAlias[] = [
      { person: 'lorin', usernames: [], emails: ['alice@example.com'], displayNames: [] },
      { person: 'leon', usernames: [], emails: [], displayNames: ['alice@example.com'] },
    ]
    const r = resolveIdentity('alice@example.com', conflicting)
    expect(r.kind).toBe('ambiguous')
    if (r.kind !== 'ambiguous') throw new Error('unreachable')
    expect([...r.candidates].sort()).toEqual(['leon', 'lorin'])
  })

  it('reports an unrecognised spelling as unknown, carrying the raw text', () => {
    expect(resolveIdentity('someone-else', TABLE)).toEqual({ kind: 'unknown', raw: 'someone-else' })
  })

  it('does not collapse unknown into ambiguous', () => {
    expect(resolveIdentity('nobody', TABLE).kind).not.toBe('ambiguous')
  })
})
