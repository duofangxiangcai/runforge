import { ERPNEXT_RELAY_DESCRIPTOR } from '../connectors/erpnext-relay-connector'
import type { Descriptor } from './descriptor'

// The demo's static extension manifests — the `mock|real` seam on the descriptor side (DESIGN-0014-D
// §Non-functional: "Demo uses static mock descriptors + mock providers, no network, no model call").
// A real deployment loads equivalents from `*.manifest.(json|yaml)` files; switching demo→real is a
// descriptor + provider selection, not a contract change. The set deliberately exercises every
// registry behaviour: a native connector, a federated connector, a mock agent, one `disabled`
// (hidden) and one `deprecated` (hidden from the curated list but still resolvable, with replacedBy).
export function mockExtensions(): Descriptor[] {
  return [
    ERPNEXT_RELAY_DESCRIPTOR,
    {
      id: 'gitlab',
      kind: 'connector',
      contractVersion: '1.1.0',
      displayName: 'GitLab merge requests (per-user)',
      location: 'local',
      status: 'enabled',
      capabilities: ['gitlab.mr.read', 'gitlab.mr.comment'],
      tags: ['gitlab', 'mr', 'native'],
      mode: 'native',
      impl: 'gitlabMrToolset',
      writeScope: { enabled: true, allow: ['mr.comment'] },
    },
    {
      id: 'confluence-kb',
      kind: 'connector',
      contractVersion: '1.0.0',
      displayName: 'Confluence knowledge base (federated)',
      location: 'cloud',
      status: 'disabled', // admin-disabled — valid + version-compatible, but hidden + unreachable

      authRef: 'confluence-svc',
      capabilities: ['confluence.page.read'],
      tags: ['confluence', 'kb', 'federated'],
      mode: 'federated',
      upstream: 'mock://confluence-mcp',
      namespace: 'confluence',
      whitelist: ['page.read'],
    },
    {
      id: 'diagram-agent',
      kind: 'agent',
      contractVersion: '1.0.0',
      displayName: 'Diagramming agent (mock)',
      location: 'cloud',
      status: 'enabled',
      capabilities: ['agent.run.diagram'],
      tags: ['agent', 'diagram'],
      provider: 'mock',
      executorProvider: 'mock',
      // `cloud`, and not `localOnly`: a `mock` agent has no model of its own, so
      // `AgentExecutorService.providerFor` runs it on the env/CLI text-gen seam (a cloud model)
      // whenever one is available, and AI diagrams are meant to come from that model (L-0123). A
      // `local` claim would let a sensitive request past the force-local gate into the cloud (L-0148).
      toolset: ['kb.search'],
    },
    {
      id: 'review-agent-v1',
      kind: 'agent',
      contractVersion: '1.0.0',
      displayName: 'MR review agent (v1, superseded)',
      location: 'cloud',
      status: 'deprecated',
      replacedBy: 'review-agent-v2',
      capabilities: ['agent.run.review'],
      tags: ['agent', 'review', 'legacy'],
      provider: 'openai-compatible',
      executorProvider: 'mock',
      toolset: ['gitlab.mr.read', 'gitlab.mr.comment'],
    },
  ]
}
