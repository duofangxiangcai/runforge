import { checkDeviation, readOverrides } from './deviation'
import type { DocPiece, Placement } from './placement'

const GENERAL = 'general-wiki/guidelines/rest-naming.md'

const piece = (over: Partial<DocPiece> = {}): DocPiece => ({
  wiki: 'sampleapp-b2c',
  topic: 'REST endpoint naming',
  layer: 'L3',
  text: `Overrides: ${GENERAL}\n\nThis project names an endpoint for its aggregate.`,
  overrides: GENERAL,
  ...over,
})

const placement = (over: Partial<Placement> = {}): Placement => ({
  wiki: 'sampleapp-b2c',
  path: 'guidelines/rest-endpoint-naming.md',
  layer: 'L3',
  existing: false,
  ...over,
})

describe('readOverrides', () => {
  it('reads a plain declaration and the line it sits on', () => {
    expect(readOverrides(`# Title\n\nOverrides: ${GENERAL}\n`)).toEqual([
      { target: GENERAL, line: 3 },
    ])
  })

  it('reads the bold and the bullet spelling a Markdown page writes', () => {
    expect(readOverrides(`**Overrides:** ${GENERAL}`)[0].target).toBe(GENERAL)
    expect(readOverrides(`- Overrides: \`${GENERAL}\``)[0].target).toBe(GENERAL)
  })

  it('takes the target out of a link, because a declaration is usually written as one', () => {
    expect(readOverrides(`Overrides: [the general rule](${GENERAL})`)[0].target).toBe(GENERAL)
  })

  it('reads nothing off a page that declares nothing', () => {
    expect(readOverrides('The project names an endpoint for its aggregate.')).toEqual([])
  })
})

describe('checkDeviation', () => {
  const reachable = new Map([[GENERAL, 'A general rule.']])

  it('passes a delta that names what it overrides and states a rule of its own', () => {
    expect(checkDeviation([piece()], [placement()], reachable)).toEqual([])
  })

  it('says nothing about a piece that overrides nothing', () => {
    const plain = piece({ overrides: undefined, text: 'The queue retries five times.' })
    expect(checkDeviation([plain], [placement()], new Map())).toEqual([])
  })

  it('refuses a delta whose page declares no override', () => {
    const silent = piece({ text: 'This project names an endpoint for its aggregate.' })
    const [finding] = checkDeviation([silent], [placement()], reachable)
    expect(finding.page).toBe('guidelines/rest-endpoint-naming.md')
    expect(finding.detail).toContain(GENERAL)
    expect(finding.detail).toContain('declares no override at all')
  })

  it('refuses a delta that declares a page other than the one it was drafted from', () => {
    const wrong = piece({ text: 'Overrides: guidelines/other.md\n\nThe project rule.' })
    const [finding] = checkDeviation([wrong], [placement()], reachable)
    expect(finding.detail).toContain('guidelines/other.md')
  })

  it('refuses a delta that names its target and states no rule of its own', () => {
    const pointer = piece({ text: `Overrides: ${GENERAL}\n` })
    const [finding] = checkDeviation([pointer], [placement()], reachable)
    expect(finding.detail).toContain('states no rule of its own')
  })

  it('refuses a delta placed outside the guideline layer', () => {
    const off = [placement({ layer: 'L5', path: 'notes.md' })]
    expect(checkDeviation([piece()], off, reachable)[0].detail).toContain('L5')
  })

  it('refuses a page that repeats a line of the guideline it overrides', () => {
    const line = 'An endpoint is named for the resource it returns, in the plural.'
    const copy = piece({ text: `Overrides: ${GENERAL}\n\n${line}\n\nWe use the aggregate.` })
    const overridden = new Map([[GENERAL, `# Naming\n\n${line}\n`]])
    expect(checkDeviation([copy], [placement()], overridden)[0].detail).toContain('repeats a line')
  })

  it('checks nothing further when the overridden text is out of reach', () => {
    const standard = 'engineering-standards/coding-style/node.md'
    const house = piece({
      overrides: standard,
      text: `Overrides: ${standard}\n\nAn error message names the setting the reader changes.`,
    })
    expect(checkDeviation([house], [placement()], new Map())).toEqual([])
  })

  it("refuses an override of the wiki's own memory page and asks for the rule to move", () => {
    // UC-KNOW-2: a contradiction between two layers is fixed by moving the rule, and only a
    // deliberate deviation is declared as an override (UC-KNOW-3).
    for (const target of ['memory.md', '../memory.md']) {
      const chain = piece({
        overrides: target,
        text: `Overrides: ${target}\n\nA removal is confirmed by a second party.`,
      })
      const [finding] = checkDeviation([chain], [placement()], new Map())
      expect(finding.page).toBe('guidelines/rest-endpoint-naming.md')
      expect(finding.detail).toContain('move the rule')
      expect(finding.detail).toContain(`remove its lines from "${target}"`)
    }
  })

  it("keeps an override of the general wiki's memory page a declared deviation", () => {
    const target = 'general-wiki/memory.md'
    const delta = piece({
      overrides: target,
      text: `Overrides: ${target}\n\nThis project writes the em dash in quoted UI labels.`,
    })
    expect(checkDeviation([delta], [placement()], new Map())).toEqual([])
  })

  it('reports a piece with no placement instead of skipping it', () => {
    expect(checkDeviation([piece()], [], new Map())[0].detail).toContain('no placement')
  })
})
