import type { ConnectorDescriptor } from '../registry/descriptor'
import type { BackendConnector, CallContext, ToolDef, ToolResult } from '../registry/spi'

// The native connector base (DESIGN-0014-B §Technology — `core/connectors`). A small in-process
// adapter that talks directly to one backend's own API (vs `FederatedConnector`, which re-exposes an
// upstream MCP server). It is implemented natively only for the part no mature server covers — the
// ERPNext Helpdesk relay. Holds the `native` descriptor; subclasses supply the relay-aware tool surface
// and the invoke dispatch. Like every connector it is a replaceable module behind the `BackendConnector`
// SPI, and its external tool ids are stable (they equal the descriptor capabilities), so a native↔
// federated swap leaves the curated surface unchanged.
export abstract class NativeConnector implements BackendConnector {
  protected constructor(protected readonly desc: ConnectorDescriptor) {
    if (desc.mode !== 'native') {
      throw new Error(`NativeConnector requires a native descriptor: ${desc.id}`)
    }
  }

  descriptor(): ConnectorDescriptor {
    return this.desc
  }

  abstract tools(): ToolDef[]
  abstract invoke(
    tool: string,
    input: Record<string, unknown> | undefined,
    ctx: CallContext,
  ): Promise<ToolResult>
}
