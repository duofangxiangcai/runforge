import { DOC_AGENT_ACTOR, admit, admitRequest, chainOpenerFor } from './admission'
import type { AdmittedCaller, DocAgentCaller } from './agent-shapes'

const PAGE: DocAgentCaller = { kind: 'page', username: 'wang' }
const PIPELINE_AGENT: DocAgentCaller = { kind: 'pipeline-agent', username: 'station-4' }

describe('admit', () => {
  it('fails closed on a kind that is none of the three', () => {
    // The cast is the case: this value is a `DocAgentCaller` to the compiler and nothing at all at
    // runtime, which is precisely the value an HTTP boundary hands over.
    const undeclared = { kind: 'cron', username: 'sweeper' } as unknown as DocAgentCaller
    expect(admit(undeclared)).toEqual({ kind: 'refused', reason: 'undeclared-caller' })
  })

  it('fails closed when no caller arrived at all', () => {
    expect(admit(undefined)).toEqual({ kind: 'refused', reason: 'undeclared-caller' })
  })
})

describe('chainOpenerFor', () => {
  it('opens the page lane as the service actor, so the person who asked may confirm', () => {
    expect(chainOpenerFor({ kind: 'page', username: 'wang' })).toBe(DOC_AGENT_ACTOR)
  })

  it('opens the session lane as the caller itself, because nobody is a second party to itself', () => {
    expect(chainOpenerFor({ kind: 'session', username: 'mcp-service' })).toBe('mcp-service')
  })

  it('gives the two lanes different openers even for one username, which is why it is a function', () => {
    // The regression this pins is "one constant opener for both lanes": it reads well and it makes
    // every session-lane forced draft self-confirmable, which is the confirmation gate becoming
    // decoration.
    const page: AdmittedCaller = { kind: 'page', username: 'wang' }
    const session: AdmittedCaller = { kind: 'session', username: 'wang' }
    expect(chainOpenerFor(page)).not.toBe(chainOpenerFor(session))
  })
})

describe('admitRequest', () => {
  it.each(['', '   ', '\n\t'])('refuses a request whose prompt is %p', (prompt) => {
    expect(admitRequest(PAGE, prompt)).toEqual({ kind: 'refused', reason: 'blank-prompt' })
  })

  it('refuses a request whose prompt never arrived', () => {
    // Typed `string`, absent at runtime: the field crosses HTTP, where nothing typed it, so the
    // implementation answers the value the compiler says cannot occur.
    const absent = undefined as unknown as string
    expect(admitRequest(PAGE, absent)).toEqual({ kind: 'refused', reason: 'blank-prompt' })
  })

  it('admits a request that carries a prompt, and hands back the caller the opener needs', () => {
    expect(admitRequest(PAGE, 'document the SEPA export')).toEqual({
      kind: 'admitted',
      caller: PAGE,
    })
  })

  it('answers the caller before the prompt, so one refusal names one thing to fix', () => {
    expect(admitRequest(PIPELINE_AGENT, '')).toEqual({ kind: 'refused', reason: 'pipeline-agent' })
  })
})
