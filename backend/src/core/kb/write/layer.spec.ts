import { RECORD_OWING_LAYERS, RULE_LAYERS, type Layer } from './write-shapes'
import {
  GENERAL_WIKI,
  LayerRuleSyntaxError,
  isRuleLayer,
  layerOf,
  owesCodePathRecord,
  parseLayerRules,
  type LayerRule,
} from './layer'

// Any wiki that is not the general one. Named once so the assertions read as "the general wiki
// against some other wiki", which is the distinction the rules are about, rather than repeating a
// project name that carries no meaning of its own.
const PROJECT_WIKI = 'ai-workbench'

const ALL_LAYERS: Layer[] = ['L1', 'L2', 'L3', 'L5']

describe('layerOf with the default rule table', () => {
  it('makes the memory page of the general wiki L1', () => {
    expect(layerOf(GENERAL_WIKI, 'memory.md')).toBe('L1')
  })

  it('makes the memory page of any other wiki an L2 page', () => {
    expect(layerOf(PROJECT_WIKI, 'memory.md')).toBe('L2')
    expect(layerOf('sampleapp-core', 'memory.md')).toBe('L2')
  })

  it('makes a guideline page L3 in the general wiki and in a project wiki alike', () => {
    expect(layerOf(GENERAL_WIKI, 'guidelines/node.md')).toBe('L3')
    expect(layerOf(PROJECT_WIKI, 'guidelines/node.md')).toBe('L3')
  })

  it('reaches arbitrarily deep under the guidelines prefix', () => {
    expect(layerOf(PROJECT_WIKI, 'guidelines/backend/testing/mutation.md')).toBe('L3')
  })

  it('leaves every unmatched page at the declared default L5', () => {
    expect(layerOf(GENERAL_WIKI, 'README.md')).toBe('L5')
    expect(layerOf(PROJECT_WIKI, 'decisions/2026-09-09-store.md')).toBe('L5')
  })

  it('answers for an empty path and an empty wiki without matching a page rule', () => {
    expect(layerOf(GENERAL_WIKI, '')).toBe('L5')
    expect(layerOf('', '')).toBe('L5')
    // An empty wiki name is malformed input, and the answer stays a rule layer: a caller that lost
    // the wiki name must not thereby lose the forced confirmation of UC-KNOW-12.
    expect(layerOf('', 'memory.md')).toBe('L2')
  })

  it('does not let a longer file name past the memory rule', () => {
    expect(layerOf(GENERAL_WIKI, 'memory.md.bak')).toBe('L5')
    expect(layerOf(GENERAL_WIKI, 'memory.markdown')).toBe('L5')
  })

  it('does not let a longer directory name past the guidelines rule', () => {
    expect(layerOf(PROJECT_WIKI, 'guidelinesX/a.md')).toBe('L5')
    expect(layerOf(PROJECT_WIKI, 'guidelines-old/a.md')).toBe('L5')
  })

  it('compares the path case sensitively', () => {
    expect(layerOf(GENERAL_WIKI, 'Memory.md')).toBe('L5')
    expect(layerOf(PROJECT_WIKI, 'Guidelines/node.md')).toBe('L5')
  })

  it('normalizes a leading "./" or "/" away', () => {
    expect(layerOf(GENERAL_WIKI, './memory.md')).toBe('L1')
    expect(layerOf(GENERAL_WIKI, '/memory.md')).toBe('L1')
    expect(layerOf(PROJECT_WIKI, '/guidelines/node.md')).toBe('L3')
    expect(layerOf(PROJECT_WIKI, './guidelines/node.md')).toBe('L3')
  })

  it('reads a backslash as a separator, so a Windows-style path cannot fall out of L3', () => {
    expect(layerOf(PROJECT_WIKI, 'guidelines\\node.md')).toBe('L3')
    expect(layerOf(GENERAL_WIKI, '.\\memory.md')).toBe('L1')
  })

  it('matches the wiki name exactly, and a mistyped one still lands in a rule layer', () => {
    expect(layerOf('general-wiki', 'memory.md')).toBe('L2')
  })
})

