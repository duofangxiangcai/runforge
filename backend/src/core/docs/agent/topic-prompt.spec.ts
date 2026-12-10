import { SYSTEMS_SYSTEM, readSystems, renderSystems } from './topic-prompt'

const KNOWN = ['sampleapp-core', 'sampleapp-frontend', 'admintool-frontend']

describe('renderSystems', () => {
  it('shows the request verbatim and every system the deployment knows', () => {
    const rendered = renderSystems({ prompt: 'document the login', known: KNOWN })
    expect(rendered).toContain('document the login')
    for (const system of KNOWN) expect(rendered).toContain(system)
  })

  it('says the list is empty rather than showing nothing under a heading', () => {
    expect(renderSystems({ prompt: 'document the login', known: [] })).toContain('(none are known)')
  })
})

describe('SYSTEMS_SYSTEM', () => {
  it('tells the model to list rather than to pick', () => {
    expect(SYSTEMS_SYSTEM).toContain('Do not pick')
  })
})

describe('readSystems', () => {
  it('reads the candidates the model listed', () => {
    const raw = '{"candidates":[{"system":"sampleapp-core","why":"the service holds the rule"}]}'
    expect(readSystems(raw, KNOWN)).toEqual([
      { system: 'sampleapp-core', why: 'the service holds the rule' },
    ])
  })

  it('reads one fenced json block, which is what a model returns out of habit', () => {
    const raw = '```json\n{"candidates":[{"system":"sampleapp-core","why":"x"}]}\n```'
    expect(readSystems(raw, KNOWN)).toHaveLength(1)
  })

  it('drops a system the deployment does not know, however the model spelled it', () => {
    const raw = '{"candidates":[{"system":"paradise-print","why":"invented"}]}'
    expect(readSystems(raw, KNOWN)).toEqual([])
  })

  it("answers in the spelling of the known list, not in the model's", () => {
    const raw = '{"candidates":[{"system":"SampleApp-Core","why":"x"}]}'
    expect(readSystems(raw, KNOWN)[0].system).toBe('sampleapp-core')
  })

  it('folds a repeated name, because one system listed twice is not two systems', () => {
    const raw =
      '{"candidates":[{"system":"sampleapp-core","why":"a"},{"system":"sampleapp-core","why":"b"}]}'
    expect(readSystems(raw, KNOWN)).toHaveLength(1)
  })

  it('returns no candidates for an answer it cannot read, and never picks one', () => {
    expect(readSystems('I think it is sampleapp-core.', KNOWN)).toEqual([])
  })

  it('returns no candidates for json of another shape', () => {
    expect(readSystems('{"verdict":"approved"}', KNOWN)).toEqual([])
  })
})
