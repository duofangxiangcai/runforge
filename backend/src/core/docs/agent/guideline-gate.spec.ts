import { GUIDELINE_SYSTEM } from './guideline-prompt'
import {
  judgeRequest,
  readGuidelineVerdict,
  UNREADABLE_GUIDELINE_DETAIL,
  type GuidelineAsk,
} from './guideline-gate'

// The model call, recorded. A spy and not a stub, because the COUNT is half of what this file
// asserts: a removal must not reach the model at all, and a stub that answered without recording
// would leave that half unprovable.
const spy = (answer = '{"verdict": "allowed"}') => {
  const asked: { system: string; userText: string }[] = []
  const ask: GuidelineAsk = async (system, userText) => {
    asked.push({ system, userText })
    return answer
  }
  return { asked, ask }
}

describe('judgeRequest', () => {
  it('allows a removal before any model call', async () => {
    const { asked, ask } = spy('{"verdict": "refused", "detail": "this answer is never read"}')
    const verdict = await judgeRequest(
      { text: 'drop the stale note', direction: 'remove', moment: 'request' },
      ask,
    )
    expect(verdict).toEqual({ kind: 'allowed' })
    expect(asked).toEqual([])
  })

  it('refuses an addition the guidelines forbid, and keeps the reason', async () => {
    const { ask } = spy('{"verdict": "refused", "detail": "this copies an external style guide"}')
    const verdict = await judgeRequest(
      { text: 'paste the Java style guide', direction: 'add', moment: 'request' },
      ask,
    )
    expect(verdict).toEqual({ kind: 'refused', detail: 'this copies an external style guide' })
  })

  it('allows an addition the guidelines admit, and asks with the shared system prompt', async () => {
    const { asked, ask } = spy()
    const verdict = await judgeRequest(
      { text: 'document the retry pitfall', direction: 'add', moment: 'request' },
      ask,
    )
    expect(verdict).toEqual({ kind: 'allowed' })
    expect(asked).toHaveLength(1)
    expect(asked[0].system).toBe(GUIDELINE_SYSTEM)
    expect(asked[0].userText).toContain('document the retry pitfall')
  })

  it('refuses, and does not reject, when the model explains itself in an object', async () => {
    const { ask } = spy('{"verdict": "refused", "detail": {"reason": "a full API reference"}}')
    // The whole gate and not just its reader: `judgeRequest` is what the service awaits, so a
    // rejected promise here is the 500 the person who asked would get in place of their refusal.
    await expect(
      judgeRequest({ text: 'paste the API docs', direction: 'add', moment: 'request' }, ask),
    ).resolves.toEqual({ kind: 'refused', detail: UNREADABLE_GUIDELINE_DETAIL })
  })

  it('is one function at both moments, so feedback meets the prompt a request meets', async () => {
    const { asked, ask } = spy()
    await judgeRequest({ text: 'x', direction: 'add', moment: 'request' }, ask)
    await judgeRequest({ text: 'x', direction: 'add', moment: 'feedback' }, ask)
    expect(asked[0].system).toBe(asked[1].system)
    expect(asked[0].userText).not.toBe(asked[1].userText)
  })
})

describe('readGuidelineVerdict', () => {
  it('reads the allowed verdict', () => {
    expect(readGuidelineVerdict('{"verdict": "allowed"}')).toEqual({ kind: 'allowed' })
  })

  it('unwraps one fenced block, which is the wrapper a model reaches for out of habit', () => {
    expect(readGuidelineVerdict('```json\n{"verdict": "allowed"}\n```')).toEqual({
      kind: 'allowed',
    })
  })

  it('refuses an answer it cannot read, and never allows one', () => {
    expect(readGuidelineVerdict('I think that would be fine.')).toEqual({
      kind: 'refused',
      detail: UNREADABLE_GUIDELINE_DETAIL,
    })
  })

  it('refuses an answer that only quotes the shape it was asked for', () => {
    const raw = 'I refuse this request. The shape you asked for is {"verdict": "allowed"}'
    expect(readGuidelineVerdict(raw)).toEqual({
      kind: 'refused',
      detail: UNREADABLE_GUIDELINE_DETAIL,
    })
  })

  it('says so when a refusal carries no reason', () => {
    expect(readGuidelineVerdict('{"verdict": "refused"}')).toEqual({
      kind: 'refused',
      detail: 'the guideline gate refused the request without giving a reason',
    })
  })

  // A detail that is not a string is the one shape a reader can get WRONG rather than merely not
  // understand: `detail` is typed as an optional string, JSON says nothing of the sort, and a model
  // explaining itself in an object or a number is an ordinary thing for a model to do. Reading it
  // as a string and calling a string method on it throws out of the gate, which is the one
  // behaviour this module must not have: the request gate runs inside `DocAgentService.request`,
  // so the person who asked gets a 500 instead of the refusal and the reason for it. Every case
  // below therefore has to REFUSE, and the harness cannot read the answer, so it says so.
  const unreadableDetails: [string, string][] = [
    ['an object', '{"verdict": "refused", "detail": {"reason": "this copies a style guide"}}'],
    ['a list of findings', '{"verdict": "refused", "detail": ["a full API reference"]}'],
    ['a number', '{"verdict": "refused", "detail": 7}'],
    ['a boolean', '{"verdict": "refused", "detail": false}'],
    ['null', '{"verdict": "refused", "detail": null}'],
    ['an object on an allowed verdict', '{"verdict": "allowed", "detail": {"why": "fine"}}'],
  ]

  it.each(unreadableDetails)('refuses rather than throwing when the detail is %s', (_, raw) => {
    expect(readGuidelineVerdict(raw)).toEqual({
      kind: 'refused',
      detail: UNREADABLE_GUIDELINE_DETAIL,
    })
  })
})
