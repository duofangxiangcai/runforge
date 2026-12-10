import { GatewayRefusal, type ModelGateway, type RefusalCode } from '../../ai-provider'
import * as claudeCli from './claude-cli-streamer'
import {
  selectAgenticStreamer,
  selectCodeAgenticStreamer,
  selectStreamer,
  selectWorkspaceStreamer,
} from './provider-selection'

// R-17 to R-26 (the KB, translation, diagram and workspace purposes) on a recording gateway fake:
// the fake holds a route table (purpose -> upstream name, or the refusal code the route would give)
// and records which purpose reached which upstream. The booked-row and mock-log halves of these
// claims are the gateway's own (gateway.service.spec, I-02); what is pinned here is that this seam
// names its purpose, reads the route at the call and never turns a refusal into an answer.

type Wire = 'openai' | 'anthropic' | 'cli'
type RouteEntry = { upstream: string; wire?: Wire } | { refuse: RefusalCode }

function fakeGateway(routes: Record<string, RouteEntry>) {
  const calls: { purpose: string; upstream: string; userText: string }[] = []
  const admissions: string[] = []
  const released: string[] = []
  const cliEnvAsked: string[] = []
  const ended: string[] = []
  const entry = (purpose: string): { upstream: string; wire: Wire } => {
    const route = routes[purpose]
    if (!route) throw new GatewayRefusal('purpose-unassigned', `${purpose} has no route`)
    if ('refuse' in route) throw new GatewayRefusal(route.refuse, `${purpose}: ${route.refuse}`)
    return { upstream: route.upstream, wire: route.wire ?? 'openai' }
  }
  const gateway = {
    streamer: (ctx: { purpose: string }) =>
      async function* (input: { userText: string }) {
        const route = entry(ctx.purpose)
        calls.push({ purpose: ctx.purpose, upstream: route.upstream, userText: input.userText })
        yield `${route.upstream} answer`
      },
    wireOf: async (ctx: { purpose: string }) => entry(ctx.purpose).wire,
    routeOf: (ctx: { purpose: string }) => {
      try {
        return entry(ctx.purpose)
      } catch (refusal) {
        return refusal
      }
    },
    anthropic: (ctx: { purpose: string }) => ({
      client: {
        messages: {
          stream: () =>
            (async function* () {
              yield { type: 'content_block_start', index: 0, content_block: { type: 'text' } }
              yield {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: `${entry(ctx.purpose).upstream} sdk` },
              }
              yield { type: 'message_delta', delta: { stop_reason: 'end_turn' } }
            })(),
        },
      },
      model: ctx.purpose,
    }),
    cliEnv: (ctx: { purpose: string }) => {
      cliEnvAsked.push(ctx.purpose)
      return {
        env: { PATH: '/bin', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' },
        model: ctx.purpose,
        end: () => void ended.push(ctx.purpose),
      }
    },
    admitCli: async (ctx: { purpose: string }) => {
      admissions.push(ctx.purpose)
      return { release: async () => void released.push(ctx.purpose) }
    },
  } as unknown as ModelGateway
  return { gateway, calls, admissions, released, cliEnvAsked, ended, routes }
}

async function drain(stream: AsyncIterable<string>): Promise<string> {
  let out = ''
  for await (const part of stream) out += part
  return out
}

const input = { system: 'S', userText: 'question' }

describe.each(['kb-answer', 'kb-translation', 'diagram'])('selectStreamer(%s)', (purpose) => {
  it('sends its own purpose and answers on the assigned route', async () => {
    const f = fakeGateway({ [purpose]: { upstream: 'A' } })
    expect(await drain(selectStreamer(f.gateway, purpose)(input))).toBe('A answer')
    expect(f.calls).toEqual([{ purpose, upstream: 'A', userText: 'question' }])
  })

  it('reads the route at every call: a changed route serves the next call', async () => {
    const f = fakeGateway({ [purpose]: { upstream: 'A' } })
    const streamer = selectStreamer(f.gateway, purpose)
    await drain(streamer(input))
    f.routes[purpose] = { upstream: 'B' }
    await drain(streamer(input))
    expect(f.calls.map((c) => c.upstream)).toEqual(['A', 'B'])
  })

  it('throws the typed refusal instead of returning no streamer or a template answer', async () => {
    const f = fakeGateway({})
    const streamer = selectStreamer(f.gateway, purpose)
    expect(streamer).toEqual(expect.any(Function))
    await expect(drain(streamer(input))).rejects.toMatchObject({ code: 'purpose-unassigned' })
    expect(f.calls).toEqual([])
  })
})

