import { Global, Module, OnModuleInit } from '@nestjs/common'
import { AuditStore } from './audit/audit.store'
import { AuthAccountStore } from './governance/auth-account.store'
import { AuthService } from './governance/auth.service'
import { PgSessionStore, SESSION_STORE } from './governance/session.store'
import { GovernanceService } from './governance/governance.service'
import { mockExtensions } from './registry/mock-extensions'
import { RegistryService } from './registry/registry.service'
import { SecretStore } from './secrets/secret-store'

// The shared kernel (architecture §8 `core/*`): the governance envelope (authenticate → identity →
// scope → bounded-write → invoke → audit) plus its custodians — the inbound auth token store, the
// backend secret store, and the append-only audit log — that every feature module imports.
// `@Global` so features get them without re-importing CoreModule.
//
// `onModuleInit` seeds the mock|real seam: demo bearer tokens (→ principals), demo backend
// credentials (by authRef), and the demo extension descriptors (REQ-0020 registry). A real
// deployment swaps the AuthService/SecretStore implementations, loads manifests from disk, and drops
// this seeding; the rest of the platform is unchanged.
@Global()
@Module({
  providers: [
    AuditStore,
    GovernanceService,
    PgSessionStore,
    { provide: SESSION_STORE, useExisting: PgSessionStore },
    AuthService,
    AuthAccountStore,
    SecretStore,
    RegistryService,
  ],
  exports: [
    AuditStore,
    GovernanceService,
    AuthService,
    AuthAccountStore,
    SecretStore,
    RegistryService,
  ],
})
export class CoreModule implements OnModuleInit {
  constructor(
    private readonly secrets: SecretStore,
    private readonly registry: RegistryService,
  ) {}

  onModuleInit(): void {
    // No gateway bearer is seeded here or anywhere at boot: a bearer is a server-side session that
    // only a login opens (AuthService.issueSession, through AuthAccountStore.openSession).

    // Demo backend credentials, held by reference only — resolved server-side at invoke time and
    // never serialised toward a client (DESIGN-0014-A §credential custody).
    this.secrets.provide('atlassian-svc', { kind: 'basic', value: 'mock-atlassian-basic' })
    this.secrets.provide('confluence-svc', { kind: 'bearer', value: 'mock-confluence-token' })

    // The platform Anthropic key under the built-in provider's authRef. Provisioned only when present
    // in the environment; held by reference, never serialised toward a client. Kept in slice 1: the
    // env-routed sites (the eval judge's streamer in kb/answer/env-selection.ts, the outer panel's
    // anthropic family in harness/gate/panel/runner/anthropic.ts) still read this secret ref; the env
    // import seals the same key into the built-in provider's credential. In the model-upstream
    // ratchet's env baseline until slice 2 moves those sites.
    const anthropicKey = process.env.ANTHROPIC_API_KEY
    if (anthropicKey) {
      this.secrets.provide('anthropic.api-key', { kind: 'token', value: anthropicKey })
    }

    // Demo extension manifests (REQ-0020): each validated + version-gated as it loads. A real
    // deployment loads equivalent `*.manifest.(json|yaml)` files from config instead.
    this.registry.registerAll(mockExtensions())
  }
}
