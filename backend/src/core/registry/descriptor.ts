// The descriptor / manifest model (DESIGN-0014-D §Descriptor model; REQ-0020). One shared envelope
// over two opposite-facing axes — connector *providers* and agent *consumers* — distinguished by a
// `kind`-specific block. A descriptor is what a manifest deserialises into; it names credentials only
// by reference (`authRef`) and carries stable, namespaced capability ids that survive provider swaps.

export type DescriptorKind = 'connector' | 'agent'
export type Location = 'local' | 'cloud'

// enabled = listed + resolvable; disabled = hidden + unreachable; deprecated = hidden from the
// *curated* surface but still resolvable (so existing bindings survive) and carries `replacedBy`.
export type DescriptorStatus = 'enabled' | 'disabled' | 'deprecated'

// The shared envelope every manifest carries, whatever its axis.
export interface DescriptorBase {
  id: string // stable id, also the external naming prefix; unique within the registry
  kind: DescriptorKind
  contractVersion: string // semver, gated by the registry on its major
  displayName: string
  location: Location
  status: DescriptorStatus
  replacedBy?: string // required when status === 'deprecated'
  authRef?: string // backend credential by reference only — never the secret itself
  capabilities: string[] // stable namespaced ids: erpnext.ticket.read, gitlab.mr.comment, agent.run.diagram
  tags: string[]
}

// Connector axis (a provider of backend tools). `native` = a small in-process adapter (impl/restBase);
// `federated` = an upstream MCP server re-exposed under a `namespace`, filtered to a `whitelist`.
export interface ConnectorBlock {
  kind: 'connector'
  mode: 'native' | 'federated'
  upstream?: string // federated: the upstream MCP server
  whitelist?: string[] // federated: the only upstream tool names re-exposed (everything else unreachable)
  namespace?: string // federated: external ids are rewritten under this prefix (stability seam)
  impl?: string // native: the connector implementation id
  restBase?: string // native: a relay/REST base
  writeScope?: { enabled: boolean; allow: string[] } // bounded relay-writes this connector may perform
}

// Agent axis (a consumer that runs *through* the gateway). `executorProvider` is the `mock|real`
// seam; `toolset` is the slice of the curated surface this agent's `ToolGateway` is filtered to.
export interface AgentBlock {
  kind: 'agent'
  provider: 'claude' | 'openai' | 'openai-compatible' | 'local' | 'mock'
  model?: string
  endpoint?: string // non-secret base URL for an openai-compatible / local provider (REQ-0030)
  executorProvider: 'mock' | 'real'
  toolset: string[]
  localOnly?: boolean
}

export type ConnectorDescriptor = DescriptorBase & ConnectorBlock
export type AgentDescriptor = DescriptorBase & AgentBlock
export type Descriptor = ConnectorDescriptor | AgentDescriptor

export function isConnector(d: Descriptor): d is ConnectorDescriptor {
  return d.kind === 'connector'
}

export function isAgent(d: Descriptor): d is AgentDescriptor {
  return d.kind === 'agent'
}

// A capability id is a stable, namespaced, dot-separated id — `system.entity.verb` style — with at
// least two lowercase segments (e.g. `gitlab.mr.comment`). This is the external contract that must
// survive an upstream/provider swap, so its shape is validated, not free-form.
const CAPABILITY_ID = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/

export function isCapabilityId(value: string): boolean {
  return CAPABILITY_ID.test(value)
}
