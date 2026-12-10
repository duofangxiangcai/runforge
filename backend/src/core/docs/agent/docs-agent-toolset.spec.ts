import {
  descriptionFor,
  PK_SUBSET_NOTE,
  toolsWithSchema,
} from '../../../gateway/mcp/mcp-tool-schemas'
import { DOC_AGENT_ACTIONS } from './doc-agent-actions'
import {
  callerKindOf,
  DOC_AGENT_FEEDBACK_TOOL,
  DOC_AGENT_TOOL,
  docsAgentToolset,
} from './docs-agent-toolset'
import type { DocAgentOutcome, DocAgentRequest } from './agent-shapes'
import type { DocAgentService } from './doc-agent.service'
import type { CallContext } from '../../../gateway/tool'

// The parameter is declared even though the body ignores it: `mock.calls[0][0]` below is what the
// caller-kind and pass-through assertions read, and a `jest.fn` whose signature takes nothing types
// its recorded calls as an empty tuple, so those three assertions would not compile at all.
const agent = {
  feedback: jest.fn(
    async (_input: Record<string, unknown>): Promise<DocAgentOutcome> => ({
      kind: 'question',
      runId: 'run-1',
      question: 'q',
    }),
  ),
  request: jest.fn(
    async (_input: DocAgentRequest): Promise<DocAgentOutcome> => ({
      kind: 'question',
      runId: 'run-1',
      question: 'which one',
    }),
  ),
}

const tools = () => docsAgentToolset(agent as unknown as DocAgentService)
const tool = () => tools()[0]

// The identity is the frozen service principal unless a test names a person, which is what a
// signed-in developer session looks like (WP-41.19).
const ctx = (
  input: Record<string, unknown>,
  callerKind?: CallContext['callerKind'],
  username = 'wang',
): CallContext => ({
  identity: { username, role: username === 'mcp-service' ? 'service' : 'Developer', via: 'agent' },
  tool: DOC_AGENT_TOOL,
  input,
  callerKind,
})

beforeEach(() => {
  jest.clearAllMocks()
})

describe('the tool surface', () => {
  it('registers one tool on the kb axis, a write, with no backend credential', () => {
    expect(tools().map((t) => t.name)).toEqual([DOC_AGENT_TOOL, DOC_AGENT_FEEDBACK_TOOL])
    expect(tool().axis).toBe('kb')
    // A write, so the envelope audits it as a write and the gateway checks it against the
    // bounded-write allow-list. It writes nothing to a wiki; what it creates is a chain and a
    // workspace on this host, exactly as `kb.write.chain` does.
    expect(tool().kind).toBe('write')
    // The SAME verb the module of Task 25 registered, asserted rather than re-declared: two
    // transports reaching one service audit under one name, and a name only this file knew would be
    // a route the allow-list never received.
    expect(tool().action).toBe(DOC_AGENT_ACTIONS.request)
    expect(tool().authRef).toBeUndefined()
  })

  it('has a JSON Schema in the MCP layer, so no client has to guess its arguments', () => {
    expect(toolsWithSchema()).toContain(DOC_AGENT_TOOL)
  })

  it('carries no pk subset note, because it is not a pk read', () => {
    const description = descriptionFor(tool().axis, tool().title)
    expect(description).toBe(tool().title)
    expect(description).not.toContain(PK_SUBSET_NOTE)
  })

  it('says in its own title that it returns a draft and never a write', () => {
    expect(tool().title).toMatch(/draft/)
    expect(tool().title).toMatch(/never a write/)
  })
})

describe('the caller kind', () => {
  // The transport's two words become the corpus's two callers. The third corpus member, `page`, is
  // unreachable from here by construction: no MCP call is a person on the page of the agent.
  it('maps an editor session to a session and an agent attempt to a pipeline agent', () => {
    expect(callerKindOf('editor')).toBe('session')
    expect(callerKindOf('agent')).toBe('pipeline-agent')
  })

  it('passes an absent caller kind through as absent, so admission fails closed', () => {
    expect(callerKindOf(undefined)).toBeUndefined()
  })

  it('hands the mapped caller and the frozen principal to the agent, never a field of the input', async () => {
    await tool().handler(
      ctx({ prompt: 'document the retry', caller: { kind: 'page', username: 'wang' } }, 'editor'),
    )
    expect(agent.request).toHaveBeenCalledWith({
      caller: { kind: 'session', username: 'wang' },
      prompt: 'document the retry',
      verdict: undefined,
      supplied: undefined,
      needsCodeAnalysis: undefined,
      acknowledgedReport: undefined,
      run: undefined,
    })
  })

  it('sends an attempt through as a pipeline agent, for the agent to refuse', async () => {
    await tool().handler(ctx({ prompt: 'p' }, 'agent'))
    expect(agent.request.mock.calls[0][0]).toMatchObject({
      caller: { kind: 'pipeline-agent', username: 'wang' },
    })
  })

  it('declares no caller at all when the transport declared none', async () => {
    await tool().handler(ctx({ prompt: 'p' }))
    expect(agent.request.mock.calls[0][0]).toMatchObject({ caller: undefined })
  })
})

