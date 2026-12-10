import {
  GatewayRefusal,
  PURPOSES,
  type CallContext,
  type GatewayCallOptions,
  type ModelGateway,
} from '../ai-provider'
import * as claudeCli from '../kb/answer/claude-cli-streamer'
import type { StreamInput } from '../model-http/chat-stream'
import { TextGenerationService } from './textgen.service'

// R-16, R-19, R-24, R-25 and the workspace half of R-26 at the TextGen seam, on a recording gateway
// fake: the fake holds a route table (purpose -> upstream name and wire) and records which purpose
// reached which upstream. Booked rows and the mock log are the gateway's own (gateway.service.spec);
// what is pinned here is that every call names its purpose, the route is read at the call, and a
// purpose without a route is refused, never answered from somewhere else.

type Wire = 'openai' | 'anthropic' | 'cli'

function fakeGateway(routes: Record<string, { upstream: string; wire?: Wire }>) {
  const calls: {
    ctx: CallContext
    opts?: GatewayCallOptions
    upstream: string
    input: StreamInput
  }[] = []
  const cliEnvAsked: CallContext[] = []
  const routeOf = (ctx: CallContext) => {
    const route = routes[ctx.purpose]
    return route
      ? { upstream: route.upstream, wire: route.wire ?? 'openai' }
      : new GatewayRefusal('purpose-unassigned', `${ctx.purpose} has no route`)
  }
  const entry = (ctx: CallContext) => {
    const route = routeOf(ctx)
    if (route instanceof GatewayRefusal) throw route
    return route
  }
  const gateway = {
    routeOf,
    wireOf: async (ctx: CallContext) => entry(ctx).wire,
    streamer: (ctx: CallContext, opts?: GatewayCallOptions) =>
      async function* (input: StreamInput) {
        const { upstream } = entry(ctx)
        calls.push({ ctx, opts, upstream, input })
        yield `${upstream} `
        yield 'answer'
      },
    cliEnv: (ctx: CallContext) => {
      cliEnvAsked.push(ctx)
      return { env: { PATH: '/bin' }, model: `${entry(ctx).upstream}-model`, end: () => undefined }
    },
    admitCli: async () => ({ release: async () => undefined }),
  } as unknown as ModelGateway
  return { gateway, calls, cliEnvAsked, routes }
}

const svc = (gateway: ModelGateway, bin: string | null = 'claude') =>
  new TextGenerationService(gateway, () => bin)

// Every id a `TextGenerationService` consumer passes (one per consumer, found by grep over the
// `generate(` call sites): the reconciled list of Task 5.6.
const CONSUMER_PURPOSES = [
  'agent-executor',
  'textgen:relay',
  'textgen:handoff',
  'textgen:requirement-session',
  'textgen:requirement-interrogation',
  'textgen:clarify-product-owner',
  'textgen:clarify-ui-ux',
  'textgen:docs-agent',
  'textgen:doc-review',
  'textgen:text-clarify',
  'textgen:eval-uc-capabilities',
  'textgen:station4-assembly',
  'textgen:ai-ops-station-runner',
  'textgen:alert-opinion',
  'send-back-translation',
  'mr-review',
]
const WORKSPACE_PURPOSES = ['docs-workspace', 'station6-draft', 'requirement-workspace']

describe.each(CONSUMER_PURPOSES)('generate(purpose %s)', (purpose) => {
  it('is a declared tool-less purpose', () => {
    const decl = PURPOSES.find((p) => p.id === purpose)
    expect(decl).toMatchObject({ tools: false, class: 'interactive' })
  })

  it('sends its purpose and answers on the assigned route', async () => {
    const f = fakeGateway({ [purpose]: { upstream: 'A' } })
    await expect(svc(f.gateway).generate('S', 'u', { purpose })).resolves.toBe('A answer')
    expect(f.calls.map((c) => [c.ctx.purpose, c.upstream])).toEqual([[purpose, 'A']])
  })

  it('reads the route at every call: a changed route serves the next call', async () => {
    const f = fakeGateway({ [purpose]: { upstream: 'A' } })
    const textgen = svc(f.gateway)
    await textgen.generate('S', 'u', { purpose })
    f.routes[purpose] = { upstream: 'B' }
    await textgen.generate('S', 'u', { purpose })
    expect(f.calls.map((c) => c.upstream)).toEqual(['A', 'B'])
  })

  it('without a route: refused purpose-unassigned, available() false, nothing sent', async () => {
    const f = fakeGateway({})
    const textgen = svc(f.gateway)
    expect(textgen.available(purpose)).toBe(false)
    await expect(textgen.generate('S', 'u', { purpose })).rejects.toMatchObject({
      status: 503,
      cause: { code: 'purpose-unassigned' },
    })
    expect(f.calls).toEqual([])
  })
})

