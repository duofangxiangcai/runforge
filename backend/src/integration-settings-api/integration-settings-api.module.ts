import { Module } from '@nestjs/common'
import { ConnectorCredentialsModule } from '../connector-credentials/connector-credentials.module'
import {
  oauthClient,
  oauthRedirectUri,
  probeOAuthClient,
} from '../connector-credentials/oauth/oauth-providers'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { OAUTH_CLIENT_PROBE, type OAuthClientProbe } from './connection-tester'
import { IntegrationSettingsController } from './integration-settings.controller'
import { IntegrationSettingsService } from './integration-settings.service'

// The Admin REST face over `core/settings`. IntegrationSettings, its store, AuthService and
// GovernanceService all come from global modules. ConnectorCredentialsModule supplies the OAuth
// side: Test connection probes each connector's OAuth client against the provider's token
// endpoint, and the page lists a client the provider rejected (ConnectorOAuthService).
@Module({
  imports: [ConnectorCredentialsModule],
  controllers: [IntegrationSettingsController],
  providers: [
    IntegrationSettingsService,
    {
      provide: OAUTH_CLIENT_PROBE,
      inject: [IntegrationSettings],
      useFactory:
        (settings: IntegrationSettings): OAuthClientProbe =>
        (c) =>
          probeOAuthClient(oauthClient(settings, c), c, oauthRedirectUri(process.env, c)),
    },
  ],
  exports: [IntegrationSettingsService],
})
export class IntegrationSettingsApiModule {}
