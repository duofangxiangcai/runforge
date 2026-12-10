import { ambiguityOf, systemKeyOf } from './ambiguity'
import type { SystemCandidate } from './ambiguity'

const candidate = (system: string): SystemCandidate => ({ system, why: `the ${system} side of it` })
const TWO = [candidate('sampleapp-core'), candidate('sampleapp-frontend')]

describe('ambiguityOf', () => {
  it('settles a single candidate without asking anybody', () => {
    expect(ambiguityOf([candidate('sampleapp-core')])).toEqual({
      kind: 'settled',
      system: 'sampleapp-core',
    })
  })

  it('is ambiguous on two candidates, and carries them into the question', () => {
    expect(ambiguityOf(TWO)).toEqual({ kind: 'ambiguous', candidates: TWO })
  })

  it('is unconstrained on an empty list, which is neither a question nor a refusal', () => {
    expect(ambiguityOf([])).toEqual({ kind: 'unconstrained' })
  })

  it('settles on the answer of the user', () => {
    expect(ambiguityOf(TWO, 'sampleapp-frontend')).toEqual({
      kind: 'settled',
      system: 'sampleapp-frontend',
    })
  })

  it('reads the answer trimmed and case-folded, and answers in the candidate spelling', () => {
    expect(ambiguityOf(TWO, '  SampleApp-Frontend ')).toEqual({
      kind: 'settled',
      system: 'sampleapp-frontend',
    })
  })

  it('stays ambiguous on an answer that names none of the candidates', () => {
    expect(ambiguityOf(TWO, 'admintool-frontend')).toEqual({ kind: 'ambiguous', candidates: TWO })
  })
})

describe('systemKeyOf', () => {
  it('folds the case and the surrounding space, and nothing else', () => {
    expect(systemKeyOf('  SampleApp-Core ')).toBe('sampleapp-core')
    expect(systemKeyOf('sampleapp core')).not.toBe(systemKeyOf('sampleapp-core'))
  })
})
