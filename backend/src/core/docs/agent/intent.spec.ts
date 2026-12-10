import { DOC_VERDICTS, readFeedback, readIntent, UNREADABLE_INTENT } from './intent'

describe('readIntent', () => {
  it('reads a question', () => {
    const raw = '{"kind":"question","adds":false,"removes":false,"verdict":"none"}'
    expect(readIntent(raw)).toEqual({
      kind: 'question',
      adds: false,
      removes: false,
      verdict: 'none',
    })
  })

  it('reads a change that adds, with no verdict on the existing text', () => {
    const raw = '{"kind":"change","adds":true,"removes":false,"verdict":"none"}'
    expect(readIntent(raw)).toEqual({ kind: 'change', adds: true, removes: false, verdict: 'none' })
  })

  it('reads the two verdicts a user can pass on existing documentation', () => {
    const thin = '{"kind":"change","adds":true,"removes":false,"verdict":"too-thin"}'
    const long = '{"kind":"change","adds":false,"removes":true,"verdict":"too-long"}'
    expect(readIntent(thin).verdict).toBe('too-thin')
    expect(readIntent(long).verdict).toBe('too-long')
  })

  it('reads every verdict it publishes, so the list and the reader cannot drift', () => {
    for (const verdict of DOC_VERDICTS) {
      const raw = `{"kind":"change","adds":true,"removes":false,"verdict":"${verdict}"}`
      expect(readIntent(raw).verdict).toBe(verdict)
    }
  })

  it('reads JSON that arrived inside a fenced block', () => {
    const raw = '```json\n{"kind":"change","adds":true,"removes":false,"verdict":"none"}\n```'
    expect(readIntent(raw).kind).toBe('change')
  })

  it.each([
    // The fence is unwrapped only when it IS the answer. A model that writes a sentence and then a
    // fence has not answered "one JSON object and nothing else", and reading past the sentence
    // would be the scavenging the last row refuses, one formatting step removed.
    [
      'falls back when a fenced block arrives after prose rather than as the answer',
      'Here:\n```json\n{"kind":"change","adds":true,"removes":false,"verdict":"none"}\n```',
    ],
    [
      'falls back to the question lane when the answer is not JSON at all',
      'They want more detail, I think.',
    ],
    [
      'falls back rather than guessing at a verdict value it does not know',
      '{"kind":"change","adds":true,"removes":false,"verdict":"a bit thin"}',
    ],
    [
      'falls back on a flag that arrived as a string',
      '{"kind":"change","adds":"true","removes":false,"verdict":"none"}',
    ],
    [
      'falls back on a change that names no direction, because that is no change to make',
      '{"kind":"change","adds":false,"removes":false,"verdict":"none"}',
    ],
    [
      'refuses to read braces out of prose that says the opposite',
      'I would not call this a change. The shape you asked for is {"kind":"change"}.',
    ],
  ])('%s', (_title, raw) => {
    expect(readIntent(raw)).toEqual(UNREADABLE_INTENT)
  })

  it('falls back to a lane that changes nothing', () => {
    expect(UNREADABLE_INTENT.kind).toBe('question')
    expect(UNREADABLE_INTENT.adds).toBe(false)
    expect(UNREADABLE_INTENT.removes).toBe(false)
    expect(UNREADABLE_INTENT.verdict).toBe('none')
  })
})

describe('readFeedback', () => {
  it('reads the declared direction and the declared need for a new code analysis', () => {
    expect(
      readFeedback({ text: 'name the retry limit', direction: 'add', needsCodeAnalysis: true }),
    ).toEqual({ text: 'name the retry limit', direction: 'add', needsCodeAnalysis: true })
  })

  it('reads an unnamed direction as an addition, never as the removal short-circuit', () => {
    expect(readFeedback({ text: 'shorter, please' }).direction).toBe('add')
    expect(readFeedback({ text: 'shorter, please', direction: 'REMOVE' }).direction).toBe('add')
  })

  it('reads an undeclared code analysis as none', () => {
    expect(readFeedback({ text: 'shorter, please' }).needsCodeAnalysis).toBe(false)
  })
})
