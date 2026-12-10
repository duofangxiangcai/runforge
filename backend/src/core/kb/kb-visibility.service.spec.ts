import { KbVisibilityService } from './kb-visibility.service'
import { visibleByFilter } from './kb-store'
import type { KbDocument, KbSource } from './kb-shape'

// Minimal KbDocument fixture — visibleByFilter only reads `id`/`source`, but the port is typed
// against the full shape, so fill the rest with inert placeholders.
function mkDoc(id: string, source: KbSource): KbDocument {
  return {
    id,
    source,
    url: `http://x/${id}`,
    title: { de: '', en: id, zh: '' },
    sourceLang: 'en',
    contentHash: id,
    sourceLastModified: '2026-01-01',
    ingestedAt: '2026-01-02T00:00:00.000Z',
    tombstoned: false,
    chunks: [],
  }
}

describe('KbVisibilityService', () => {
  it('is open by default for a source not in governedSources', () => {
    const v = new KbVisibilityService([])
    expect(v.isVisible('anyone', { id: 'gitlab:a', source: 'gitlab' })).toBe(true)
  })

  it('fails closed for a governed source until grants are applied', () => {
    const v = new KbVisibilityService(['gitlab'])
    expect(v.isVisible('wang', { id: 'gitlab:a', source: 'gitlab' })).toBe(false)
  })

  it('is visible only to a granted username, for a governed source', () => {
    const v = new KbVisibilityService(['gitlab'])
    v.applyGrants('gitlab', new Map([['wang', new Set(['gitlab:a'])]]))
    expect(v.isVisible('wang', { id: 'gitlab:a', source: 'gitlab' })).toBe(true)
    expect(v.isVisible('wang', { id: 'gitlab:b', source: 'gitlab' })).toBe(false)
    expect(v.isVisible('becker', { id: 'gitlab:a', source: 'gitlab' })).toBe(false)
  })

  it('a later applyGrants call for the same source replaces (not merges with) the prior round', () => {
    const v = new KbVisibilityService(['gitlab'])
    v.applyGrants('gitlab', new Map([['wang', new Set(['gitlab:a', 'gitlab:b'])]]))
    v.applyGrants('gitlab', new Map([['wang', new Set(['gitlab:a'])]])) // wang removed from project b
    expect(v.isVisible('wang', { id: 'gitlab:b', source: 'gitlab' })).toBe(false)
  })

  it('grants for one governed source never leak visibility into another', () => {
    const v = new KbVisibilityService(['gitlab', 'erpnext'])
    v.applyGrants('gitlab', new Map([['wang', new Set(['gitlab:a'])]]))
    expect(v.isVisible('wang', { id: 'erpnext:x', source: 'erpnext' })).toBe(false)
  })

  it('snapshot flattens the current grants for a source into rows; empty for an unset source', () => {
    const v = new KbVisibilityService(['gitlab'])
    v.applyGrants(
      'gitlab',
      new Map([
        ['wang', new Set(['gitlab:a', 'gitlab:b'])],
        ['becker', new Set(['gitlab:a'])],
      ]),
    )
    expect(
      v
        .snapshot('gitlab')
        .sort((a, b) => (a.username + a.docId).localeCompare(b.username + b.docId)),
    ).toEqual([
      { username: 'becker', docId: 'gitlab:a' },
      { username: 'wang', docId: 'gitlab:a' },
      { username: 'wang', docId: 'gitlab:b' },
    ])
    expect(v.snapshot('erpnext')).toEqual([])
  })

  it('restore seeds grants from persisted rows (boot hydration), equivalent to applyGrants', () => {
    const v = new KbVisibilityService(['gitlab'])
    v.restore('gitlab', [
      { username: 'wang', docId: 'gitlab:a' },
      { username: 'wang', docId: 'gitlab:b' },
    ])
    expect(v.isVisible('wang', { id: 'gitlab:a', source: 'gitlab' })).toBe(true)
    expect(v.isVisible('wang', { id: 'gitlab:b', source: 'gitlab' })).toBe(true)
    expect(v.isVisible('becker', { id: 'gitlab:a', source: 'gitlab' })).toBe(false)
  })

  it('flattens visibleDocIdsFor across multiple governed sources, and feeds visibleByFilter correctly', () => {
    const v = new KbVisibilityService(['gitlab', 'erpnext'])
    v.applyGrants('gitlab', new Map([['userA', new Set(['gitlab:proj/a'])]]))
    v.applyGrants(
      'erpnext',
      new Map([
        ['userA', new Set(['erpnext:hd/a'])],
        ['userB', new Set(['erpnext:hd/b'])],
      ]),
    )

    expect(v.governedSources()).toEqual(['gitlab', 'erpnext'])

    // userA is granted one doc id in each governed source; visibleDocIdsFor must flatten both.
    const userAIds = v.visibleDocIdsFor('userA')
    expect(userAIds.sort()).toEqual(['erpnext:hd/a', 'gitlab:proj/a'])

    // userB only appears in the erpnext round.
    expect(v.visibleDocIdsFor('userB')).toEqual(['erpnext:hd/b'])

    const filter = {
      governedSources: v.governedSources(),
      visibleDocIds: v.visibleDocIdsFor('userA'),
    }
    const canSee = visibleByFilter(filter)

    expect(canSee(mkDoc('gitlab:proj/a', 'gitlab'))).toBe(true)
    expect(canSee(mkDoc('erpnext:hd/a', 'erpnext'))).toBe(true)
    // userB's governed doc must stay hidden from userA.
    expect(canSee(mkDoc('erpnext:hd/b', 'erpnext'))).toBe(false)
    // A non-governed source is visible to everyone regardless of grants.
    expect(canSee(mkDoc('confluence:public/doc', 'confluence'))).toBe(true)
  })

  // design 2026-08-04 §6.1 — `hasGrantsFor` is the ONE fact that separates the fail-closed window
  // (nobody's grants computed yet → an outage) from a real ACL answer (computed, and it says no).
  // `isVisible` returning false cannot tell those apart, which is why this accessor exists.
  describe('hasGrantsFor', () => {
    it('is false for a governed source whose grants have never been applied', () => {
      expect(new KbVisibilityService(['gitlab']).hasGrantsFor('gitlab')).toBe(false)
    })

    it('is true once applyGrants ran — even when the snapshot grants nobody anything', () => {
      const v = new KbVisibilityService(['gitlab'])
      v.applyGrants('gitlab', new Map())
      // An empty snapshot is an ANSWER ("the source says nobody may see this"), not a missing one.
      // Keying on size instead of presence would report an honest denial as degradation.
      expect(v.hasGrantsFor('gitlab')).toBe(true)
      expect(v.isVisible('wang', { id: 'gitlab:a', source: 'gitlab' })).toBe(false)
    })

    it('is true after a boot restore from zero persisted rows', () => {
      const v = new KbVisibilityService(['gitlab'])
      v.restore('gitlab', [])
      expect(v.hasGrantsFor('gitlab')).toBe(true)
    })

    it('is per source — one source refreshing says nothing about another', () => {
      const v = new KbVisibilityService(['gitlab', 'erpnext'])
      v.applyGrants('gitlab', new Map([['wang', new Set(['gitlab:a'])]]))
      expect(v.hasGrantsFor('gitlab')).toBe(true)
      expect(v.hasGrantsFor('erpnext')).toBe(false)
    })
  })
})