describe('generate', () => {
  it('a login-CLI route: the claude CLI answers tool-less, with the call context and budget (P-8)', async () => {
    const spy = jest
      .spyOn(claudeCli, 'createClaudeCliStreamer')
      .mockReturnValue(async function* () {
        yield 'login answer'
      })
    try {
      const f = fakeGateway({ 'textgen:relay': { upstream: 'L', wire: 'cli' } })
      const out = await svc(f.gateway).generate('S', 'u', {
        purpose: 'textgen:relay',
        ticketId: 'WB-7',
        budget: { totalMs: 9, idleMs: 4 },
      })
      expect(out).toBe('login answer')
      expect(f.calls).toEqual([]) // no in-process HTTP call
      expect(f.cliEnvAsked).toEqual([expect.objectContaining({ purpose: 'textgen:relay' })])
      expect(spy.mock.calls[0][0]).toMatchObject({
        bin: 'claude',
        model: 'L-model',
        timeouts: { totalMs: 9, idleMs: 4 },
      })
      expect(spy.mock.calls[0][0].allowedTools).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
  })

  it('available() answers per purpose, from the route', () => {
    const f = fakeGateway({ 'textgen:relay': { upstream: 'A' } })
    expect(svc(f.gateway).available('textgen:relay')).toBe(true)
    expect(svc(f.gateway).available('textgen:handoff')).toBe(false)
  })

  it('R-19: send-back-translation carries the ticket and job run into the call context', async () => {
    const f = fakeGateway({ 'send-back-translation': { upstream: 'A' } })
    await svc(f.gateway).generate('S', 'u', {
      purpose: 'send-back-translation',
      ticketId: 'WB-7',
      jobRunId: 41,
    })
    expect(f.calls[0].ctx).toEqual({
      purpose: 'send-back-translation',
      ticketId: 'WB-7',
      jobRunId: 41,
    })
  })

  it('maps agentRef into the call context as agent, and leaves the bridge label alone', async () => {
    const f = fakeGateway({ 'send-back-translation': { upstream: 'A' } })
    const agentRef = { id: 'agent:doc-review', version: 'v-1' }
    await svc(f.gateway).generate('S', 'u', {
      purpose: 'send-back-translation',
      agent: 'agent:doc-review',
      agentRef,
    })
    expect(f.calls[0].ctx).toEqual({ purpose: 'send-back-translation', agent: agentRef })
    expect(f.calls[0].input.purpose).toBe('agent:doc-review')
  })

  it('hands the caller budget to the call as deadline and idle bound, and nothing without one', async () => {
    const f = fakeGateway({ 'textgen:docs-agent': { upstream: 'A' } })
    const textgen = svc(f.gateway)
    await textgen.generate('S', 'u', {
      purpose: 'textgen:docs-agent',
      budget: { totalMs: 450_000, idleMs: 60_000 },
    })
    await textgen.generate('S', 'u', { purpose: 'textgen:docs-agent' })
    expect(f.calls.map((c) => c.opts)).toEqual([{ deadlineMs: 450_000, idleMs: 60_000 }, {}])
  })

  it('passes only system and user text, plus the asking agent as the bridge label', async () => {
    const f = fakeGateway({ 'textgen:clarify-ui-ux': { upstream: 'A' } })
    const textgen = svc(f.gateway)
    await textgen.generate('S', 'u', { purpose: 'textgen:clarify-ui-ux', agent: 'agent:ui-ux' })
    await textgen.generate('S', 'u', { purpose: 'textgen:clarify-ui-ux' })
    expect(f.calls.map((c) => c.input)).toEqual([
      { system: 'S', userText: 'u', purpose: 'agent:ui-ux' },
      { system: 'S', userText: 'u' },
    ])
  })
})

describe.each(WORKSPACE_PURPOSES)('generateInWorkspace(purpose %s)', (purpose) => {
  let spawned: Parameters<typeof claudeCli.createClaudeCliStreamer>[0][]
  beforeEach(() => {
    spawned = []
    jest.spyOn(claudeCli, 'createClaudeCliStreamer').mockImplementation((config) => {
      spawned.push(config)
      return async function* () {
        yield `${config.model} `
        yield 'read the repo'
      }
    })
  })
  afterEach(() => jest.restoreAllMocks())

  it('is a declared tool purpose on the anthropic or cli wire only', () => {
    expect(PURPOSES.find((p) => p.id === purpose)).toMatchObject({
      tools: true,
      wires: ['anthropic', 'cli'],
    })
  })

  it('runs the CLI in the directory on the purpose route, read-only unless asked to write', async () => {
    const f = fakeGateway({ [purpose]: { upstream: 'A', wire: 'anthropic' } })
    const textgen = svc(f.gateway)
    await expect(textgen.generateInWorkspace('S', 'u', '/ws', { purpose })).resolves.toBe(
      'A-model read the repo',
    )
    await textgen.generateInWorkspace('S', 'u', '/ws', { purpose, write: true })
    expect(f.cliEnvAsked.map((c) => c.purpose)).toEqual([purpose, purpose])
    expect(spawned.map((s) => [s.cwd, s.allowedTools])).toEqual([
      ['/ws', ['Read', 'Grep', 'Glob']],
      ['/ws', ['Read', 'Grep', 'Glob', 'Write', 'Edit']],
    ])
  })

  it('maps agentRef into the workspace call context', async () => {
    const f = fakeGateway({ [purpose]: { upstream: 'A', wire: 'anthropic' } })
    const agentRef = { id: 'agent:doc-review', version: 'v-1' }
    await svc(f.gateway).generateInWorkspace('S', 'u', '/ws', { purpose, agentRef })
    expect(f.cliEnvAsked).toEqual([{ purpose, agent: agentRef }])
  })

  it('reads the route at every call: a changed route serves the next call', async () => {
    const f = fakeGateway({ [purpose]: { upstream: 'A', wire: 'anthropic' } })
    const textgen = svc(f.gateway)
    await textgen.generateInWorkspace('S', 'u', '/ws', { purpose })
    f.routes[purpose] = { upstream: 'B', wire: 'anthropic' }
    await textgen.generateInWorkspace('S', 'u', '/ws', { purpose })
    expect(spawned.map((s) => s.model)).toEqual(['A-model', 'B-model'])
  })

  it('without a route: refused purpose-unassigned, workspaceAvailable() false, nothing spawned', async () => {
    const f = fakeGateway({})
    const textgen = svc(f.gateway)
    expect(textgen.workspaceAvailable(purpose)).toBe(false)
    await expect(textgen.generateInWorkspace('S', 'u', '/ws', { purpose })).rejects.toMatchObject({
      status: 503,
      cause: { code: 'purpose-unassigned' },
    })
    expect(spawned).toEqual([])
  })
})

describe('workspaceAvailable', () => {
  it('needs a route on a CLI-capable wire and a local claude binary', () => {
    const f = fakeGateway({
      'docs-workspace': { upstream: 'A', wire: 'anthropic' },
      'station6-draft': { upstream: 'A', wire: 'cli' },
      'requirement-workspace': { upstream: 'A', wire: 'openai' },
    })
    expect(svc(f.gateway).workspaceAvailable('docs-workspace')).toBe(true)
    expect(svc(f.gateway).workspaceAvailable('station6-draft')).toBe(true)
    expect(svc(f.gateway).workspaceAvailable('requirement-workspace')).toBe(false)
    expect(svc(f.gateway, null).workspaceAvailable('docs-workspace')).toBe(false)
  })

  it('R-26: station 6 carries its ticket into the CLI call context', async () => {
    jest.spyOn(claudeCli, 'createClaudeCliStreamer').mockReturnValue(async function* () {
      yield 'page'
    })
    const f = fakeGateway({ 'station6-draft': { upstream: 'A', wire: 'anthropic' } })
    await svc(f.gateway).generateInWorkspace('S', 'u', '/ws', {
      purpose: 'station6-draft',
      ticketId: 'WB-9',
    })
    expect(f.cliEnvAsked).toEqual([{ purpose: 'station6-draft', ticketId: 'WB-9' }])
    jest.restoreAllMocks()
  })
})

// Compile-time half of R-16: `purpose` is required. Never called; the backend typecheck compiles
// spec files, and an unused `@ts-expect-error` fails it.
export function purposeIsRequired(textgen: TextGenerationService): void {
  // @ts-expect-error no call options at all
  void textgen.generate('S', 'u')
  // @ts-expect-error call options without a purpose
  void textgen.generate('S', 'u', { budget: { totalMs: 1 } })
  // @ts-expect-error a workspace call without a purpose
  void textgen.generateInWorkspace('S', 'u', '/ws', { write: true })
}
