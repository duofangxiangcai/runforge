// Shared fixture for resolve.spec.ts and routes.spec.ts: four providers on four upstreams.
import type { AiProvider } from '../ai-provider.types'
import type { ResolveDeps } from '../resolve'

export function provider(id: string, over: Partial<AiProvider> = {}): AiProvider {
  return {
    id,
    displayName: id,
    providerType: 'openai-compatible',
    baseUrl: `https://${id}.example.test/v1`,
    location: 'cloud',
    status: 'enabled',
    builtin: false,
    authRef: `aiprovider/${id}`,
    authKind: 'bearer',
    defaultModelId: 'm1',
    models: [{ modelId: 'm1', displayName: 'M1', enabled: true }],
    tags: [],
    updatedAt: '2026-10-28T00:00:00Z',
    updatedBy: 'admin',
    ...over,
  }
}

export function fixtureDeps(
  providers: AiProvider[] = [
    provider('alpha'),
    provider('beta'),
    provider('bridge', { toolsSupported: false }),
    provider('claude1', { providerType: 'claude', baseUrl: undefined }),
    provider('ollama', {
      providerType: 'local',
      location: 'local',
      baseUrl: 'http://127.0.0.1:11434/v1',
    }),
  ],
  withoutCredential: string[] = [],
): Omit<ResolveDeps, 'routes'> & { list: AiProvider[] } {
  const byId = new Map(providers.map((p) => [p.id, p]))
  return {
    list: providers,
    providers: { get: (id) => byId.get(id) },
    hasCredential: (id) => !withoutCredential.includes(id),
  }
}
