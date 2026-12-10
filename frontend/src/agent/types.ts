// Frontend mirror of the DESIGN-0015 agent feature contracts (the backend `agent/` module). Kept as
// a thin local copy so views/stores are typed without importing across the FE/BE boundary.

export type Capability = 'diagram' | 'test-gen' | 'code-review' | 'commit' | 'ticket-create-assist'

export type RunStatus = 'queued' | 'running' | 'done' | 'error' | 'escalated'

export interface AgentCatalogEntry {
  id: string
  displayName: string
  provider: string
  location: 'local' | 'cloud'
  localOnly: boolean
  // The registry's namespaced capability ids (`agent.run.diagram`, `gitlab.mr.comment`), not the
  // task `Capability` union above.
  capabilities: string[]
  tags: string[]
}

export interface BindingDefault {
  capability: Capability
  agentId: string
  promptRef: string
  skills: string[]
  localOnly: boolean
  updatedAt: string
  updatedBy: string
}

export interface BindingOverride {
  agentId?: string
  promptRef?: string
  skills?: string[]
}

export interface Attribution {
  agent: string
  prompt: string
  skills: string[]
}

export interface RunRecord {
  id: string
  capability: Capability
  agentId: string
  attribution: Attribution
  status: RunStatus
  correlationId: string
  summaryStatus?: string
  resultRef?: Record<string, unknown>
  outcomeReason?: string
  startedAt: string
  finishedAt?: string
}

export interface StartRunBody {
  capability: Capability
  override?: BindingOverride
  input?: Record<string, unknown>
  sensitiveHint?: boolean
}