// A login-CLI route (`auth_mode = 'cli-login'`) has no HTTP upstream. Before the gateway, a host with
// a claude CLI and no API key answered every tool-less call on that CLI's own login (selectStreamer
// at 2a829cc04), and the env import keeps that route, so the seam runs the CLI for it (P-8).
describe('selectStreamer on a login-CLI route', () => {
  let spy: jest.SpyInstance
  beforeEach(() => {
    spy = jest.spyOn(claudeCli, 'createClaudeCliStreamer').mockReturnValue(async function* () {
      yield 'login answer'
    })
  })
  afterEach(() => spy.mockRestore())

  it('runs the claude CLI tool-less on the gateway-built env, admitted and released', async () => {
    const f = fakeGateway({ 'kb-answer': { upstream: 'L', wire: 'cli' } })
    const streamer = selectStreamer(
      f.gateway,
      'kb-answer',
      { deadlineMs: 7, idleMs: 3 },
      () => 'claude',
    )
    expect(await drain(streamer(input))).toBe('login answer')
    const config = spy.mock.calls[0][0]
    expect(config).toMatchObject({
      bin: 'claude',
      model: 'kb-answer',
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' },
      timeouts: { totalMs: 7, idleMs: 3 },
    })
    expect(config.allowedTools).toBeUndefined()
    expect(config.cwd).toBeUndefined()
    expect(f.calls).toEqual([]) // no in-process HTTP call
    expect(f.admissions).toEqual(['kb-answer'])
    expect(f.released).toEqual(['kb-answer'])
    expect(f.ended).toEqual(['kb-answer'])
  })

  it('reads the route at every call: a route moved off the CLI is served over HTTP', async () => {
    const f = fakeGateway({ diagram: { upstream: 'L', wire: 'cli' } })
    const streamer = selectStreamer(f.gateway, 'diagram', {}, () => 'claude')
    await drain(streamer(input))
    f.routes.diagram = { upstream: 'B' }
    expect(await drain(streamer(input))).toBe('B answer')
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('a missing claude binary is an error, and nothing is admitted', async () => {
    const f = fakeGateway({ 'kb-answer': { upstream: 'L', wire: 'cli' } })
    await expect(
      drain(selectStreamer(f.gateway, 'kb-answer', {}, () => null)(input)),
    ).rejects.toThrow(/claude CLI is not installed/)
    expect(f.admissions).toEqual([])
  })
})

describe('selectAgenticStreamer', () => {
  const params = { system: 'S', messages: [{ role: 'user' as const, content: 'q' }], tools: [] }

  it('anthropic wire: the SDK tool round on the gateway client, model = the purpose', async () => {
    const f = fakeGateway({ 'kb-agentic': { upstream: 'A', wire: 'anthropic' } })
    const seen: string[] = []
    const turn = await selectAgenticStreamer(f.gateway, 'kb-agentic')(params, (t) => seen.push(t))
    expect(seen).toEqual(['A sdk'])
    expect(turn.content).toEqual([{ type: 'text', text: 'A sdk' }])
    expect(f.admissions).toEqual([])
  })

  it('openai wire: the text protocol over a gateway text call on kb-agentic', async () => {
    const f = fakeGateway({ 'kb-agentic': { upstream: 'A', wire: 'openai' } })
    const turn = await selectAgenticStreamer(f.gateway, 'kb-agentic')(params, () => undefined)
    expect(f.calls.map((c) => c.purpose)).toEqual(['kb-agentic'])
    expect(turn.content).toEqual([{ type: 'text', text: 'A answer' }])
  })

  it('cli wire: admitted and released around the CLI call, on the gateway-built env', async () => {
    const spy = jest
      .spyOn(claudeCli, 'createClaudeCliStreamer')
      .mockReturnValue(async function* () {
        yield 'cli answer'
      })
    const f = fakeGateway({ 'kb-agentic': { upstream: 'L', wire: 'cli' } })
    await selectAgenticStreamer(f.gateway, 'kb-agentic', () => 'claude')(params, () => undefined)
    expect(f.admissions).toEqual(['kb-agentic'])
    expect(f.released).toEqual(['kb-agentic'])
    expect(spy.mock.calls[0][0]).toMatchObject({
      bin: 'claude',
      model: 'kb-agentic',
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' },
    })
    spy.mockRestore()
  })

  it('an unassigned purpose is a typed refusal, nothing admitted', async () => {
    const f = fakeGateway({})
    await expect(
      selectAgenticStreamer(f.gateway, 'kb-agentic')(params, () => undefined),
    ).rejects.toMatchObject({ code: 'purpose-unassigned' })
    expect(f.admissions).toEqual([])
  })
})

describe('the CLI-bound selectors (code search, workspace)', () => {
  const params = { system: 'S', messages: [{ role: 'user' as const, content: 'q' }], tools: [] }
  let spy: jest.SpyInstance
  beforeEach(() => {
    spy = jest.spyOn(claudeCli, 'createClaudeCliStreamer').mockReturnValue(async function* () {
      yield 'file answer'
    })
  })
  afterEach(() => spy.mockRestore())

  it('code search on the anthropic wire runs the CLI read-only on the roots, no admission of its own', async () => {
    const f = fakeGateway({ 'kb-code-search': { upstream: 'A', wire: 'anthropic' } })
    await selectCodeAgenticStreamer(
      f.gateway,
      'kb-code-search',
      ['/srv/a', '/srv/b'],
      () => 'claude',
    )(params, () => undefined)
    expect(spy.mock.calls[0][0]).toMatchObject({
      cwd: '/srv/a',
      addDirs: ['/srv/a', '/srv/b'],
      allowedTools: ['Read', 'Grep', 'Glob'],
    })
    expect(f.admissions).toEqual([])
    expect(f.cliEnvAsked).toEqual(['kb-code-search'])
    // The spawn's internal token is revoked once the CLI has ended (Task 5.9).
    expect(f.ended).toEqual(['kb-code-search'])
  })

  it('code search on the openai wire is refused wire-mismatch: it cannot read files', async () => {
    const f = fakeGateway({ 'kb-code-search': { upstream: 'A', wire: 'openai' } })
    await expect(
      selectCodeAgenticStreamer(
        f.gateway,
        'kb-code-search',
        ['/srv/a'],
        () => 'claude',
      )(params, () => undefined),
    ).rejects.toMatchObject({ code: 'wire-mismatch' })
    expect(spy).not.toHaveBeenCalled()
  })

  it.each([
    ['docs-workspace', false, ['Read', 'Grep', 'Glob']],
    ['station6-draft', true, ['Read', 'Grep', 'Glob', 'Write', 'Edit']],
  ])(
    '%s runs the CLI in its directory with the tools it may have',
    async (purpose, write, tools) => {
      const f = fakeGateway({ [purpose]: { upstream: 'L', wire: 'cli' } })
      const out = await drain(
        selectWorkspaceStreamer(
          f.gateway,
          purpose,
          '/ws',
          { write, totalMs: 5, idleMs: 3 },
          () => 'claude',
        )(input),
      )
      expect(out).toBe('file answer')
      expect(spy.mock.calls[0][0]).toMatchObject({
        cwd: '/ws',
        addDirs: ['/ws'],
        allowedTools: tools,
        timeouts: { totalMs: 5, idleMs: 3 },
      })
      expect(f.admissions).toEqual([purpose])
      expect(f.released).toEqual([purpose])
    },
  )

  it('a missing claude binary is an error, and a login route is not admitted for it', async () => {
    const f = fakeGateway({ 'docs-workspace': { upstream: 'L', wire: 'cli' } })
    await expect(
      drain(selectWorkspaceStreamer(f.gateway, 'docs-workspace', '/ws', {}, () => null)(input)),
    ).rejects.toThrow(/claude CLI is not installed/)
    expect(f.admissions).toEqual([])
  })

  it('releases the admission when the CLI call fails', async () => {
    spy.mockReturnValue(async function* () {
      throw new Error('cli died')
      yield ''
    })
    const f = fakeGateway({ 'docs-workspace': { upstream: 'L', wire: 'cli' } })
    await expect(
      drain(selectWorkspaceStreamer(f.gateway, 'docs-workspace', '/ws', {}, () => 'claude')(input)),
    ).rejects.toThrow('cli died')
    expect(f.released).toEqual(['docs-workspace'])
  })
})
