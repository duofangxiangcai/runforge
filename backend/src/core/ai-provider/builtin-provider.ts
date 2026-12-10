import type { AiProvider } from './ai-provider.types'

// The protected built-in provider (REQ-0030): the platform's current Claude mode (CLI-first →
// Anthropic, REQ-0023). It is seeded at bootstrap, is `builtin: true`, and the service refuses to
// delete or disable it — so a usable default model always resolves and the text-generation fallback
// always has a target. Its credential reference is the existing `anthropic.api-key` authRef (provided
// from `ANTHROPIC_API_KEY` when present; absent → the CLI-first streamer still works with no key).
export const BUILTIN_PROVIDER_ID = 'builtin-claude'
export const BUILTIN_MODEL_ID = 'claude-opus-4-8'
export const BUILTIN_AUTH_REF = 'anthropic.api-key'

export function builtinProvider(now: string): AiProvider {
  return {
    id: BUILTIN_PROVIDER_ID,
    displayName: 'Claude (built-in)',
    providerType: 'claude',
    location: 'cloud',
    status: 'enabled',
    builtin: true,
    authRef: BUILTIN_AUTH_REF,
    authKind: 'token',
    defaultModelId: BUILTIN_MODEL_ID,
    models: [{ modelId: BUILTIN_MODEL_ID, displayName: 'Claude Opus 4.8', enabled: true }],
    tags: ['built-in'],
    updatedAt: now,
    updatedBy: 'system',
  }
}
