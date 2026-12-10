import { TextGenAgentProvider } from './textgen-agent-provider'
import type { AgentDescriptor } from '../core/registry/descriptor'
import type { CallContext, ToolGateway } from '../core/registry/spi'

function descriptor(toolset: string[]): AgentDescriptor {
  return {
    id: 'real-1',
    provider: 'test',
    location: 'cloud',
    executorProvider: 'real',
    toolset,
  } as unknown as AgentDescriptor
}

// A gateway exposing two tools; records the calls so we can assert governed tool-use still happens.
function fakeGateway(): { gateway: ToolGateway; invoked: string[] } {
  const invoked: string[] = []
  const gateway: ToolGateway = {
    list: () => [{ name: 'erpnext.thread.read' }, { name: 'gitlab.mr.read' }] as never,
    invoke: async (name: string) => {
      invoked.push(name)
      return { outcome: 'ok' } as never
    },
  } as unknown as ToolGateway
  return { gateway, invoked }
}

const ctx: CallContext = {} as CallContext

describe('TextGenAgentProvider', () => {
  it('walks the filtered toolset and generates output from prompt (system) + input text (user)', async () => {
    const calls: Array<{ system: string; user: string }> = []
    const provider = new TextGenAgentProvider(
      descriptor(['erpnext.thread.read', 'gitlab.mr.read']),
      async (system, user) => {
        calls.push({ system, user })
        return 'AI ANSWER'
      },
    )
    const { gateway, invoked } = fakeGateway()

    const result = await provider.run(
      { prompt: 'You are a code reviewer.', input: { text: 'review this diff' } },
      gateway,
      ctx,
    )

    expect(invoked).toEqual(['erpnext.thread.read', 'gitlab.mr.read'])
    expect(result.steps).toHaveLength(2)
    expect(calls[0]).toEqual({ system: 'You are a code reviewer.', user: 'review this diff' })
    expect(result.output).toEqual({ text: 'AI ANSWER' })
  })

  // The same rule as in MockAgentProvider; it is written here because the tool loops of these two
  // providers are a pair of twins — the family of defects that keeps showing up on this branch is
  // "the fix is applied to only one side of the seam it split open". Once the gateway refuses a
  // call whose arguments do not match the contract, this step has to be recorded as a failure
  // carrying the original wording, and run still emits the model output as usual.
  it('records a refused tool call as a failed step instead of killing the run', async () => {
    const provider = new TextGenAgentProvider(descriptor(['gitlab.mr.read']), async () => 'AI')
    const gateway: ToolGateway = {
      list: () => [{ name: 'gitlab.mr.read' }] as never,
      invoke: () => Promise.reject(new Error('gitlab.mr.read: "iid" is required')),
    } as unknown as ToolGateway

    const result = await provider.run({ prompt: 'p', input: { text: 't' } }, gateway, ctx)

    expect(result.steps).toEqual([
      { tool: 'gitlab.mr.read', outcome: 'error', reason: 'gitlab.mr.read: "iid" is required' },
    ])
    expect(result.output).toEqual({ text: 'AI' })
  })

  it('falls back to serialising the input when no text field is present', async () => {
    let receivedUser = ''
    const provider = new TextGenAgentProvider(descriptor([]), async (_system, user) => {
      receivedUser = user
      return 'x'
    })
    const { gateway } = fakeGateway()
    await provider.run({ prompt: 'p', input: { iid: 42 } }, gateway, ctx)
    expect(receivedUser).toBe(JSON.stringify({ iid: 42 }))
  })
})
