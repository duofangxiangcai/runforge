import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  Optional,
} from '@nestjs/common'
import { sanitizeErrorDetail } from '../audit/audit-detail'
import { AuditStore } from '../audit/audit.store'
import { validateDescriptor } from '../registry/descriptor.validation'
import { isContractCompatible } from '../registry/version'
import { RegistryService } from '../registry/registry.service'
import { SecretStore } from '../secrets/secret-store'
import { AI_PROVIDER_KEY_VARIABLE, AiProviderCredentialStore } from './ai-provider-credential.store'
import { AI_PROVIDER_REPOSITORY } from './ai-provider.repository'
import type { AiProviderRepository } from './ai-provider.repository'
import { redactProxyUrl, validateProvider } from './ai-provider.validate'
import { BUILTIN_PROVIDER_ID, builtinProvider } from './builtin-provider'
import { descriptorIdFor, providerToDescriptors } from './provider-descriptor'
import type { AiProvider, AiProviderView, ProviderHealth } from './ai-provider.types'

// The gateway fields of a provider (`ai-provider.types.ts`). The page's save carries only the fields
// its request names, while the repository writes the whole row, so a field the save does not carry
// is taken from the stored provider rather than reset to its column default. A key the save does
// carry wins, `undefined` included, which is how a budget is cleared.
const GATEWAY_FIELDS = [
  'billing',
  'toolsSupported',
  'proxyUrl',
  'budgetUsd',
  'budgetTokens',
  'budgetSince',
  'dayBudgetUsd',
  'warnPct',
  'blockedReason',
  'blockedAt',
  'imported',
  'authMode',
] as const satisfies readonly (keyof AiProvider)[]

// The audit diff of a save (I-18): every gateway field whose value changed, before and after. The
// proxy URL is checked credential-free by `validateProvider`; it is redacted here all the same.
function gatewayDiff(
  before: AiProvider | undefined,
  after: AiProvider,
): Record<string, { before: unknown; after: unknown }> {
  const shown = (k: (typeof GATEWAY_FIELDS)[number], p: AiProvider | undefined) => {
    const v = p?.[k]
    return k === 'proxyUrl' && typeof v === 'string' ? redactProxyUrl(v) : (v ?? null)
  }
  return Object.fromEntries(
    GATEWAY_FIELDS.filter((k) => shown(k, before) !== shown(k, after)).map((k) => [
      k,
      { before: shown(k, before), after: shown(k, after) },
    ]),
  )
}

function storedGatewayFields(
  existing: AiProvider | undefined,
  input: AiProvider,
): Partial<AiProvider> {
  if (!existing) return {}
  return Object.fromEntries(
    GATEWAY_FIELDS.filter((k) => !(k in input)).map((k) => [k, existing[k]]),
  ) as Partial<AiProvider>
}

// The AI provider manager (REQ-0030 / DESIGN-0030). Persists provider connections, holds their tokens
// write-only by `authRef` in the SecretStore, and projects each enabled model into the agent registry
// (REQ-0020) so it is bindable in the existing catalog (REQ-0015). Every change is attributed
// (`updatedBy`) and audited (REQ-0021); provider/credential edits are security-sensitive → never
// `ai-auto`. The built-in Claude provider is seeded at bootstrap and protected from delete/disable.
@Injectable()
export class AiProviderService implements OnApplicationBootstrap {
  private readonly logger = new Logger(AiProviderService.name)

  constructor(
    @Inject(AI_PROVIDER_REPOSITORY) private readonly repo: AiProviderRepository,
    private readonly secrets: SecretStore,
    private readonly registry: RegistryService,
    private readonly audit: AuditStore,
    // Injectable clock for deterministic tests; defaults to wall-clock in production.
    @Optional() private readonly clock: () => string = () => new Date().toISOString(),
    // Encrypted persistence of the credentials; absent in unit tests that only exercise config.
    @Optional() private readonly credentials?: AiProviderCredentialStore,
  ) {}

  // Seed the protected built-in provider if absent, then rehydrate the registry from the store so a
  // restart re-registers every enabled model's descriptor (runs after DatabaseModule.onModuleInit).
  async onApplicationBootstrap(): Promise<void> {
    if (!(await this.repo.get(BUILTIN_PROVIDER_ID))) {
      await this.repo.upsert(builtinProvider(this.clock()))
    }
    for (const p of await this.repo.list()) {
      this.syncDescriptors(undefined, p)
    }
    await this.rehydrateCredentials()
  }

