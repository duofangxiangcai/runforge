import { DOC_AGENT_ACTIONS } from '../core/docs/agent/doc-agent-actions'
import { DocAgentService } from '../core/docs/agent/doc-agent.service'
import { DocsService } from '../core/docs/docs.service'
import { KbReadService } from '../core/kb/kb-read.service'
import { KbSearchService } from '../core/kb/kb-search.service'
import { PromptService } from '../core/prompts/prompt.service'
import { MrBffModule } from '../mr-bff/mr-bff.module'
import { MrBffService } from '../mr-bff/mr-bff.service'
import { RelayModule } from '../relay/relay.module'
import { RelayService } from '../relay/relay.service'
import { IntentService } from '../session/intent.service'
import { SessionTelemetry } from '../session/session-telemetry'
import { Test } from '@nestjs/testing'
import { GatewayModule } from './gateway.module'
import { GATEWAY_TOOLSET } from './gateway.tokens'
import { MCP_EXPOSED_TOOLS } from './mcp/mcp-exposed-tools'
import { isExposedAxis } from './mcp/mcp-server.factory'
import { McpController } from './mcp/mcp.controller'
import { McpSessionRegistry } from './mcp/mcp-session.registry'
import { ToolGatewayService } from './tool-gateway.service'
import type { GatewayTool } from './tool'

// The `GATEWAY_TOOLSET` factory is the **production** wiring of every axis onto the one governed
// front door, and it had no coverage at all: deleting `...docsToolset(docs)` from it left the whole
// suite green and `tsc` at exit 0 (there is no `noUnusedLocals`, so the now-dangling import is not
// flagged either). One deleted line silently removes an entire axis from tools/list — exactly the
// dead-code shape this project already caught once — and the next task edits this same factory.
//
// Driven off the module's own @Module metadata rather than by booting the app, for the reason
// workflow.module.spec.ts states in its two "without a database" blocks: a boot test here would need
// CoreModule (AuthAccountStore connects to a real Postgres in onApplicationBootstrap) and KbModule,
// so on a machine without a database every assertion would early-return and the wiring would appear
// covered while nothing ran. This reads the real factory and calls it with stubs — no DI graph, no
// database, no network, and it fails the moment an axis stops being wired.
interface FactoryProvider {
  provide: unknown
  inject?: unknown[]
  useFactory?: (...args: never[]) => unknown
}

function toolsetProvider(): FactoryProvider {
  const providers = (Reflect.getMetadata('providers', GatewayModule) ?? []) as FactoryProvider[]
  const provider = providers.find((p) => p && p.provide === GATEWAY_TOOLSET)
  if (!provider?.useFactory) {
    throw new Error('GatewayModule declares no factory for GATEWAY_TOOLSET')
  }
  return provider
}

// Each toolset builder only closes over its service — none of them calls a method at build time —
// so a bare object per collaborator is enough to reach the assembled list.
function assembledTools(): GatewayTool[] {
  const provider = toolsetProvider()
  const args = (provider.inject ?? []).map(() => ({}))
  return provider.useFactory!(...(args as never[])) as GatewayTool[]
}

