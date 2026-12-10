import { Module, OnApplicationBootstrap } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { parseOptionalMasterKey } from '../core/crypto/aes-gcm'
import { GovernanceService } from '../core/governance/governance.service'
import { IntegrationSettings } from '../core/settings/integration-settings'
import {
  CONNECTOR_CLIENT_CONFIGURED,
  CONNECTOR_ORIGIN,
  CONNECTOR_REFRESH,
  CONNECTOR_REVOKE,
  ConnectorAccess,
  type CredentialConnectorId,
} from './connector-access.service'
import { ConnectorCredentialStore } from './connector-credential'
import { ConnectorCredentialController } from './connector-credential.controller'
import { ConnectorCredentialService } from './connector-credential.service'
import {
  CONNECTOR_MASTER_KEY,
  EncryptedConnectorCredentialStore,
} from './encrypted-connector-credential-store'
import { ConnectorOAuthController } from './oauth/connector-oauth.controller'
import { ConnectorOAuthService } from './oauth/connector-oauth.service'
import { OAuthFlowStore } from './oauth/oauth-flow-store'
import { OAuthStateStore, PgOAuthStateStore } from './oauth/oauth-state.store'
import { connectorOrigin } from './oauth/oauth-providers'

// Per-user connector credential custody (ERPNext this batch). Credentials persist in Postgres
// (`connector_credential`; the connect chain's Disconnects and outcomes in `connector_oauth_state`),
// AES-256-GCM-encrypted under CONNECTOR_SECRET_KEY. The key is optional:
// unset switches custody off (the store answers 503 and stores nothing unencrypted), and only a key
// that is present but malformed fails startup. The bounded-write `connector.credential.store` is
// registered at bootstrap, as is `connector.oauth.connect` (storing a grant from the OAuth connect
// chain). ConnectorAccess reaches the OAuth service only through the CONNECTOR_REFRESH,
// CONNECTOR_REVOKE and CONNECTOR_CLIENT_CONFIGURED functions, so the two do not depend on each other.
// CONNECTOR_ORIGIN binds every credential to the host it was issued for. Security-sensitive (schema +
// credential): never `ai-auto`.
@Module({
  controllers: [ConnectorCredentialController, ConnectorOAuthController],
  providers: [
    ConnectorCredentialService,
    ConnectorAccess,
    ConnectorOAuthService,
    OAuthFlowStore,
    PgOAuthStateStore,
    { provide: OAuthStateStore, useExisting: PgOAuthStateStore },
    {
      provide: CONNECTOR_REFRESH,
      inject: [ConnectorOAuthService],
      useFactory: (o: ConnectorOAuthService) => o.refresh.bind(o),
    },
    {
      provide: CONNECTOR_REVOKE,
      inject: [ConnectorOAuthService],
      useFactory: (o: ConnectorOAuthService) => o.revokeGrant.bind(o),
    },
    {
      provide: CONNECTOR_CLIENT_CONFIGURED,
      inject: [ConnectorOAuthService],
      useFactory: (o: ConnectorOAuthService) => o.clientConfigured.bind(o),
    },
    {
      provide: CONNECTOR_ORIGIN,
      inject: [IntegrationSettings],
      useFactory: (settings: IntegrationSettings) => (c: CredentialConnectorId) =>
        connectorOrigin(settings, c),
    },
    EncryptedConnectorCredentialStore,
    { provide: ConnectorCredentialStore, useExisting: EncryptedConnectorCredentialStore },
    {
      provide: CONNECTOR_MASTER_KEY,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        // `.get`, not `.getOrThrow` — see terminal.module.ts. Unset switches connector credential
        // custody off; malformed still refuses to start.
        parseOptionalMasterKey(config.get<string>('CONNECTOR_SECRET_KEY'), 'CONNECTOR_SECRET_KEY'),
    },
  ],
  exports: [ConnectorCredentialStore, ConnectorAccess, ConnectorOAuthService],
})
export class ConnectorCredentialsModule implements OnApplicationBootstrap {
  constructor(private readonly gov: GovernanceService) {}

  async onApplicationBootstrap(): Promise<void> {
    this.gov.registerWrite('connector.credential.store', 'connector.oauth.connect')
  }
}