describe('the arguments this handler refuses', () => {
  it('refuses a missing or blank prompt rather than opening a chain for it', async () => {
    await expect(tool().handler(ctx({}, 'editor'))).rejects.toThrow(/prompt is required/)
    await expect(tool().handler(ctx({ prompt: '  ' }, 'editor'))).rejects.toThrow(
      /prompt is required/,
    )
    expect(agent.request).not.toHaveBeenCalled()
  })

  it('refuses a verdict outside the three, rather than reading it as no verdict', async () => {
    await expect(tool().handler(ctx({ prompt: 'p', verdict: 'meh' }, 'editor'))).rejects.toThrow(
      /verdict must be one of/,
    )
  })

  it('passes the optional arguments through when they are there', async () => {
    await tool().handler(
      ctx(
        {
          prompt: 'p',
          verdict: 'too-long',
          supplied: 'text',
          acknowledgedReport: 'sha',
        },
        'editor',
      ),
    )
    expect(agent.request.mock.calls[0][0]).toMatchObject({
      verdict: 'too-long',
      supplied: 'text',
      acknowledgedReport: 'sha',
    })
  })

  // THE SECOND TWO-CALL SHAPE, whose second half this handler dropped exactly as the HTTP route
  // did. The service no longer infers the acceptance of an offer from the shape of a follow-up: it
  // is named, by the id of the answer it is about, and a call that continues a run while naming
  // neither the report nor the answer is refused. So this lane advertised `run` as the way to take
  // an offer up while never forwarding the one field that makes it one.
  it('carries the answer an acceptance names, so the offer of an answered run can be taken up', async () => {
    await tool().handler(ctx({ prompt: 'yes, document it', acknowledgedAnswer: 'ans' }, 'editor'))
    expect(agent.request.mock.calls[0][0]).toMatchObject({ acknowledgedAnswer: 'ans' })
  })

  it('refuses an acknowledgedAnswer that is not a string, as it refuses the report beside it', async () => {
    await expect(
      tool().handler(ctx({ prompt: 'p', acknowledgedAnswer: 7 }, 'editor')),
    ).rejects.toThrow(/acknowledgedAnswer must be a string/)
    expect(agent.request).not.toHaveBeenCalled()
  })

  // The MCP lane behind the HTTP lane. Both HTTP routes read this flag and neither this handler nor
  // the schema did, which left the "documented plus too-thin" row unreachable over MCP: that row
  // reads the code only where the pages record where the topic lives, no page of this deployment
  // records one, and this transport has no feedback tool to ask for the read on a second round.
  it('carries the code-analysis flag, so the too-thin row can be asked to read the code', async () => {
    await tool().handler(
      ctx({ prompt: 'the deploy page is too thin', needsCodeAnalysis: true }, 'editor'),
    )
    expect(agent.request.mock.calls[0][0]).toMatchObject({ needsCodeAnalysis: true })
  })

  // `false` is a caller saying no to the read and travels as itself, and absent is what every
  // caller had before the field existed: the row then decides for itself, which is not the same
  // statement.
  it('keeps a declined analysis and an unmentioned one apart', async () => {
    await tool().handler(ctx({ prompt: 'p', needsCodeAnalysis: false }, 'editor'))
    expect(agent.request.mock.calls[0][0].needsCodeAnalysis).toBe(false)
    await tool().handler(ctx({ prompt: 'p' }, 'editor'))
    expect(agent.request.mock.calls[1][0].needsCodeAnalysis).toBeUndefined()
  })

  it('refuses a code-analysis flag that is not a boolean rather than reading it as a yes', async () => {
    await expect(
      tool().handler(ctx({ prompt: 'p', needsCodeAnalysis: 'yes' }, 'editor')),
    ).rejects.toThrow(/needsCodeAnalysis must be a boolean/)
    expect(agent.request).not.toHaveBeenCalled()
  })

  it('refuses a run that is not a string rather than opening a fresh one', async () => {
    await expect(tool().handler(ctx({ prompt: 'p', run: 7 }, 'editor'))).rejects.toThrow(
      /run must be a string/,
    )
    expect(agent.request).not.toHaveBeenCalled()
  })
})

