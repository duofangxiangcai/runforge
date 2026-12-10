import type { CorpusPage } from '../write-shapes'
import { checkBannedWords } from './banned-words'

const page = (content: string): CorpusPage => ({ wiki: 'w', path: 'p.md', layer: 'L5', content })

describe('checkBannedWords', () => {
  it('passes prose that sells nothing', () => {
    expect(checkBannedWords([page('The gate refuses the draft.')])).toEqual([])
  })

  it('flags a marketing adjective whatever its case', () => {
    const [finding] = checkBannedWords([page('A Seamless migration path.')])
    expect(finding).toMatchObject({ check: 'banned-words', page: 'p.md' })
    expect(finding.detail).toContain('seamless')
  })

  it('flags a hyphenated entry', () => {
    const [finding] = checkBannedWords([page('Our cutting-edge pipeline.')])
    expect(finding.detail).toContain('cutting-edge')
  })

  it('does not flag a banned word inside a longer word', () => {
    expect(checkBannedWords([page('The robustness budget is fixed.')])).toEqual([])
  })

  it('reads no code, so an identifier named seamless passes', () => {
    expect(checkBannedWords([page('Call `seamless()` to start.')])).toEqual([])
  })
})
