import { paramsFor } from '../gateway/mcp/mcp-tool-schemas'
import type { ToolGatewayService } from '../gateway/tool-gateway.service'
import type {
  CallContext as SpiContext,
  ToolDef,
  ToolGateway,
  ToolResult,
} from '../core/registry/spi'

// The adapter that lets an `AgentProvider` (REQ-0020 / `core/registry/spi`) reach the real governed
// `ToolGatewayService` (DESIGN-0014). The provider knows only the kernel-local SPI `ToolGateway`
// contract (no dependency on the gateway module); this maps that contract onto the Nest service so
// every tool the agent uses still passes the one governance envelope under the run's `correlationId`.
//
// A `CallContext`'s identity/runId/attribution are *fixed* per run here — the provider supplies only
// the tool name + input, exactly as the abstraction intends; it cannot widen its own authority. The
// provider's own `CallContext` is therefore ignored as a whole, `fresh` included: a provider that
// needs a cache-bypassing read has to say so in the tool input (`input.fresh`, which
// `core/connectors/connector-toolset.ts` reads), not in the context.
export function gatewayPort(
  svc: ToolGatewayService,
  bound: {
    identity: SpiContext['identity']
    runId?: string
    attribution?: NonNullable<SpiContext['attribution']>
  },
): ToolGateway {
  return {
    list(): ToolDef[] {
      // The curated descriptor carries `axis` too; the SPI `ToolDef` is the subset the agent needs —
      // plus the declared arguments, which is what lets `walkToolset` build each tool's input out of
      // the run instead of handing every tool the whole run (a run carries a ticket; kb.search wants
      // `q`). They come from the SAME table `tools/list` advertises and `validateToolInput` enforces,
      // so what the agent builds against and what the door refuses on cannot drift apart.
      // `paramsFor` answers `undefined` for a tool with no schema, and that absence is meaningful:
      // see `walkToolset`.
      return svc.list().map((t) => ({
        name: t.name,
        kind: t.kind,
        action: t.action,
        title: t.title,
        params: paramsFor(t.name),
      }))
    },
    async invoke(
      tool: string,
      input: Record<string, unknown> | undefined,
      _ctx: SpiContext,
    ): Promise<ToolResult> {
      const result = await svc.invoke({
        identity: bound.identity,
        tool,
        input,
        runId: bound.runId,
        attribution: bound.attribution,
      })
      return { tool: result.tool, outcome: result.outcome, data: result.data }
    },
  }
}
