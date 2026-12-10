import { Injectable } from '@nestjs/common'
import { isAgent } from '../core/registry/descriptor'
import type { AgentDescriptor } from '../core/registry/descriptor'
import { RegistryService } from '../core/registry/registry.service'

// The agent catalog surfaced to the binding UI (DESIGN-0015 §Agent registry). It is NOT a table — it
// is a read over the REQ-0020 registry of agent descriptors, projected to the cost/speed/strength
// tags the picker shows and filtered by the location rule: a **sensitive** or `localOnly` selection
// offers **local agents only** (cloud agents are hidden, never just disabled).

export interface AgentCatalogEntry {
  id: string
  displayName: string
  provider: string
  location: 'local' | 'cloud'
  localOnly: boolean
  capabilities: string[]
  tags: string[]
}

@Injectable()
export class AgentCatalog {
  constructor(private readonly registry: RegistryService) {}

  // List selectable agents. `localAgentsOnly` (the selection is for a sensitive/local-only task)
  // filters on the agent's `location`; it is not the agent's own `localOnly` flag on the entry.
  list(localAgentsOnly = false): AgentCatalogEntry[] {
    const agents = this.registry
      .list()
      .filter(isAgent)
      .filter((a) => (localAgentsOnly ? a.location === 'local' : true))
    return agents.map(toEntry)
  }

  // Resolve one agent by id even if it is `deprecated` (so an existing binding still surfaces its
  // agent), via the registry's resolve (which keeps deprecated reachable, hides disabled).
  resolve(id: string): AgentDescriptor | undefined {
    const d = this.registry.resolve(id)
    return d && isAgent(d) ? d : undefined
  }
}

function toEntry(a: AgentDescriptor): AgentCatalogEntry {
  return {
    id: a.id,
    displayName: a.displayName,
    provider: a.provider,
    location: a.location,
    localOnly: a.localOnly ?? false,
    // Copies, so a caller sorting or trimming an entry's arrays cannot reach the registry descriptor.
    capabilities: [...a.capabilities],
    tags: [...a.tags],
  }
}