describe('layerOf specificity', () => {
  const broad: LayerRule = { wiki: '*', pathPrefix: 'docs/', layer: 'L5' }
  const narrow: LayerRule = { wiki: '*', pathPrefix: 'docs/guidelines/', layer: 'L3' }

  it('lets the longest matching prefix win, whatever order the table is written in', () => {
    expect(layerOf(PROJECT_WIKI, 'docs/guidelines/node.md', [broad, narrow])).toBe('L3')
    expect(layerOf(PROJECT_WIKI, 'docs/guidelines/node.md', [narrow, broad])).toBe('L3')
    expect(layerOf(PROJECT_WIKI, 'docs/other.md', [broad, narrow])).toBe('L5')
  })

  it('lets a concrete wiki beat "*" on an equal prefix length, in either order', () => {
    const star: LayerRule = { wiki: '*', pathPrefix: 'memory.md', layer: 'L2' }
    const named: LayerRule = { wiki: GENERAL_WIKI, pathPrefix: 'memory.md', layer: 'L1' }
    expect(layerOf(GENERAL_WIKI, 'memory.md', [star, named])).toBe('L1')
    expect(layerOf(GENERAL_WIKI, 'memory.md', [named, star])).toBe('L1')
    expect(layerOf(PROJECT_WIKI, 'memory.md', [star, named])).toBe('L2')
  })

  it('falls back to L5 when the handed table matches nothing at all', () => {
    // The reason parseLayerRules refuses to produce an empty table: an empty one puts every page,
    // rule pages included, into the one layer that needs no confirmation.
    expect(layerOf(GENERAL_WIKI, 'guidelines/node.md', [])).toBe('L5')
  })
})

describe('parseLayerRules', () => {
  it('returns null for an absent or blank value, so the caller uses the default table', () => {
    expect(parseLayerRules(undefined)).toBeNull()
    expect(parseLayerRules('')).toBeNull()
    expect(parseLayerRules('   ')).toBeNull()
  })

  it('parses the documented format, and the result drives layerOf', () => {
    const rules = parseLayerRules('general-wiki:memory.md=L1,*:guidelines/=L3')
    expect(rules).toEqual([
      { wiki: 'general-wiki', pathPrefix: 'memory.md', layer: 'L1' },
      { wiki: '*', pathPrefix: 'guidelines/', layer: 'L3' },
    ])
    expect(layerOf(GENERAL_WIKI, 'memory.md', rules ?? [])).toBe('L1')
    expect(layerOf(PROJECT_WIKI, 'guidelines/node.md', rules ?? [])).toBe('L3')
    // The handed table replaces the default one rather than extending it, so the default table's L2
    // rule is not in force here.
    expect(layerOf(PROJECT_WIKI, 'memory.md', rules ?? [])).toBe('L5')
  })

  it('tolerates whitespace and a trailing comma, neither of which loses a rule', () => {
    expect(parseLayerRules(' general-wiki : memory.md = L1 , ')).toEqual([
      { wiki: 'general-wiki', pathPrefix: 'memory.md', layer: 'L1' },
    ])
  })

  const garbage: Array<[string, string]> = [
    ['general-wiki:memory.md', 'no "=" and therefore no layer'],
    ['memory.md=L1', 'no ":" and therefore no wiki'],
    [':memory.md=L1', 'an empty wiki'],
    ['general-wiki:=L1', 'an empty path prefix'],
    ['*:guidelines/=L4', 'a layer outside the union'],
    ['*:guidelines/=l3', 'a lower-case layer name'],
    ['*:guidelines/=', 'an empty layer'],
  ]

  it.each(garbage)('refuses "%s" loudly, because it carries %s', (raw) => {
    expect(() => parseLayerRules(raw)).toThrow(LayerRuleSyntaxError)
  })

  it('names the offending entry and the variable in the message', () => {
    expect(() => parseLayerRules('*:guidelines/=L4')).toThrow(/KB_WRITE_LAYER_RULES/)
    expect(() => parseLayerRules('*:guidelines/=L4')).toThrow(/\*:guidelines\/=L4/)
  })

  it('refuses the whole value rather than dropping the one bad entry beside good ones', () => {
    // A silently dropped rule turns a rule page into L5 and lets it past the forced confirmation of
    // UC-KNOW-12, which is why this is a throw and not a filter.
    expect(() => parseLayerRules('general-wiki:memory.md=L1,*:guidelines/=L4')).toThrow(
      LayerRuleSyntaxError,
    )
  })

  it('refuses a written value that carries no rule at all', () => {
    expect(() => parseLayerRules(',,')).toThrow(LayerRuleSyntaxError)
    expect(() => parseLayerRules(' , ')).toThrow(LayerRuleSyntaxError)
  })
})

describe('isRuleLayer and owesCodePathRecord', () => {
  it('says forced for exactly the rule layers of UC-KNOW-12', () => {
    expect(ALL_LAYERS.filter((layer) => isRuleLayer(layer))).toEqual([...RULE_LAYERS])
  })

  it('says a code-path record is owed for exactly the layers UC-KNOW-22 names', () => {
    expect(ALL_LAYERS.filter((layer) => owesCodePathRecord(layer))).toEqual([
      ...RECORD_OWING_LAYERS,
    ])
  })

  it('keeps the two sets apart: L1 is forced and owes no record, L5 is the other way round', () => {
    expect(isRuleLayer('L1')).toBe(true)
    expect(owesCodePathRecord('L1')).toBe(false)
    expect(isRuleLayer('L5')).toBe(false)
    expect(owesCodePathRecord('L5')).toBe(true)
  })
})
