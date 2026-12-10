import {
  kbOwnerOf,
  loadKbOwners,
  openOwnerSlots,
  validateKbOwners,
  type KbOwners,
} from './kb-owners'

const valid = (): KbOwners => ({
  version: 1,
  layers: {
    L1: { owner: 'unassigned' },
    L2: { owner: 'unassigned' },
    L3: { owner: 'unassigned' },
    machinery: { owner: 'unassigned' },
    L5: { owner: 'unassigned' },
  },
  wikis: [{ wiki: 'w', kbOwner: 'unassigned', products: ['p'] }],
})

describe('kb-owners', () => {
  it('accepts the committed mapping', () => {
    expect(() => loadKbOwners()).not.toThrow()
  })

  it('accepts a mapping with an owner set', () => {
    const doc = valid()
    doc.layers.L3.owner = 'someone'
    expect(validateKbOwners(doc)).toEqual([])
  })

  it('reports every problem in one pass', () => {
    const doc = valid() as unknown as Record<string, unknown>
    const layers = doc.layers as Record<string, unknown>
    doc.version = 2
    delete layers.L1
    layers.L9 = { owner: 'x' }
    layers.L2 = { owner: '' }
    doc.wikis = [
      { wiki: 'w', kbOwner: ' x', products: [''] },
      { wiki: 'w', kbOwner: 'y', products: [] },
    ]
    expect(validateKbOwners(doc)).toEqual(
      expect.arrayContaining([
        'version must be 1',
        'layers.L1 is missing',
        'layers.L9 is not a known layer',
        expect.stringContaining('layers.L2'),
        expect.stringContaining('wikis[0]: owner'),
        'wikis[0]: products must be a list of non-empty strings',
        'wikis[1]: wiki "w" appears twice',
      ]),
    )
  })

  it('rejects non-objects and a missing wiki list', () => {
    expect(validateKbOwners(null)).toEqual(['the mapping must be an object'])
    const doc = valid() as unknown as Record<string, unknown>
    doc.wikis = 'x'
    expect(validateKbOwners(doc)).toContain('wikis must be a list')
  })

  it('throws with the list of problems from loadKbOwners', () => {
    expect(() => loadKbOwners({ version: 1 })).toThrow('layers.L1 is missing')
  })

  it('lists open slots and resolves an owner only when one is set', () => {
    const doc = valid()
    expect(openOwnerSlots(doc)).toEqual([
      'layer L1',
      'layer L2',
      'layer L3',
      'layer machinery',
      'layer L5',
      'wiki w',
    ])
    expect(kbOwnerOf(doc, 'w')).toBeUndefined()
    doc.wikis[0].kbOwner = 'someone'
    expect(kbOwnerOf(doc, 'w')).toBe('someone')
    expect(kbOwnerOf(doc, 'nope')).toBeUndefined()
  })
})
