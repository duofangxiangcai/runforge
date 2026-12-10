import { Module } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { PG_POOL } from '../db/database.module'
import { SecretStore } from '../secrets/secret-store'
import { parseOptionalMasterKey } from '../crypto/aes-gcm'
import { AI_PROVIDER_MASTER_KEY, AiProviderCredentialStore } from './ai-provider-credential.store'
import { AI_PROVIDER_REPOSITORY } from './ai-provider.repository'
import { PostgresAiProviderRepository } from './postgres-ai-provider.repository'
import { AiProviderService } from './ai-provider.service'
import { AiProviderTester } from './ai-provider.tester'
import { GatewayService, MODEL_GATEWAY, MODEL_GATEWAY_ADMIN } from './gateway.service'

// `core/ai-provider` (REQ-0030 / DESIGN-0030): the AI provider manager as a library — the store, the
// CRUD/wiring service, the gateway, and the connection tester. Exported so
// the REST face (`api/`) and the agent executor (which injects `MODEL_GATEWAY`) share one
// instance. SecretStore / RegistryService / AuditStore come from the global CoreModule; the Postgres
// pool from the global DatabaseModule. `PostgresAiProviderRepository` is the real binding of the
// `AI_PROVIDER_REPOSITORY` port (the in-memory one is the unit-test stand-in).
@Module({
  providers: [
    PostgresAiProviderRepository,
    { provide: AI_PROVIDER_REPOSITORY, useExisting: PostgresAiProviderRepository },
    AiProviderCredentialStore,
    {
      provide: AI_PROVIDER_MASTER_KEY,
      inject: [ConfigService],
      // Shares CONNECTOR_SECRET_KEY (the AAD scope keeps the tables apart). Unset switches credential
      // persistence off; malformed still refuses to start. Splitting the key later invalidates every
      // stored provider credential: there is no key id (REQ-0030 lists rotation as out of scope).
      useFactory: (config: ConfigService) =>
        parseOptionalMasterKey(config.get<string>('CONNECTOR_SECRET_KEY'), 'CONNECTOR_SECRET_KEY'),
    },
    AiProviderService,
    AiProviderTester,
    // The gateway (design P§3.1): one instance behind both tokens. Nest runs this module's
    // onModuleInit hooks concurrently, so on a fresh schema the gateway's first reads can precede
    // the repository's DDL: they fail closed (verification on, no holder) and the 5 s lock retry
    // and tick pick the tables up.
    {
      provide: GatewayService,
      inject: [
        PG_POOL,
        AI_PROVIDER_REPOSITORY,
        SecretStore,
        ConfigService,
        AiProviderCredentialStore,
      ],
      useFactory: GatewayService.create,
    },
    { provide: MODEL_GATEWAY, useExisting: GatewayService },
    { provide: MODEL_GATEWAY_ADMIN, useExisting: GatewayService },
  ],
  exports: [AiProviderService, AiProviderTester, MODEL_GATEWAY, MODEL_GATEWAY_ADMIN],
})
export class AiProviderModule {}
