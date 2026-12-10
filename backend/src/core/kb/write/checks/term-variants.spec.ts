import type { CorpusPage } from '../write-shapes'
import { checkTermVariants } from './term-variants'

const page = (content: string, path = 'p.md'): CorpusPage => ({
  wiki: 'w',
  path,
  layer: 'L5',
  content,
})

describe('checkTermVariants', () => {
  it('flags one token written with and without a hyphen', () => {
    const [finding] = checkTermVariants([page('The front-end calls it. The frontend answers.')])
    expect(finding).toMatchObject({ check: 'term-variants', page: 'p.md' })
    expect(finding.detail).toContain('front-end')
    expect(finding.detail).toContain('frontend')
  })

  it('flags a two-word name written with and without a hyphen', () => {
    const content = 'Spring Modulith is the frame. Spring-Modulith holds the module.'
    const [finding] = checkTermVariants([page(content)])
    expect(finding.detail).toContain('Spring Modulith')
    expect(finding.detail).toContain('Spring-Modulith')
  })

  it('does not flag a term it does not know, because it keeps no dictionary', () => {
    expect(checkTermVariants([page('The widgetizer runs once.')])).toEqual([])
  })

  it('does not flag a word whose only difference is the capital that starts a sentence', () => {
    expect(checkTermVariants([page('The parser runs. Parser output is a tree.')])).toEqual([])
  })

  it('flags a British spelling from the fixed list and names the American form', () => {
    const [finding] = checkTermVariants([page('The colour is fixed.')])
    expect(finding.detail).toContain('colour')
    expect(finding.detail).toContain('color')
  })

  it('does not reach across two files of one draft', () => {
    const drafted = [page('The front-end calls it.', 'a.md'), page('The frontend answers.', 'b.md')]
    expect(checkTermVariants(drafted)).toEqual([])
  })

  it('reports one finding, not two, when the pair collides only because its word does', () => {
    const findings = checkTermVariants([page('The front-end calls it. The frontend answers.')])
    expect(findings).toHaveLength(1)
    expect(findings[0].detail).toContain('front-end')
  })

  it('still reports a pair whose own words each appear only one way', () => {
    const content = 'Spring Modulith is the frame. Spring-Modulith holds the module.'
    const [finding] = checkTermVariants([page(content)])
    expect(finding.detail).toContain('Spring Modulith')
  })

  // I1: folding case beyond the first letter turned ALL-CAPS emphasis, a Title Case heading and an
  // acronym into a false collision with the lowercase word. None of these carries a hyphen, so none
  // is this check's business.
  it('does not flag ALL-CAPS emphasis against the lowercase word', () => {
    expect(checkTermVariants([page('This is NOT correct. It does not do that.')])).toEqual([])
  })

  it('does not flag an acronym against the same letters used as an ordinary word', () => {
    expect(
      checkTermVariants([page('The STE style guide applies. Write it as ste from now on.')]),
    ).toEqual([])
  })

  it.each([
    [
      'does not pair the last word of one sentence with the first of the next',
      'The app runs on Spring. Modulith modules stay separate. Spring-Modulith helps.',
    ],
    [
      'does not pair across a comma, because a list is not a term',
      'The diff spans front, end and infra pieces. The frontend calls the endpoint.',
    ],
    [
      'does not flag a Title Case heading against the same words used in prose',
      'Draft Store holds every draft. The draft store never blocks a write.',
    ],
    // A hyphenated term still gets the sentence-initial-capital exemption: both forms carry a hyphen,
    // so the hyphen rule alone would report the pair, and the narrower first-letter-case rule is what
    // keeps it quiet.
    [
      'does not flag a hyphenated term written at a sentence start against itself mid-sentence',
      'Front-end calls it. The front-end calls it too.',
    ],
    // I2: folding whitespace manufactured a collision between a word and an unrelated word pair. Two
    // of these examples came out of this branch's own prose.
    [
      'does not flag a word against an unrelated word pair that only collides once whitespace folds',
      'Walk around the block. Bring a round of drinks.',
    ],
    [
      'does not flag "setup" against "set up", which are two different words',
      'Run the setup script first. Set up the workspace before that.',
    ],
  ])('%s', (_title, content) => {
    expect(checkTermVariants([page(content)])).toEqual([])
  })
})