// The run's owner is its `requestedBy`, which is the caller's username, so a signed-in developer
// continues their own run through `resumedRun` and nothing is kept here. A session with no person
// behind it is `mcp-service`, whose comparison with itself would admit everyone: that one is refused.
describe('the run a caller may continue', () => {
  it('forwards a run from a signed-in person, who owns it through requestedBy', async () => {
    await tool().handler(
      ctx({ prompt: 'yes, remove it', acknowledgedReport: 'sha', run: 'run-1' }, 'editor', 'wang'),
    )
    expect(agent.request.mock.calls[0][0]).toMatchObject({
      caller: { kind: 'session', username: 'wang' },
      acknowledgedReport: 'sha',
      run: 'run-1',
    })
  })

  it('refuses both tools to a session with no person behind it, and reaches the agent for nothing', async () => {
    process.env.MCP_DOCUMENT_REQUIRES_LOGIN = 'true'
    try {
      await refusesService()
    } finally {
      delete process.env.MCP_DOCUMENT_REQUIRES_LOGIN
    }
  })

  it('lets the service principal through while MCP_DOCUMENT_REQUIRES_LOGIN is off', async () => {
    const t = tools()[0]
    await t.handler({ ...ctx({ prompt: 'p' }, 'editor', 'mcp-service'), tool: t.name })
    expect(agent.request).toHaveBeenCalled()
  })

  async function refusesService(): Promise<void> {
    for (const t of tools()) {
      await expect(
        t.handler({ ...ctx({ prompt: 'p', run: 'run-1' }, 'editor', 'mcp-service'), tool: t.name }),
      ).rejects.toThrow(/needs a signed-in person/)
    }
    expect(agent.request).not.toHaveBeenCalled()
    expect(agent.feedback).not.toHaveBeenCalled()
  }
})

// UC-KNOW-11, over the session lane: one round of feedback on a draft, by the person who owns it.
describe('kb.document.feedback', () => {
  const feedbackTool = () => tools()[1]
  const feedbackCtx = (input: Record<string, unknown>, username = 'wang'): CallContext => ({
    ...ctx(input, 'editor', username),
    tool: 'kb.document.feedback',
  })

  it('is a write on the kb axis under the feedback verb', () => {
    expect(feedbackTool().name).toBe(DOC_AGENT_FEEDBACK_TOOL)
    expect(feedbackTool().axis).toBe('kb')
    expect(feedbackTool().kind).toBe('write')
    expect(feedbackTool().action).toBe(DOC_AGENT_ACTIONS.feedback)
    expect(toolsWithSchema()).toContain(DOC_AGENT_FEEDBACK_TOOL)
  })

  it('hands the caller and the draft pair to DocAgentService.feedback', async () => {
    await feedbackTool().handler(
      feedbackCtx({
        chain: 'c1',
        draftId: 'd1',
        prompt: 'drop the second paragraph',
        direction: 'remove',
        needsCodeAnalysis: false,
      }),
    )
    expect(agent.feedback.mock.calls[0][0]).toEqual({
      caller: { kind: 'session', username: 'wang' },
      chain: 'c1',
      id: 'd1',
      prompt: 'drop the second paragraph',
      direction: 'remove',
      needsCodeAnalysis: false,
    })
  })

  it('refuses a blank prompt, a missing draft and an unknown direction before the service', async () => {
    const ok = { chain: 'c1', draftId: 'd1', prompt: 'p' }
    await expect(feedbackTool().handler(feedbackCtx({ ...ok, prompt: ' ' }))).rejects.toThrow(
      /prompt is required/,
    )
    await expect(feedbackTool().handler(feedbackCtx({ chain: 'c1', prompt: 'p' }))).rejects.toThrow(
      /draftId is required/,
    )
    await expect(
      feedbackTool().handler(feedbackCtx({ ...ok, direction: 'sideways' })),
    ).rejects.toThrow(/direction must be one of/)
    expect(agent.feedback).not.toHaveBeenCalled()
  })
})
