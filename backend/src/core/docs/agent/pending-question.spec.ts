import { pendingQuestionOf } from './pending-question'
import type { SystemCandidate } from './ambiguity'

const CANDIDATES: SystemCandidate[] = [
  { system: 'sampleapp-core', why: 'the service holds the rule' },
  { system: 'sampleapp-frontend', why: 'the page shows it' },
]

describe('pendingQuestionOf', () => {
  it('names every candidate, because a question naming one is a pick in disguise', () => {
    const pending = pendingQuestionOf(CANDIDATES)
    expect(pending.question).toContain('sampleapp-core')
    expect(pending.question).toContain('sampleapp-frontend')
  })

  it('names the reason beside each system, so the question is answerable', () => {
    expect(pendingQuestionOf(CANDIDATES).question).toContain('the page shows it')
  })

  it('writes the bare name when the model gave no reason', () => {
    const pending = pendingQuestionOf([{ system: 'sampleapp-core', why: '' }])
    expect(pending.question).toContain('- sampleapp-core')
    expect(pending.question).not.toContain('sampleapp-core:')
  })

  it('copies the candidates the answer is checked against out of the array it was handed', () => {
    const given: SystemCandidate[] = [...CANDIDATES]
    const pending = pendingQuestionOf(given)
    given.pop()
    expect(pending.candidates).toEqual(CANDIDATES)
  })
})
