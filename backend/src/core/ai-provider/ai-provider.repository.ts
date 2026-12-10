import type { AiProvider, ProviderHealth } from './ai-provider.types'

// The persistence seam for provider connections (REQ-0030 / DESIGN-0030 §Data model). The credential
// is NEVER a field here — only the provider's `authRef` is stored; the value lives in the SecretStore.
// `InMemoryAiProviderRepository` is the unit-test / offline stand-in; `PostgresAiProviderRepository`
// (real deployment) binds the same port to the `ai_provider` + `ai_provider_model` tables.
export interface AiProviderRepository {
  list(): Promise<AiProvider[]>
  get(id: string): Promise<AiProvider | undefined>
  upsert(provider: AiProvider): Promise<void>
  delete(id: string): Promise<void>
  setHealth(id: string, health: ProviderHealth): Promise<void>
  /** Sets or clears the upstream block (gateway I-17) without rewriting the provider row. */
  setBlocked(id: string, blocked: { reason: string; at: string } | null): Promise<void>
}

// Injection token for the seam (bound to the Postgres repo in the module; the in-memory one is the
// test/offline stand-in behind the same port).
export const AI_PROVIDER_REPOSITORY = Symbol('AI_PROVIDER_REPOSITORY')

/** @public test-support: imported by ai-provider.controller.spec.ts, ai-provider-credential.store.spec.ts and others */
export class InMemoryAiProviderRepository implements AiProviderRepository {
  private readonly byId = new Map<string, AiProvider>()

  async list(): Promise<AiProvider[]> {
    return [...this.byId.values()].map((p) => structuredClone(p))
  }

  async get(id: string): Promise<AiProvider | undefined> {
    const p = this.byId.get(id)
    return p ? structuredClone(p) : undefined
  }

  async upsert(provider: AiProvider): Promise<void> {
    this.byId.set(provider.id, structuredClone(provider))
  }

  async delete(id: string): Promise<void> {
    this.byId.delete(id)
  }

  async setHealth(id: string, health: ProviderHealth): Promise<void> {
    const p = this.byId.get(id)
    if (p) {
      Object.assign(p, health)
    }
  }

  async setBlocked(id: string, blocked: { reason: string; at: string } | null): Promise<void> {
    const p = this.byId.get(id)
    if (p) {
      p.blockedReason = blocked?.reason
      p.blockedAt = blocked?.at
    }
  }
}
