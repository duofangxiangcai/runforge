import { Module } from '@nestjs/common'
import { AuthModule } from '../auth/auth.module'
import { ConnectorCredentialsModule } from '../connector-credentials/connector-credentials.module'
import { AiProviderModule } from '../core/ai-provider'
import { KbModule } from '../core/kb/kb.module'
import { IntegrationSettingsApiModule } from '../integration-settings-api/integration-settings-api.module'
import { RelayModule } from '../relay/relay.module'
import { AccessCheckService } from './access-check.service'
import { DiagnosticsController } from './diagnostics.controller'
import { DiagnosticsService } from './diagnostics.service'

// AuthModule (GroupRoleStore) and RelayModule (FrappeClientFactory) are imported for their exports.
// ConnectorAccess comes from ConnectorCredentialsModule (no imports of its own, so no cycle).
// IntegrationSettingsApiModule, AiProviderModule and KbModule are imported for their exports; none
// of them imports DiagnosticsModule, so no cycle. AuthService + GovernanceService come from the
// global CoreModule, IntegrationSettings from the global settings module and PG_POOL from the
// global DatabaseModule.
@Module({
  imports: [
    ConnectorCredentialsModule,
    IntegrationSettingsApiModule,
    AiProviderModule,
    KbModule,
    AuthModule,
    RelayModule,
  ],
  controllers: [DiagnosticsController],
  providers: [DiagnosticsService, AccessCheckService],
  exports: [DiagnosticsService, AccessCheckService],
})
export class DiagnosticsModule {}
