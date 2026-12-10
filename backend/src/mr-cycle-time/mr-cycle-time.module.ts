import { Module } from '@nestjs/common'
import { ConnectorCredentialsModule } from '../connector-credentials/connector-credentials.module'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { CoreModule } from '../core/core.module'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { MrCycleTimeController } from './mr-cycle-time.controller'
import {
  MrCycleTimeService,
  MR_CYCLE_TIME_CONFIG,
  type MrCycleTimeConfig,
} from './mr-cycle-time.service'
import { LeadTimeService } from './lead-time.service'
import { stripTrailingSlashes } from '../core/util/trailing-slash'

// "MR cycle-time DE↔CN" (KPI #8) — a live, identity-aware average merge-time served alongside the
// AI-Ops dashboard. Auth/governance/audit come from CoreModule; the acting developer's GitLab token
// is resolved via ConnectorCredentialsModule's ConnectorAccess, while the Admin/whole-group read uses
// the shared `.env` token. The read is live (no snapshot store), short-cached in the service.
// Sensitive (PII + role gate).
// Fields are getters over the integration settings, read at call time, so a value saved on the
// settings page applies without a restart. Same parse and default as before for the numbers.
export function mrCycleTimeConfig(settings: IntegrationSettings): MrCycleTimeConfig {
  return {
    get gitlabBaseUrl() {
      return stripTrailingSlashes(settings.get('GITLAB_BASE_URL') ?? '')
    },
    get group() {
      return settings.get('GITLAB_GROUP') ?? ''
    },
    get adminToken() {
      return settings.get('GITLAB_TOKEN') ?? ''
    },
    get sinceDays() {
      return Number(settings.get('GITLAB_KPI_SINCE_DAYS') ?? '90') || 90
    },
    get kw() {
      return Number(settings.get('GITLAB_KPI_KW') ?? '4') || 4
    },
  }
}

@Module({
  imports: [CoreModule, ConnectorCredentialsModule],
  controllers: [MrCycleTimeController],
  providers: [
    {
      provide: MR_CYCLE_TIME_CONFIG,
      inject: [IntegrationSettings],
      useFactory: mrCycleTimeConfig,
    },
    {
      provide: MrCycleTimeService,
      inject: [ConnectorAccess, MR_CYCLE_TIME_CONFIG],
      useFactory: (connectors: ConnectorAccess, config: MrCycleTimeConfig) =>
        new MrCycleTimeService(connectors, config),
    },
    {
      // KPI #11 (time-to-commit) org source — same GitLab config, no per-user identity.
      provide: LeadTimeService,
      inject: [MR_CYCLE_TIME_CONFIG],
      useFactory: (config: MrCycleTimeConfig) => new LeadTimeService(config),
    },
  ],
  exports: [MrCycleTimeService, LeadTimeService],
})
export class MrCycleTimeModule {}
