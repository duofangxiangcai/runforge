import type { AgentDescriptor } from './descriptor'
import { MockAgentProvider } from './mock-agent-provider'
import { filterGateway } from './spi'
import type { CallContext, ToolDef, ToolGateway, ToolResult } from './spi'

const ctx: CallContext = { identity: { username: 'wang', role: 'CN Developer' } }

// A stub ToolGateway over a curated surface — records every invoke so we can assert the agent only
// ever reaches tools inside its toolset.
function stubGateway(tools: ToolDef[], invoked: string[]): ToolGateway {
  return {
    list: () => tools,
    invoke: (tool, _input, _c): Promise<ToolResult> => {
      invoked.push(tool)
      return Promise.resolve({ tool, outcome: 'ok', data: { ran: tool } })
    },
  }
}

const surface: ToolDef[] = [
  { name: 'kb.search', kind: 'read', action: 'kb.search', title: 'KB search' },
  { name: 'gitlab.mr.read', kind: 'read', action: 'mr.read', title: 'Read MR' },
  { name: 'gitlab.mr.comment', kind: 'write', action: 'mr.comment', title: 'Comment MR' },
]

describe('filterGateway', () => {
  it('lists only the intersection of the surface and the toolset', () => {
    const invoked: string[] = []
    const filtered = filterGateway(stubGateway(surface, invoked), ['kb.search'])
    expect(filtered.list().map((t) => t.name)).toEqual(['kb.search'])
  })

  it('refuses to invoke a tool outside the toolset', async () => {
    const invoked: string[] = []
    const filtered = filterGateway(stubGateway(surface, invoked), ['kb.search'])
    await expect(filtered.invoke('gitlab.mr.comment', undefined, ctx)).rejects.toThrow(/toolset/)
    expect(invoked).toHaveLength(0) // never reached the underlying gateway
  })
})

describe('MockAgentProvider', () => {
  const desc: AgentDescriptor = {
    id: 'diagram-agent',
    kind: 'agent',
    contractVersion: '1.0.0',
    displayName: 'Diagram agent',
    location: 'local',
    status: 'enabled',
    capabilities: ['agent.run.diagram'],
    tags: ['agent'],
    provider: 'mock',
    executorProvider: 'mock',
    toolset: ['kb.search'],
  }

  it('runs through a gateway filtered to its toolset — only touching bound tools', async () => {
    const invoked: string[] = []
    const provider = new MockAgentProvider(desc)
    const result = await provider.run({ prompt: 'draw it' }, stubGateway(surface, invoked), ctx)
    expect(invoked).toEqual(['kb.search']) // the other surface tools were filtered away
    expect(result.agent).toBe('diagram-agent')
    expect(result.steps).toEqual([{ tool: 'kb.search', outcome: 'ok' }])
  })

  // The **input contract a tool declares** and the input of this run are not the same thing:
  // kb.search wants `q`, whereas the input of the run is a job run. The gateway used to turn an
  // empty `q` into `{hits: []}` and hand it back, and that step was recorded as `outcome: 'ok'` — a
  // fake record saying "we looked, and there was nothing" (design 2026-08-04 §6.1). The gateway now
  // rejects it at the door, so here the step has to be recorded truthfully as a failure: do not
  // pretend success, and do not kill the whole run just because one tool is not usable (the output
  // of this run comes from the model / a deterministic transformation, not from this loop).
  it('records a tool the run input cannot satisfy as a FAILED step, and still finishes the run', async () => {
    const refusing: ToolGateway = {
      list: () => surface.filter((t) => t.name === 'kb.search'),
      invoke: () => Promise.reject(new Error('kb.search: "q" is required')),
    }
    const result = await new MockAgentProvider(desc).run({ prompt: 'draw it' }, refusing, ctx)
    expect(result.steps).toEqual([
      { tool: 'kb.search', outcome: 'error', reason: 'kb.search: "q" is required' },
    ])
    expect(result.output).toBeTruthy()
  })

  it('refuses a descriptor whose executorProvider is not mock', () => {
    expect(() => new MockAgentProvider({ ...desc, executorProvider: 'real' })).toThrow(/mock/)
  })
})
