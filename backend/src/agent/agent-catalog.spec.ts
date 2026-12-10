import { mockExtensions } from '../core/registry/mock-extensions'
import { RegistryService } from '../core/registry/registry.service'
import { AgentCatalog } from './agent-catalog'

function catalog(): AgentCatalog {
  const registry = new RegistryService()
  registry.registerAll(mockExtensions())
  // The mock set has no local agent since the diagram agent is declared cloud (L-0148).
  registry.upsert({
    id: 'local:llama',
    kind: 'agent',
    contractVersion: '1.0.0',
    displayName: 'Local · Llama',
    location: 'local',
    status: 'enabled',
    capabilities: ['agent.run.generate'],
    tags: [],
    provider: 'openai-compatible',
    model: 'llama3.1',
    endpoint: 'http://localhost:11434/v1',
    executorProvider: 'real',
    toolset: ['kb.search'],
  })
  return new AgentCatalog(registry)
}

describe('AgentCatalog (registry projection + location rule)', () => {
  it('lists only agent descriptors, projected to picker fields', () => {
    const all = catalog().list()
    expect(all.length).toBeGreaterThan(0)
    expect(all.every((a) => 'provider' in a && 'location' in a)).toBe(true)
    // The deprecated review-agent-v1 is out of the curated list (hidden), like every deprecated entry.
    expect(all.some((a) => a.id === 'review-agent-v1')).toBe(false)
  })

  it('offers local agents only for a sensitive / local-only selection', () => {
    const local = catalog().list(true)
    expect(local.length).toBeGreaterThan(0)
    expect(local.every((a) => a.location === 'local')).toBe(true)
    expect(local.some((a) => a.id === 'diagram-agent')).toBe(false)
  })

  it('resolves a deprecated agent by id so an existing binding still surfaces it', () => {
    expect(catalog().resolve('review-agent-v1')?.id).toBe('review-agent-v1')
  })

  it('does not resolve a non-agent (connector) id', () => {
    expect(catalog().resolve('erpnext-relay')).toBeUndefined()
  })
})

describe('AgentCatalog — entries do not alias the registry', () => {
  it('returns copies of capabilities and tags', () => {
    const c = catalog()
    const first = c.list()[0]
    first.capabilities.push('injected')
    first.tags.push('injected')
    const again = c.list()[0]
    expect(again.capabilities).not.toContain('injected')
    expect(again.tags).not.toContain('injected')
  })
})
