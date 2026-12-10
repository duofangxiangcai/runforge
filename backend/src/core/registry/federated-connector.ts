import type { ConnectorDescriptor } from './descriptor'
import type { BackendConnector, CallContext, ToolDef, ToolResult } from './spi'

// A raw tool as an upstream MCP server presents it. Its `name` is the *upstream's* naming — internal,
// and free to change when the upstream is swapped (self-hosted ↔ cloud, version bump, vendor change).
export interface UpstreamTool {
  name: string
  kind: 'read' | 'write'
  title: string
}

// The minimal upstream MCP client a FederatedConnector talks to. The demo binds a recorded/stub
// upstream (no network); a real deployment binds an MCP Streamable-HTTP client behind the same port.
export interface UpstreamMcpClient {
  listTools(): UpstreamTool[]
  callTool(name: string, input: Record<string, unknown> | undefined): Promise<unknown>
}

// `FederatedConnector` (DESIGN-0014-D §The two SPIs) — re-exposes an upstream MCP server through the
// gateway: it filters the upstream to the descriptor's `whitelist` and rewrites every surviving tool
// id under the descriptor's `namespace`. That namespace rewrite is the **replaceability seam**: the
// external id is `<namespace>.<tool>`, decoupled from the upstream's internal naming — so swapping the
// upstream client (different impl, restBase, even differently-named raw tools) leaves the external
// surface and the descriptor's stable capability ids unchanged. Adding such a backend is zero-code:
// a federated manifest plus a bound client.
//
// No upstream MCP client is bound in production: GitLab is read over the per-user REST client of
// `mr-bff` (WP-41.24, served on the gateway by `gitlabMrToolset`). This class stays as the documented,
// unwired seam for DESIGN-0014-B.
export class FederatedConnector implements BackendConnector {
  private readonly namespace: string
  private readonly whitelist: Set<string>

  constructor(
    private readonly desc: ConnectorDescriptor,
    private readonly upstream: UpstreamMcpClient,
  ) {
    if (desc.mode !== 'federated') {
      throw new Error(`FederatedConnector requires a federated descriptor: ${desc.id}`)
    }
    this.namespace = desc.namespace ?? desc.id
    this.whitelist = new Set(desc.whitelist ?? [])
  }

  descriptor(): ConnectorDescriptor {
    return this.desc
  }

  // The curated external surface: only white-listed upstream tools, each rewritten under the
  // namespace. Anything the upstream offers that is not white-listed is simply unreachable.
  tools(): ToolDef[] {
    return this.upstream
      .listTools()
      .filter((t) => this.whitelist.has(t.name))
      .map((t) => ({
        name: this.external(t.name),
        kind: t.kind,
        action: `${this.namespace}.${t.name}`,
        title: t.title,
      }))
  }

  // Invoke by *external* id. We map back to the upstream name, re-checking the whitelist so a tool
  // outside the curated surface can never be reached even if its external id is guessed.
  async invoke(
    tool: string,
    input: Record<string, unknown> | undefined,
    _ctx: CallContext,
  ): Promise<ToolResult> {
    const upstreamName = this.internal(tool)
    if (upstreamName === null || !this.whitelist.has(upstreamName)) {
      throw new Error(`Tool not exposed by connector ${this.desc.id}: ${tool}`)
    }
    const data = await this.upstream.callTool(upstreamName, input)
    return { tool, outcome: 'ok', data }
  }

  private external(upstreamName: string): string {
    return `${this.namespace}.${upstreamName}`
  }

  private internal(externalName: string): string | null {
    const prefix = `${this.namespace}.`
    return externalName.startsWith(prefix) ? externalName.slice(prefix.length) : null
  }
}