  // Put the persisted credentials back into the SecretStore. Boot never fails here: a row that
  // cannot be restored is logged by authRef (never the value) and its provider simply stays
  // credentialSet=false, so the resolver refuses its runs by name. One bad row does not affect others.
  private async rehydrateCredentials(): Promise<void> {
    if (!this.credentials) return
    try {
      const { restored, unrestored } = await this.credentials.loadAll()
      for (const r of restored) this.secrets.provide(r.authRef, r.secret)
      for (const u of unrestored) {
        this.logger.warn(
          u.reason === 'key-missing'
            ? `AI provider credential not restored for authRef ${u.authRef}: ${AI_PROVIDER_KEY_VARIABLE} is not set; runs on provider ${u.providerId} will fail`
            : `AI provider credential not restored for authRef ${u.authRef}: it cannot be decrypted with ${AI_PROVIDER_KEY_VARIABLE} (changed key or altered row); re-enter it. Runs on provider ${u.providerId} will fail`,
        )
      }
    } catch (err) {
      this.logger.warn(
        `AI provider credentials could not be loaded (${err instanceof Error ? err.message : 'unknown error'}); custom-provider runs will fail until they are re-entered`,
      )
    }
  }

  async list(): Promise<AiProviderView[]> {
    return (await this.repo.list()).map((p) => this.toView(p))
  }

  async get(id: string): Promise<AiProviderView | undefined> {
    const p = await this.repo.get(id)
    return p ? this.toView(p) : undefined
  }

  // Create or update a provider. The built-in stays enabled + builtin regardless of input (it can be
  // edited but never disabled here). An optional credential is stored write-only into the SecretStore.
  async save(
    input: AiProvider,
    opts: { credential?: string },
    by: string,
  ): Promise<AiProviderView> {
    const existing = await this.repo.get(input.id)
    const next: AiProvider = {
      ...input,
      ...storedGatewayFields(existing, input),
      // `builtin` is server-derived, like `authRef` below: `input` is the raw request body, and a
      // client-supplied `true` would mint a provider that `disable` and `delete` both refuse and
      // that the line below force-enables — permanently on and unremovable. The seeded built-in is
      // written by `builtinProvider()` through `repo.upsert` at bootstrap, never through `save`, so
      // the only source of a `true` here is an existing row.
      builtin: existing?.builtin ?? false,
      status: existing?.builtin ? 'enabled' : input.status,
      // authRef is server-derived (a client never chooses it): the built-in keeps its own
      // (`anthropic.api-key`); every other provider is `aiprovider/<id>`.
      authRef: existing?.builtin ? existing.authRef : `aiprovider/${input.id}`,
      updatedAt: this.clock(),
      updatedBy: by,
    }
    const errors = validateProvider(next)
    if (errors.length > 0) {
      throw new BadRequestException(errors.join('; '))
    }
    // Pre-flight, BEFORE anything is committed. `registry.upsert` (in `syncDescriptors`) re-validates
    // every descriptor and throws, and it used to run after the credential and the row were written:
    // a persisted provider with a stored credential, no registry entry, no audit row and a 500.
    // `validateProvider` cannot stand in for it: it checks the provider's own fields (the enums among
    // them), not the descriptors the registry builds from them.
    this.assertDescriptorsAcceptable(next)
    // Persist the credential first: with no key this throws 503 before any state changes.
    if (opts.credential) {
      await this.credentials?.save(next.id, next.authRef, {
        kind: next.authKind,
        value: opts.credential,
      })
    }
    await this.repo.upsert(next)
    if (opts.credential) {
      this.secrets.provide(next.authRef, { kind: next.authKind, value: opts.credential })
    }
    // The pre-flight mirrors the registry's gate rather than being it, so the two can drift. A
    // failure past the commit must still leave the audit row saying who made the change.
    try {
      this.syncDescriptors(existing, next)
    } catch (err) {
      this.audit.append({
        actor: by,
        action: 'ai-provider.save',
        target: next.id,
        outcome: 'error',
        axis: 'agent',
        detail: sanitizeErrorDetail(err),
      })
      throw err
    }
    this.audit.append({
      actor: by,
      action: 'ai-provider.save',
      target: next.id,
      outcome: 'ok',
      axis: 'agent',
      detail: { created: !existing, changed: gatewayDiff(existing, next) },
    })
    return this.toView(next)
  }

