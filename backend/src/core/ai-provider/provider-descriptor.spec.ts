import { validateDescriptor } from '../registry/descriptor.validation'
import { providerToDescriptors } from './provider-descriptor'
import type { AiProvider } from './ai-provider.types'

function sampleProvider(over: Partial<AiProvider> = {}): AiProvider {
  return {
    id: 'anthropic-prod',
    displayName: 'Anthropic',
    providerType: 'claude',
    location: 'cloud',
    status: 'enabled',
    builtin: false,
    authRef: 'aiprovider/anthropic-prod',
    authKind: 'bearer',
    defaultModelId: 'claude-opus-4-8',
    models: [{ modelId: 'claude-opus-4-8', displayName: 'Opus', enabled: true }],
    tags: [],
    updatedAt: '2026-06-10T00:00:00Z',
    updatedBy: 'admin',
    ...over,
  }
}

describe('providerToDescriptors', () => {
  it('maps each ENABLED model to a valid agent descriptor (id = <provider>:<model>)', () => {
    const descs = providerToDescriptors(
      sampleProvider({
        models: [
          { modelId: 'claude-opus-4-8', displayName: 'Opus', enabled: true },
          { modelId: 'old', displayName: 'Old', enabled: false },
        ],
      }),
    )
    expect(descs).toHaveLength(1) // the disabled model is skipped
    expect(descs[0]).toMatchObject({
      id: 'anthropic-prod:claude-opus-4-8',
      kind: 'agent',
      provider: 'claude',
      model: 'claude-opus-4-8',
      location: 'cloud',
      executorProvider: 'real',
      authRef: 'aiprovider/anthropic-prod',
      status: 'enabled',
    })
    // The derived descriptor must pass the registry's own schema gate.
    expect(validateDescriptor(descs[0]).ok).toBe(true)
  })

  it('marks a local provider localOnly so the force-local rule (REQ-0015) can offer it', () => {
    const [d] = providerToDescriptors(sampleProvider({ providerType: 'local', location: 'local' }))
    expect(d.localOnly).toBe(true)
  })

  it('produces no descriptors when no model is enabled', () => {
    const descs = providerToDescriptors(
      sampleProvider({ models: [{ modelId: 'm', displayName: 'M', enabled: false }] }),
    )
    expect(descs).toEqual([])
  })

  // A subscription-login CLI provider (`authMode: 'cli-login'`) is reached through the CLI, not as a
  // bindable HTTP agent, so the new build projects nothing for it. The previous build, which does
  // not read the column, projects it as an ordinary `claude` row (legacy-schema-compat.pg.spec.ts).
  it('projects nothing for a provider with an authMode', () => {
    expect(providerToDescriptors(sampleProvider({ authMode: 'cli-login' }))).toEqual([])
  })
})
