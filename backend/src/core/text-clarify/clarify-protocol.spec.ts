import { parseClarifyProtocol } from './clarify-protocol'

describe('parseClarifyProtocol', () => {
  it('parses a QUESTION line', () => {
    expect(parseClarifyProtocol('QUESTION\nWhat do you mean by soon?')).toEqual({
      phase: 'question',
      question: 'What do you mean by soon?',
    })
  })

  it('parses a DONE line with multi-line payload', () => {
    const raw = 'DONE\nWe will finish the migration\nby Friday, October 2nd.'
    expect(parseClarifyProtocol(raw)).toEqual({
      phase: 'done',
      clarifiedText: 'We will finish the migration\nby Friday, October 2nd.',
    })
  })

  it('is case-insensitive and trims the marker line', () => {
    expect(parseClarifyProtocol('  done  \nClear text.')).toEqual({
      phase: 'done',
      clarifiedText: 'Clear text.',
    })
  })

  it('returns null when there is no newline (no payload)', () => {
    expect(parseClarifyProtocol('QUESTION')).toBeNull()
  })

  it('returns null when the payload is blank', () => {
    expect(parseClarifyProtocol('DONE\n   ')).toBeNull()
  })

  it('returns null for an unrecognized marker', () => {
    expect(parseClarifyProtocol('MAYBE\nsomething')).toBeNull()
  })
})
