import type { AgentDescriptor } from '../registry/descriptor'
import type { AiProvider } from './ai-provider.types'

// Project a provider connection onto the agent axis (REQ-0030 §wiring): ONE agent descriptor per
// ENABLED model, so every enabled model becomes a bindable agent in the existing catalog (REQ-0015)
// and a capability can bind a non-default model. The descriptor id is `<providerId>:<modelId>` —
// unique and stable across a provider edit. `executorProvider: real` because these run a real model
// (run through the gateway, pinned to `<providerId>:<modelId>`). A local provider is `localOnly` so the force-local
// rule (REQ-0015) offers it to sensitive tasks. Pure — no I/O.
export function descriptorIdFor(providerId: string, modelId: string): string {
  return `${providerId}:${modelId}`
}

// A provider with an `authMode` (a subscription-login CLI, `'cli-login'`) projects nothing: it is
// reached through its CLI, never as an HTTP agent. The previous build, which does not read the
// column, projects such a row as an ordinary `claude` provider without a credential (I-26).
export function providerToDescriptors(p: AiProvider): AgentDescriptor[] {
  if (p.authMode) return []
  return p.models
    .filter((m) => m.enabled)
    .map((m) => ({
      id: descriptorIdFor(p.id, m.modelId),
      kind: 'agent',
      contractVersion: '1.0.0',
      displayName: `${p.displayName} · ${m.displayName}`,
      location: p.location,
      status: p.status,
      authRef: p.authRef,
      capabilities: ['agent.run.generate'],
      tags: ['ai-provider', p.providerType, ...p.tags],
      provider: p.providerType,
      model: m.modelId,
      endpoint: p.baseUrl,
      executorProvider: 'real',
      toolset: ['kb.search'],
      localOnly: p.location === 'local',
    }))
}
