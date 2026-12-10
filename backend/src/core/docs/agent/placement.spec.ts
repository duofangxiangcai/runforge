import { assertPlacement, MEMORY_LAYERS, placeOf, slugOf, type DocPiece } from './placement'
import { GENERAL_WIKI } from '../../kb/write/layer'
import type { CorpusPage } from '../../kb/write/write-shapes'

const piece = (over: Partial<DocPiece> = {}): DocPiece => ({
  wiki: 'sampleapp-b2c',
  topic: 'REST endpoint naming',
  layer: 'L3',
  text: 'A REST endpoint is named for the resource it returns.',
  ...over,
})

const corpusPage = (wiki: string, path: string, layer: CorpusPage['layer']): CorpusPage => ({
  wiki,
  path,
  layer,
  content: 'text',
})

describe('slugOf', () => {
  it('writes a topic as the kebab-case filename the conventions ask for', () => {
    expect(slugOf('REST endpoint naming')).toBe('rest-endpoint-naming')
    expect(slugOf('  Spring Modulith / module rules ')).toBe('spring-modulith-module-rules')
  })
})

describe('placeOf', () => {
  it('puts a guideline piece in the guideline tree of its own wiki', () => {
    expect(placeOf(piece(), [])).toEqual({
      wiki: 'sampleapp-b2c',
      path: 'guidelines/rest-endpoint-naming.md',
      layer: 'L3',
      existing: false,
    })
  })

  it('puts a project memory piece on the one memory page, not on a page per topic', () => {
    expect(placeOf(piece({ layer: 'L2' }), []).path).toBe('memory.md')
  })

  it('puts a global memory piece on the memory page of the general wiki', () => {
    expect(placeOf(piece({ wiki: GENERAL_WIKI, layer: 'L1' }), []).path).toBe('memory.md')
  })

  it('puts an L5 piece on a top-level page, because no rule claims the residue', () => {
    expect(placeOf(piece({ layer: 'L5' }), []).path).toBe('rest-endpoint-naming.md')
  })

  it('takes an existing page of the same layer over the path the table would build', () => {
    const corpus = [corpusPage('sampleapp-b2c', 'guidelines/rest/rest-endpoint-naming.md', 'L3')]
    expect(placeOf(piece(), corpus)).toEqual({
      wiki: 'sampleapp-b2c',
      path: 'guidelines/rest/rest-endpoint-naming.md',
      layer: 'L3',
      existing: true,
    })
  })

  it('ignores a page of the same name in another layer', () => {
    const corpus = [corpusPage('sampleapp-b2c', 'rest-endpoint-naming.md', 'L5')]
    expect(placeOf(piece(), corpus).path).toBe('guidelines/rest-endpoint-naming.md')
  })

  it('ignores a page of the same name in another wiki', () => {
    const corpus = [corpusPage(GENERAL_WIKI, 'guidelines/rest-endpoint-naming.md', 'L3')]
    expect(placeOf(piece(), corpus).existing).toBe(false)
  })

  it('takes the page the table names over a same-named page elsewhere in the tree', () => {
    // Two pages of one wiki carry this filename in the same layer, and only one of them is the
    // page for this topic: the other is the b2c team's own page about REST naming. A match on the
    // filename and the layer alone cannot tell them apart, so the corpus order decides, and the
    // draft reaches the write gate as a modification of a page the caller never named.
    const corpus = [
      corpusPage('sampleapp-b2c', 'guidelines/teams/b2c/rest-endpoint-naming.md', 'L3'),
      corpusPage('sampleapp-b2c', 'guidelines/rest-endpoint-naming.md', 'L3'),
    ]
    expect(placeOf(piece(), corpus)).toEqual({
      wiki: 'sampleapp-b2c',
      path: 'guidelines/rest-endpoint-naming.md',
      layer: 'L3',
      existing: true,
    })
  })

  it('takes the table path when two pages carry the name in one layer and neither is it', () => {
    // Nothing in the piece says which of the two it is about: it carries a wiki, a topic and a
    // layer, and the corpus order is not evidence. The table path is the answer that claims no
    // knowledge the piece does not carry, and it is where a reader of this layer looks first.
    const corpus = [
      corpusPage('sampleapp-b2c', 'guidelines/rest/rest-endpoint-naming.md', 'L3'),
      corpusPage('sampleapp-b2c', 'guidelines/teams/b2c/rest-endpoint-naming.md', 'L3'),
    ]
    expect(placeOf(piece(), corpus)).toEqual({
      wiki: 'sampleapp-b2c',
      path: 'guidelines/rest-endpoint-naming.md',
      layer: 'L3',
      existing: false,
    })
  })

  it('keeps a same-named page of another layer out of the count that decides the ambiguity', () => {
    // The wiki of the finding: one guideline page and one page of a team's own tree, both called
    // `rest-endpoint-naming.md`. They are one candidate each rather than two, because the layer
    // separates them, so each piece still lands on the page of its own layer.
    const corpus = [
      corpusPage('sampleapp-b2c', 'guidelines/rest-endpoint-naming.md', 'L3'),
      corpusPage('sampleapp-b2c', 'teams/b2c/rest-endpoint-naming.md', 'L5'),
    ]
    expect(placeOf(piece(), corpus).path).toBe('guidelines/rest-endpoint-naming.md')
    expect(placeOf(piece({ layer: 'L5' }), corpus).path).toBe('teams/b2c/rest-endpoint-naming.md')
  })
})

describe('assertPlacement', () => {
  it('accepts a placement whose path answers the layer the piece was authored for', () => {
    const placement = placeOf(piece(), [])
    expect(assertPlacement(piece(), placement)).toEqual({ kind: 'placed', placement })
  })

  it('refuses an L3 piece that landed on an L5 path', () => {
    const stray = {
      wiki: 'sampleapp-b2c',
      path: 'notes/rest.md',
      layer: 'L3' as const,
      existing: false,
    }
    const verdict = assertPlacement(piece(), stray)
    if (verdict.kind !== 'refused') throw new Error('the round trip accepted an L5 path for L3')
    expect(verdict.detail).toContain('notes/rest.md')
    expect(verdict.detail).toContain('L5')
  })

  it('refuses a placement whose own layer is not the one the piece was authored for', () => {
    const placement = { ...placeOf(piece(), []), layer: 'L5' as const }
    expect(assertPlacement(piece(), placement).kind).toBe('refused')
  })

  it('refuses an L2 piece in the general wiki, whose memory page is L1', () => {
    // The table has no L2 page for the general wiki, so `placeOf` falls through to a top-level
    // page and the round trip is the only thing that says so. Nothing downstream would: an L2
    // piece sitting on an L5 path just stops being forced.
    const general = piece({ wiki: GENERAL_WIKI, layer: 'L2' })
    expect(assertPlacement(general, placeOf(general, [])).kind).toBe('refused')
  })
})

describe('MEMORY_LAYERS', () => {
  it('is L1 and L2, the two layers a developer session gets injected verbatim', () => {
    expect([...MEMORY_LAYERS]).toEqual(['L1', 'L2'])
  })
})
