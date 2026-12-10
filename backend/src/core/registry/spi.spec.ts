import { filterGateway, walkToolset } from './spi'
import type { CallContext, RunRequest, ToolDef, ToolGateway, ToolResult } from './spi'

const ctx: CallContext = {} as CallContext

function def(name: string, params?: ToolDef['params']): ToolDef {
  return { name, kind: 'read', action: `${name}.read`, title: name, params }
}

// Records what each tool was actually CALLED WITH — the whole point of the projection is that the
// arguments differ per tool, so a gateway double that only records names cannot see this working.
function recordingGateway(tools: ToolDef[]): {
  gateway: ToolGateway
  calls: Array<{ tool: string; input: Record<string, unknown> | undefined }>
} {
  const calls: Array<{ tool: string; input: Record<string, unknown> | undefined }> = []
  const gateway: ToolGateway = {
    list: () => tools,
    invoke: async (tool, input): Promise<ToolResult> => {
      calls.push({ tool, input })
      return { tool, outcome: 'ok', data: null }
    },
  }
  return { gateway, calls }
}

describe('walkToolset argument projection', () => {
  // The defect this exists for: both providers handed the RUN's input to every bound tool. A run
  // carries a ticket; kb.search wants `q`. Every tool declaring a required argument the run does not
  // carry was called anyway and recorded as a failed step — the audit trail filled with refusals that
  // say nothing about the tool and everything about the loop.
  it('projects only the arguments a tool declares, dropping the rest of the run input', async () => {
    const { gateway, calls } = recordingGateway([
      def('kb.search', [
        { name: 'q', required: true, type: 'string', fromRunText: true },
        { name: 'limit', required: false, type: 'integer' },
      ]),
    ])
    const req: RunRequest = {
      prompt: 'p',
      input: { q: 'sepa mandate', limit: 3, ticket: 'REL-1001', text: 'unrelated' },
    }

    const steps = await walkToolset(gateway, req, ctx)

    expect(calls[0].input).toEqual({ q: 'sepa mandate', limit: 3 })
    expect(steps).toEqual([{ tool: 'kb.search', outcome: 'ok' }])
  })

  // A tool whose required arguments this run cannot supply is NOT a failed call — it is a call that
  // should never have been made. Skipping says which argument was missing, which `error` never did.
  it('skips a tool whose required argument the run cannot supply, naming the argument', async () => {
    const { gateway, calls } = recordingGateway([
      def('kb.read', [
        { name: 'documentId', required: true, type: 'string' },
        { name: 'anchor', required: false, type: 'string' },
      ]),
    ])

    const steps = await walkToolset(gateway, { prompt: 'read the ticket', input: {} }, ctx)

    expect(calls).toEqual([]) // the door was never knocked on
    expect(steps).toEqual([
      { tool: 'kb.read', outcome: 'skipped', reason: 'kb.read: this run supplies no "documentId"' },
    ])
  })

  // …and it must name EVERY missing argument, not just the first: an operator who fixes the one
  // reported and re-runs would otherwise learn about the second only on the next cycle.
  it('names every missing required argument, not just the first', async () => {
    const { gateway } = recordingGateway([
      def('docs.read', [
        { name: 'source', required: true, type: 'string' },
        { name: 'path', required: true, type: 'string' },
      ]),
    ])

    const steps = await walkToolset(gateway, { prompt: 'p', input: {} }, ctx)

    expect(steps[0].reason).toBe('docs.read: this run supplies no "source", "path"')
  })

  // The one place the run's free text is allowed to become a tool argument, and it is the CONTRACT
  // that says so (`fromRunText` on the property), not a guess from the type: `kb.read.documentId` and
  // `docs.route.repo` are required strings too, and a ticket body is not an id or a repository.
  it('fills a fromRunText argument from the run text, and only that argument', async () => {
    const { gateway, calls } = recordingGateway([
      def('kb.search', [{ name: 'q', required: true, type: 'string', fromRunText: true }]),
      def('kb.read', [{ name: 'documentId', required: true, type: 'string' }]),
    ])

    const steps = await walkToolset(
      gateway,
      { prompt: 'ignored when text is present', input: { text: 'how does SEPA export work' } },
      ctx,
    )

    expect(calls).toEqual([{ tool: 'kb.search', input: { q: 'how does SEPA export work' } }])
    expect(steps.map((s) => s.outcome)).toEqual(['ok', 'skipped'])
  })

  it('falls back to the prompt when the run input carries no text', async () => {
    const { gateway, calls } = recordingGateway([
      def('kb.search', [{ name: 'q', required: true, type: 'string', fromRunText: true }]),
    ])

    await walkToolset(gateway, { prompt: 'summarise the SEPA rollout', input: {} }, ctx)

    expect(calls[0].input).toEqual({ q: 'summarise the SEPA rollout' })
  })

  // An explicit value always beats the free text: the run said what it wanted.
  it('does not overwrite an argument the run supplied by name', async () => {
    const { gateway, calls } = recordingGateway([
      def('kb.search', [{ name: 'q', required: true, type: 'string', fromRunText: true }]),
    ])

    await walkToolset(gateway, { prompt: 'the prompt', input: { q: 'the explicit query' } }, ctx)

    expect(calls[0].input).toEqual({ q: 'the explicit query' })
  })

  // Blank free text cannot satisfy a required argument — `''` and `'   '` are exactly the values the
  // gateway's own validator refuses, so projecting them would only move the refusal one layer down.
  it('treats blank run text as no text at all', async () => {
    const { gateway, calls } = recordingGateway([
      def('kb.search', [{ name: 'q', required: true, type: 'string', fromRunText: true }]),
    ])

    const steps = await walkToolset(gateway, { prompt: '   ', input: { text: '  ' } }, ctx)

    expect(calls).toEqual([])
    expect(steps[0].outcome).toBe('skipped')
  })

  // The tools with NO declared contract are the mock relays, whose handlers read the run input
  // directly (`str(ctx.input, 'id', 'REL-1001')`). There is nothing to project onto, and projecting
  // onto nothing would hand them `{}` and silently turn every demo run into its defaults.
  it('forwards the run input unchanged to a tool that declares no contract', async () => {
    const { gateway, calls } = recordingGateway([def('erpnext.thread.read')])
    const input = { id: 'REL-2002', extra: true }

    const steps = await walkToolset(gateway, { prompt: 'p', input }, ctx)

    expect(calls[0].input).toEqual(input)
    expect(steps).toEqual([{ tool: 'erpnext.thread.read', outcome: 'ok' }])
  })

  // The pre-existing behaviour this change must not lose: a gateway refusal is a failed step carrying
  // the refusal's own sentence, and the walk continues.
  it('still records a refused call as a failed step and keeps walking', async () => {
    const gateway: ToolGateway = {
      list: () => [def('gitlab.mr.read'), def('erpnext.thread.read')],
      invoke: (tool) =>
        tool === 'gitlab.mr.read'
          ? Promise.reject(new Error('gitlab.mr.read: "iid" is required'))
          : Promise.resolve({ tool, outcome: 'ok' as const, data: null }),
    }

    const steps = await walkToolset(gateway, { prompt: 'p', input: {} }, ctx)

    expect(steps).toEqual([
      { tool: 'gitlab.mr.read', outcome: 'error', reason: 'gitlab.mr.read: "iid" is required' },
      { tool: 'erpnext.thread.read', outcome: 'ok' },
    ])
  })
})

describe('filterGateway', () => {
  it('lists only the toolset and refuses to invoke anything outside it', async () => {
    const { gateway } = recordingGateway([def('kb.search'), def('gitlab.mr.read')])
    const filtered = filterGateway(gateway, ['kb.search'])

    expect(filtered.list().map((t) => t.name)).toEqual(['kb.search'])
    await expect(filtered.invoke('gitlab.mr.read', {}, ctx)).rejects.toThrow(/not in agent toolset/)
  })
})
