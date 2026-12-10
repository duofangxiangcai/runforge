import type { BackendConnector, CallContext as SpiCallContext } from '../registry/spi'
import type { CallContext as GatewayCallContext, GatewayTool, ToolAxis } from '../../gateway/tool'

// The bridge from the connector SPI to the gateway router (DESIGN-0014-B §Write path). A
// `BackendConnector` produces a curated `ToolDef[]` + an `invoke`; the gateway router consumes
// `GatewayTool[]` (with a handler + credential ref). This adapter wires one to the other so a
// connector's tools enter the **same** governed front door as every other tool — each write passes the
// bounded-write guard, every call is audited, and the connector's `authRef` is resolved server-side.
//
// The handler re-wraps the gateway's CallContext into the kernel-local SPI CallContext (threading
// identity / runId / attribution / fresh) and returns just the connector result's `data` — the gateway
// wraps it back into its own ToolResult. Result: a real, connector-backed toolset that is a drop-in
// for the demo `mockToolset()` behind the existing `GATEWAY_TOOLSET` seam.
export function connectorToolset(connector: BackendConnector, axis: ToolAxis): GatewayTool[] {
  const desc = connector.descriptor()
  return connector.tools().map((tool) => ({
    name: tool.name,
    axis,
    kind: tool.kind,
    action: tool.action,
    title: tool.title,
    authRef: desc.authRef,
    handler: async (ctx: GatewayCallContext) => {
      const spiCtx: SpiCallContext = {
        identity: ctx.identity,
        runId: ctx.runId,
        attribution: ctx.attribution,
        fresh: (ctx.input as { fresh?: boolean } | undefined)?.fresh === true,
      }
      const result = await connector.invoke(tool.name, ctx.input, spiCtx)
      return result.data
    },
  }))
}
