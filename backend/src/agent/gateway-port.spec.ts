import { AuditStore } from '../core/audit/audit.store'
import { GovernanceService } from '../core/governance/governance.service'
import { SecretStore } from '../core/secrets/secret-store'
import { mockToolset } from '../gateway/mock-toolset'
import { ToolGatewayService } from '../gateway/tool-gateway.service'
import { MockAgentProvider } from '../core/registry/mock-agent-provider'
import { gatewayPort } from './gateway-port'
import type { CallContext } from '../core/registry/spi'

const identity = { username: 'wang', role: 'dev' } as CallContext['identity']

function fakeService(
  tools: Array<{ name: string; kind: 'read' | 'write'; action: string; title: string }>,
  invoked: unknown[] = [],
): ToolGatewayService {
  return {
    list: () => tools.map((t) => ({ ...t, axis: 'connector' })),
    invoke: async (ctx: unknown) => {
      invoked.push(ctx)
      return { tool: (ctx as { tool: string }).tool, outcome: 'ok', data: { ok: true } }
    },
  } as unknown as ToolGatewayService
}

describe('gatewayPort', () => {
  // The SPI's ToolDef used to be name/kind/action/title only, so an agent had nothing to build
  // arguments from and both providers forwarded the whole run input to every bound tool. The contract
  // comes from the same table `tools/list` advertises and `validateToolInput` enforces — one source,
  // so what the agent builds against and what the front door refuses on cannot disagree.
  it('carries each tool declared arguments through to the SPI', () => {
    const port = gatewayPort(
      fakeService([{ name: 'kb.search', kind: 'read', action: 'kb.search', title: 'Search' }]),
      { identity },
    )

    expect(port.list()[0].params).toEqual([
      { name: 'q', required: true, type: 'string', fromRunText: true },
      { name: 'limit', required: false, type: 'integer' },
    ])
  })

  // …and leaves them ABSENT for a tool with no declared schema, which is what tells `walkToolset` to
  // keep forwarding the run input to the mock relays (their handlers read it directly).
  it('leaves params absent for a tool that declares no schema', () => {
    const port = gatewayPort(
      fakeService([
        { name: 'erpnext.relay.create', kind: 'write', action: 'erpnext.write', title: 'Create' },
      ]),
      { identity },
    )

    expect(port.list()[0].params).toBeUndefined()
  })

  it('binds identity, runId and attribution per run rather than taking them from the provider', async () => {
    const invoked: unknown[] = []
    const port = gatewayPort(
      fakeService([{ name: 'kb.search', kind: 'read', action: 'kb.search', title: 'S' }], invoked),
      { identity, runId: 'run-7', attribution: { agent: 'a-1', prompt: 'p', skills: [] } },
    )

    await port.invoke('kb.search', { q: 'x' }, {} as CallContext)

    expect(invoked[0]).toEqual({
      identity,
      tool: 'kb.search',
      input: { q: 'x' },
      runId: 'run-7',
      attribution: { agent: 'a-1', prompt: 'p', skills: [] },
    })
  })
})

// The CALL SITE, through the real gateway — this branch's most repeated defect family is "the
// behaviour has a test, the call site does not". Everything above proves the pieces; this proves the
// shipped chain: catalogue toolset -> gatewayPort -> paramsFor -> walkToolset's projection ->
// ToolGatewayService.invoke -> validateToolInput -> the tool's own handler.
describe('an agent bound to kb.search, end to end through the real gateway', () => {
  const wang = { username: 'wang', role: 'CN Developer', side: 'CN' } as CallContext['identity']

  const realGateway = (): ToolGatewayService => {
    const audit = new AuditStore()
    const secrets = new SecretStore()
    secrets.provide('erpnext-svc', { kind: 'token', value: 'mock-erpnext' })
    secrets.provide('gitlab-svc', { kind: 'bearer', value: 'mock-gitlab' })
    const svc = new ToolGatewayService(new GovernanceService(audit), audit, secrets, mockToolset())
    svc.onModuleInit()
    return svc
  }

  const agent = { id: 'a-1', provider: 'mock', executorProvider: 'mock', toolset: ['kb.search'] }

  // BEFORE this change the run's whole input went to kb.search, so a run that carries a ticket and no
  // `q` was refused at the door (`kb.search: "q" is required`) and recorded as a failed step — on
  // EVERY run of the two shipped agents that bind kb.search. Now the contract says `q` may be filled
  // from the run's text, and the search actually happens.
  it('really searches, with the run text as the query, instead of being refused at the door', async () => {
    const provider = new MockAgentProvider(agent as never)
    const port = gatewayPort(realGateway(), { identity: wang, runId: 'run-9' })

    const result = await provider.run(
      { prompt: 'answer the customer', input: { text: 'sepa mandate export', ticket: 'REL-1001' } },
      port,
      {} as CallContext,
    )

    expect(result.steps).toEqual([{ tool: 'kb.search', outcome: 'ok' }])
  })

  // …and the ticket did NOT travel with it: a tool receives what its contract declares and nothing
  // else, which is the other half of "build the arguments" and the half a step outcome cannot show.
  it('hands the tool only its declared arguments', async () => {
    const svc = realGateway()
    const seen: Array<Record<string, unknown> | undefined> = []
    const spy = jest.spyOn(svc, 'invoke')
    spy.mockImplementation(async (ctx) => {
      seen.push(ctx.input)
      return { tool: ctx.tool, outcome: 'ok', data: null }
    })
    const port = gatewayPort(svc, { identity: wang })

    await new MockAgentProvider(agent as never).run(
      { prompt: 'p', input: { text: 'sepa mandate export', ticket: 'REL-1001', limit: 2 } },
      port,
      {} as CallContext,
    )

    expect(seen).toEqual([{ q: 'sepa mandate export', limit: 2 }])
  })
})
