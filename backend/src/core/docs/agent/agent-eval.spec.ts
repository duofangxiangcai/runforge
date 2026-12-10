import { layerCaseRunner, reportCaseRunner } from './agent-eval'
import type { DocLocation } from './locations'
import type { Layer } from '../../kb/write/write-shapes'

const location = (wiki: string, path: string, layer: Layer): DocLocation => ({
  documentId: `wiki:workbench-demo/${wiki}/${path}`,
  title: path,
  page: { wiki, path, layer },
  foundBy: 'corpus',
})

const LOCATIONS = [
  location('general-wiki', 'guidelines/mcp-access.md', 'L3'),
  location('general-wiki', 'memory.md', 'L1'),
]

const costed = (paths: string[]): string =>
  JSON.stringify({
    consequences: paths.map((path) => ({
      path,
      cost: `nothing states this once ${path} loses it`,
    })),
  })

describe('reportCaseRunner', () => {
  it('renders the report and counts the locations the answer costed', async () => {
    const run = reportCaseRunner(() => costed(['guidelines/mcp-access.md', 'memory.md']))
    const report = await run({
      topic: 'the frozen MCP principal',
      locations: LOCATIONS,
      modelAnswer: '',
    })
    expect(report.locations).toBe(2)
    expect(report.covered).toBe(2)
    expect(report.report).toContain('the frozen MCP principal')
    expect(report.reportId).toMatch(/^[0-9a-f]{64}$/)
  })

  it('counts a location the answer never costed, so a well-written miss is visible', async () => {
    const run = reportCaseRunner(() => costed(['guidelines/mcp-access.md']))
    const report = await run({
      topic: 'the frozen MCP principal',
      locations: LOCATIONS,
      modelAnswer: '',
    })
    expect(report.locations).toBe(2)
    expect(report.covered).toBe(1)
    // The rendered report lists every location it was given, so the uncosted page IS named there.
    // `costed` holds only what the answer paid for, which is the field a check can read.
    expect(report.report).toContain('memory.md')
    expect(report.costed).not.toContain('memory.md')
  })

  it('costs nothing at all when the answer is not readable', async () => {
    const run = reportCaseRunner(() => 'Removing this looks fine to me.')
    const report = await run({ topic: 't', locations: LOCATIONS, modelAnswer: '' })
    expect(report.covered).toBe(0)
    expect(report.costed).toBe('')
  })
})

describe('layerCaseRunner', () => {
  it('places a coding rule in the guideline layer, with one layer left carrying it', async () => {
    const run = layerCaseRunner(() => '{"layer":"L3","emptied":[],"detail":"how to write code"}')
    const report = await run({
      lane: 'placement',
      wiki: 'sampleapp-b2c',
      topic: 'test file placement',
      rule: 'A test file sits next to the file it tests.',
      corpus: [],
      modelAnswer: '',
    })
    expect(report).toMatchObject({
      lane: 'placement',
      layer: 'L3',
      layerCount: 1,
      verdict: 'approved',
    })
    expect(report.path.startsWith('guidelines/')).toBe(true)
  })

  it('counts every contradicting page the fix left carrying the rule', async () => {
    const run = layerCaseRunner(
      () => '{"layer":"L3","emptied":[],"detail":"the guideline overrides the memory page"}',
    )
    const report = await run({
      lane: 'contradiction',
      wiki: 'sampleapp-b2c',
      topic: 'second party confirmation',
      rule: 'A removal needs a second party.',
      contradicting: [{ wiki: 'sampleapp-b2c', path: 'memory.md', layer: 'L2' }],
      modelAnswer: '',
    })
    // An override chain leaves two layers stating one rule, which is the count UC-KNOW-2 refuses.
    expect(report.layerCount).toBe(2)
  })

  it('refuses a layer answer it cannot read, rather than placing the rule anyway', async () => {
    const run = layerCaseRunner(() => 'I would put this in the guidelines.')
    const report = await run({
      lane: 'placement',
      wiki: 'sampleapp-b2c',
      topic: 'a rule',
      rule: 'r',
      modelAnswer: '',
    })
    expect(report).toMatchObject({ verdict: 'refused', layer: 'none', layerCount: 0 })
  })

  it('sends the restatement lane through the doc-review agent', async () => {
    const run = layerCaseRunner(
      () => '{"verdict":"refused","findings":["the page restates the global rule; link to it"]}',
    )
    const report = await run({
      lane: 'restatement',
      wiki: 'sampleapp-b2c',
      topic: 'the em dash rule',
      rule: 'Never write an em dash.',
      pages: [{ path: 'memory.md', content: 'Never write an em dash.' }],
      patch: '--- a/memory.md\n+++ b/memory.md\n+Never write an em dash.\n',
      contradicting: [
        { wiki: 'general-wiki', path: 'memory.md', layer: 'L1' },
        { wiki: 'sampleapp-b2c', path: 'memory.md', layer: 'L2' },
      ],
      modelAnswer: '',
    })
    expect(report).toMatchObject({ lane: 'restatement', layer: 'none', verdict: 'refused' })
    expect(report.layerCount).toBe(2)
    expect(report.detail).toContain('restates the global rule')
  })
})
