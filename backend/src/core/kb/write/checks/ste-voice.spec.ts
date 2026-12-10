import type { CorpusPage } from '../write-shapes'
import { checkSteVoice } from './ste-voice'

const page = (content: string): CorpusPage => ({ wiki: 'w', path: 'p.md', layer: 'L5', content })

describe('checkSteVoice', () => {
  it('passes active voice', () => {
    expect(checkSteVoice([page('The parser reads the file.')])).toEqual([])
  })

  it('flags passive voice whose actor the sentence names', () => {
    const [finding] = checkSteVoice([page('The file is read by the parser.')])
    expect(finding).toMatchObject({ check: 'ste-voice', page: 'p.md' })
    expect(finding.detail).toContain('is read by the parser')
  })

  it('leaves passive voice with no named actor alone, because there is nothing to promote', () => {
    expect(checkSteVoice([page('The file is read at startup.')])).toEqual([])
  })

  it('flags a nominalization and names the plain verb form', () => {
    const [finding] = checkSteVoice([page('The job will perform an analysis of the log.')])
    expect(finding.detail).toContain('perform an analysis')
  })

  it('flags a phrasal verb from the closed list and names the plain verb', () => {
    const [finding] = checkSteVoice([page('The script spins up the database.')])
    expect(finding).toMatchObject({ check: 'ste-voice', page: 'p.md' })
    expect(finding.detail).toContain('spins up')
    expect(finding.detail).toContain('"start"')
  })

  it('flags every inflection of a phrasal verb, irregular forms included', () => {
    const content = 'We spun up one node. The job tore down the old one. It set up the queue.'
    const details = checkSteVoice([page(content)]).map((finding) => finding.detail)
    expect(details).toHaveLength(3)
    expect(details.join(' ')).toContain('spun up')
    expect(details.join(' ')).toContain('tore down')
    expect(details.join(' ')).toContain('set up')
  })

  it('does not flag a phrasal verb spelled as one word or split across words', () => {
    // "setup" is a noun and "upset" is another word. The match is on whole words only.
    expect(checkSteVoice([page('The setup is short. Nobody is upset.')])).toEqual([])
  })

  it('reads no code', () => {
    expect(checkSteVoice([page('```ts\n// the value is read by the caller\n```')])).toEqual([])
  })

  it('does not flag an idiomatic by-phrase that names no actor', () => {
    const content = 'The setting is enabled by default. The API is versioned by design.'
    expect(checkSteVoice([page(content)])).toEqual([])
  })

  it('still flags a passive whose actor is a real one', () => {
    const [finding] = checkSteVoice([page('The file is read by the parser.')])
    expect(finding.detail).toContain('is read by the parser')
  })
})