  // Replace a provider's credential write-only (the value never returns to a client).
  async setCredential(id: string, token: string, by: string): Promise<AiProviderView> {
    const p = await this.requireProvider(id)
    await this.credentials?.save(p.id, p.authRef, { kind: p.authKind, value: token })
    this.secrets.provide(p.authRef, { kind: p.authKind, value: token })
    const next: AiProvider = { ...p, updatedAt: this.clock(), updatedBy: by }
    await this.repo.upsert(next)
    this.audit.append({
      actor: by,
      action: 'ai-provider.credential',
      target: id,
      outcome: 'ok',
      axis: 'agent',
    })
    return this.toView(next)
  }

  async disable(id: string, by: string): Promise<AiProviderView> {
    const p = await this.requireProvider(id)
    if (p.builtin) {
      throw new ConflictException('the built-in provider cannot be disabled')
    }
    const next: AiProvider = { ...p, status: 'disabled', updatedAt: this.clock(), updatedBy: by }
    await this.repo.upsert(next)
    this.syncDescriptors(p, next)
    this.audit.append({
      actor: by,
      action: 'ai-provider.disable',
      target: id,
      outcome: 'ok',
      axis: 'agent',
    })
    return this.toView(next)
  }

  async delete(id: string, by: string): Promise<void> {
    const p = await this.requireProvider(id)
    if (p.builtin) {
      throw new ConflictException('the built-in provider cannot be deleted')
    }
    for (const m of p.models) {
      this.registry.remove(descriptorIdFor(id, m.modelId))
    }
    this.secrets.revoke(p.authRef)
    await this.credentials?.remove(id)
    await this.repo.delete(id)
    this.audit.append({
      actor: by,
      action: 'ai-provider.delete',
      target: id,
      outcome: 'ok',
      axis: 'agent',
    })
  }

  /**
   * Clears an upstream block (I-17): the "clear block" button, or a free probe that succeeded
   * (`via: 're-check'`, which writes nothing when there is no block). Audited with the block it
   * cleared (I-18). The caller reloads the gateway's provider copy.
   */
  async clearBlock(id: string, by: string, via?: 're-check'): Promise<void> {
    const p = await this.requireProvider(id)
    if (via && !p.blockedReason) return
    await this.repo.setBlocked(id, null)
    this.audit.append({
      actor: by,
      action: 'ai-provider.clear-block',
      target: id,
      outcome: 'ok',
      axis: 'agent',
      detail: {
        before: { reason: p.blockedReason ?? null, at: p.blockedAt ?? null },
        after: null,
        ...(via ? { via } : {}),
      },
    })
  }

  async recordHealth(id: string, health: ProviderHealth): Promise<void> {
    await this.repo.setHealth(id, health)
  }

  private async requireProvider(id: string): Promise<AiProvider> {
    const p = await this.repo.get(id)
    if (!p) {
      throw new BadRequestException(`Unknown AI provider: ${id}`)
    }
    return p
  }

  // The registry's own gate (`validateDescriptor`, then the contract-major check, as in
  // `RegistryService.upsert`) as a dry run, so a refusal costs nothing. `upsert` has no check-only
  // mode; reusing the same two functions keeps this mirror from going stale on a new rule.
  private assertDescriptorsAcceptable(p: AiProvider): void {
    if (p.status !== 'enabled') {
      return // nothing is registered for a disabled provider, so there is nothing to gate
    }
    for (const d of providerToDescriptors(p)) {
      const result = validateDescriptor(d)
      if (!result.ok) {
        throw new BadRequestException(`provider model ${d.id}: ${result.errors.join('; ')}`)
      }
      if (!isContractCompatible(result.descriptor.contractVersion)) {
        throw new BadRequestException(
          `provider model ${d.id}: incompatible contractVersion ` +
            `${result.descriptor.contractVersion} (unsupported major)`,
        )
      }
    }
  }

  // Register the descriptors a provider should expose now (one per enabled model when the provider is
  // enabled; none when disabled), and remove any it exposed before but shouldn't anymore.
  private syncDescriptors(prev: AiProvider | undefined, next: AiProvider): void {
    const desired = next.status === 'enabled' ? providerToDescriptors(next) : []
    const desiredIds = new Set(desired.map((d) => d.id))
    const touchedModelIds = new Set([...(prev?.models ?? []), ...next.models].map((m) => m.modelId))
    for (const modelId of touchedModelIds) {
      const id = descriptorIdFor(next.id, modelId)
      if (!desiredIds.has(id)) {
        this.registry.remove(id)
      }
    }
    for (const d of desired) {
      this.registry.upsert(d)
    }
  }

  private toView(p: AiProvider): AiProviderView {
    const view: AiProviderView = { ...p, credentialSet: this.secrets.has(p.authRef) }
    if (p.proxyUrl) view.proxyUrl = redactProxyUrl(p.proxyUrl)
    return view
  }
}