describe('GatewayModule wires every axis onto the one front door', () => {
  it('injects exactly the services the factory consumes, in order', () => {
    // A drifted `inject` array is the other way this factory breaks: the positional arguments would
    // silently shift and an axis would be built over the wrong service.
    expect(toolsetProvider().inject).toEqual([
      KbSearchService,
      KbReadService,
      PromptService,
      DocsService,
      DocAgentService,
      IntentService,
      SessionTelemetry,
      RelayService,
      MrBffService,
    ])
  })

  it('registers the three docs tools', () => {
    const names = assembledTools().map((t) => t.name)
    expect(names).toContain('docs.sources')
    expect(names).toContain('docs.route')
    expect(names).toContain('docs.read')
  })

  it('registers the kb and prompt axes alongside it', () => {
    const names = assembledTools().map((t) => t.name)
    expect(names).toContain('kb.search')
    expect(names).toContain('kb.read')
    expect(names).toContain('prompt.read')
  })

  it('serves the erpnext axis from the HD Ticket connector, not from the demo mocks', () => {
    const tools = assembledTools().filter((t) => t.axis === 'erpnext')
    expect(tools.map((t) => t.name).sort()).toEqual([
      'erpnext.relay.advance',
      'erpnext.relay.read',
      'erpnext.relay.search',
      'erpnext.relay.update',
      'erpnext.thread.post',
    ])
    expect(tools.find((t) => t.name === 'erpnext.relay.read')!.kind).toBe('read')
    for (const name of ['erpnext.relay.advance', 'erpnext.relay.update', 'erpnext.thread.post']) {
      expect(tools.find((t) => t.name === name)!.kind).toBe('write')
    }
    // Per-user credential: no shared backend credential reference on any of them.
    expect(tools.every((t) => t.authRef === undefined)).toBe(true)
  })

  it('keeps the kb tool single, and the erpnext and gitlab axes off MCP', () => {
    const names = assembledTools().map((t) => t.name)
    // Dropping the kb filter on the mocks would register two competing `kb.search` tools.
    expect(names.filter((n) => n === 'kb.search')).toHaveLength(1)
    expect(names.filter((n) => n === 'erpnext.relay.read')).toHaveLength(1)
    expect(MCP_EXPOSED_TOOLS.some((n) => n.startsWith('erpnext.') || n.startsWith('gitlab.'))).toBe(
      false,
    )
  })

  it('serves the gitlab axis from the per-user MR service, not from the demo mocks', () => {
    const tools = assembledTools().filter((t) => t.axis === 'gitlab')
    expect(tools.map((t) => t.name).sort()).toEqual(['gitlab.mr.comment', 'gitlab.mr.read'])
    expect(tools.every((t) => t.authRef === undefined)).toBe(true)
  })

  it('imports MrBffModule so MrBffService is resolvable at boot', () => {
    expect(Reflect.getMetadata('imports', GatewayModule)).toContain(MrBffModule)
  })

  it('imports RelayModule so RelayService is resolvable at boot', () => {
    expect(Reflect.getMetadata('imports', GatewayModule)).toContain(RelayModule)
  })

  it('declares the docs axis as reads with no backend credential', () => {
    for (const tool of assembledTools().filter((t) => t.axis === 'docs')) {
      expect(tool.kind).toBe('read')
      expect(tool.authRef).toBeUndefined()
    }
  })

  it('registers the documentation agent draft lane on the kb axis, under the one verb', () => {
    const tool = assembledTools().find((t) => t.name === 'kb.document')
    expect(tool).toBeDefined()
    expect(tool!.axis).toBe('kb')
    expect(tool!.kind).toBe('write')
    // Asserted, not registered here: `DocAgentApiModule` owns the `registerWrite` for all three verbs.
    expect(tool!.action).toBe(DOC_AGENT_ACTIONS.request)
  })

  it('imports DocAgentApiModule so DocAgentService is resolvable at boot', () => {
    const imports = (Reflect.getMetadata('imports', GatewayModule) ?? []) as unknown[]
    expect(imports.map((m) => (m as { name?: string }).name)).toContain('DocAgentApiModule')
  })

  it('imports DocsModule so DocsService is resolvable at boot', () => {
    // `inject: [DocsService]` without the import fails only at application boot, which nothing else
    // here exercises.
    const imports = (Reflect.getMetadata('imports', GatewayModule) ?? []) as unknown[]
    expect(imports.map((m) => (m as { name?: string }).name)).toContain('DocsModule')
  })
})

// Task 12. The endpoint is a controller plus a provider on this module and nothing else — and
// forgetting either is invisible everywhere else: `mcp.controller.spec.ts` builds its own testing
// module, so a `GatewayModule` that never registers the controller leaves that suite green while
// `/api/mcp` 404s in production. Same shape as `...docsToolset(docs)` above, which shipped
// uncovered.
describe('GatewayModule serves MCP over Streamable HTTP', () => {
  // **The alignment assertion for `MCP_EXPOSED_TOOLS`.** That list is a second statement of what
  // this factory plus the axis filter actually expose, and it exists because
  // `harness/cli/opencode-permission.ts` needs the answer where no DI container runs — it writes a
  // `deny` for every exposed tool a station did not declare, and a name missing from the list is a
  // permission entry nobody writes, which under opencode's `* -> allow` default is an open tool.
  //
  // Derived here from the REAL production factory rather than from the same constant, which is the
  // whole point: a test that looped over `MCP_EXPOSED_TOOLS` to check `MCP_EXPOSED_TOOLS` could not
  // see a name missing from it. This is how `docs.sources`, `kb.document` and `session.intent` were
  // missed — the deny set was derived from `KNOWLEDGE_MCP_TOOLS`, which answers "what can a station
  // declare" (context SOURCES) and not "what does the endpoint serve" (AXIS).
  it('exposes exactly the tools MCP_EXPOSED_TOOLS names, by axis', () => {
    const exposed = assembledTools()
      .filter((tool) => tool.enabled !== false)
      .filter((tool) => isExposedAxis(tool.axis))
      .map((tool) => tool.name)
    expect([...new Set(exposed)].sort()).toEqual([...MCP_EXPOSED_TOOLS].sort())
  })

  it('registers the MCP controller, so /api/mcp exists at all', () => {
    const controllers = (Reflect.getMetadata('controllers', GatewayModule) ?? []) as unknown[]
    expect(controllers).toContain(McpController)
  })

  it('provides the session registry the controller injects', () => {
    const providers = (Reflect.getMetadata('providers', GatewayModule) ?? []) as unknown[]
    expect(providers).toContain(McpSessionRegistry)
  })

  // The registry's second constructor argument is a plain object (the two session pool caps) with a
  // default. Nest reads `design:paramtypes` and would try to resolve `Object` as a token — so the
  // provider only works because that argument is marked optional, and nothing else in the suite would
  // notice it being dropped. Resolve it for real, with a stub gateway and no database.
  it('resolves through DI without the session ceiling being an injectable dependency', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        McpSessionRegistry,
        { provide: ToolGatewayService, useValue: { list: () => [] } },
      ],
    }).compile()
    expect(moduleRef.get(McpSessionRegistry)).toBeInstanceOf(McpSessionRegistry)
    await moduleRef.close()
  })
})
