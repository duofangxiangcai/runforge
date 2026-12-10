import type { Attribution } from '../core/audit/audit.store'
import type { Identity } from '../core/governance/identity'

// The four federated/native systems, the two local knowledge axes, and the local prompt store — the
// gateway's curated axes (DESIGN-0014 §Connectors/§KB; DESIGN-0023 §Faces). Native = erpnext relay;
// the federated upstream MCP servers re-exposed behind the white-list; `kb`/`docs`/`prompt` are local
// resources (no backend credential on the tool — `docs` reaches its git remotes through DocsRepo,
// which holds its credential internally and never surfaces it as an authRef).
//
// `kb` and `docs` are the two **knowledge** axes and are deliberately separate (design §4.1 option A):
// RAG retrieval and index routing produce non-fusable rankings and have different degradation
// semantics. The axis is also load-bearing for governance — the MCP `tools/list` is axis-filtered to
// the knowledge axes (human ruling 2026-08-04), so a tool's axis decides whether it is reachable
// over that transport at all.
export type ToolAxis = 'erpnext' | 'gitlab' | 'atlassian' | 'kb' | 'docs' | 'prompt'

// read = context fetch; write = a bounded relay-write (create/update/comment/advance — never
// destructive). The governance envelope's bounded-write guard only applies to `write` tools.
export type ToolKind = 'read' | 'write'

// What a caller (agent or the Vue app) sends through the front door. Identity is supplied by the
// caller in the demo seam; the real gateway resolves it from the MCP/HTTP request (DESIGN-0014-A).
export interface CallContext {
  identity: Identity
  tool: string
  input?: Record<string, unknown>
  runId?: string // threads one trace across the calls of a single agent run (DESIGN-0021)
  attribution?: Attribution // stamped when an agent run drives this call (REQ-0015 §5 / REQ-0021)
  // Which of the gateway's front ends this call arrived on, as the TRANSPORT declared it.
  // `WP-40.5`'s documentation agent reads it to tell its two admitted callers apart
  // (`UC-DOCAG-1`), and `buildMcpServer` is the only producer: it sets it once per server from the
  // `McpServerOwner.kind` the session registry stored at `open()`, which is the same fact the
  // retrieval budget already branches on.
  //
  // OPTIONAL, and the absence is the point rather than an oversight: `POST /api/gateway/invoke`
  // builds a context by hand and has no front end to name, so a consumer that needs one has to fail
  // closed on the absent value. It is never read off a request body; see `gateway.controller.ts`,
  // which drops a client-supplied one exactly as it drops a client-supplied identity.
  callerKind?: 'editor' | 'agent'
}

// One entry of the curated tool surface. `action` is the governance verb the envelope audits and
// (for writes) checks against the bounded-write allow-list. `handler` is the `mock|real` seam:
// the mock returns canned local data; a real toolset swaps the handler for a connector call.
export interface GatewayTool {
  name: string // namespaced + curated, e.g. 'erpnext.relay.create'
  axis: ToolAxis
  kind: ToolKind
  action: string // governance action, e.g. 'relay.create'
  title: string
  enabled?: boolean // a disabled tool is unlisted and unreachable (defaults to enabled)
  // Reference to the backend credential this tool invokes under — resolved server-side from the
  // SecretStore at invoke time, never inlined or returned (DESIGN-0014-A; REQ-0020 authRef). A
  // native/local tool (e.g. KB) carries none.
  authRef?: string
  // May return a value or a Promise of one; the gateway awaits either. Typed `unknown` because a
  // union with `unknown` collapses to `unknown` anyway, so spelling out `| Promise<unknown>` only
  // looked like a distinction.
  handler: (ctx: CallContext) => unknown
}

// The white-list view a client sees — the contract, never the handler/enabled flag/credentials.
// An allow-list (`Pick`), not a deny-list: a field added to `GatewayTool` stays out of what a client
// sees until it is named here on purpose, the same subset `toDescriptor` builds.
export type ToolDescriptor = Pick<GatewayTool, 'name' | 'axis' | 'kind' | 'action' | 'title'>

// One definition, shared with the SPI that `agent/gateway-port.ts` serves (`core/registry/spi.ts`).
// `outcome` has no failure variant on purpose: a failed call THROWS (the governance envelope rejects,
// the MCP transport turns the throw into `isError`), so a returned result is always a success. The
// field is the success marker the SPI copies into its step records beside its own `skipped`/`error`.
export type { ToolResult } from '../core/registry/spi'

export function toDescriptor(tool: GatewayTool): ToolDescriptor {
  return {
    name: tool.name,
    axis: tool.axis,
    kind: tool.kind,
    action: tool.action,
    title: tool.title,
  }
}
