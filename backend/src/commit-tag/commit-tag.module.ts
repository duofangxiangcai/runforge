import { Module } from '@nestjs/common'
import { ConnectorCredentialsModule } from '../connector-credentials/connector-credentials.module'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { CoreModule } from '../core/core.module'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { CommitTagController } from './commit-tag.controller'
import { CommitTagService, COMMIT_TAG_CONFIG, type CommitTagConfig } from './commit-tag.service'
import { stripTrailingSlashes } from '../core/util/trailing-slash'

// "Commits with mandatory tag" (KPI #2) — a live, identity-aware data path served alongside the AI-Ops
// dashboard. Auth/governance/audit come from the global CoreModule; the acting developer's GitLab
// token is resolved via ConnectorCredentialsModule's ConnectorAccess, while the Admin/org read uses
// the shared `.env` token. The read is live (no snapshot store), short-cached in the service.
// Sensitive (PII + role gate): never `ai-auto`.
@Module({
  imports: [CoreModule, ConnectorCredentialsModule],
  controllers: [CommitTagController],
  providers: [
    {
      provide: COMMIT_TAG_CONFIG,
      inject: [IntegrationSettings],
      // Getters over the integration settings, read at call time (no restart after a page save).
      useFactory: (settings: IntegrationSettings): CommitTagConfig => ({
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
      }),
    },
    {
      provide: CommitTagService,
      inject: [ConnectorAccess, COMMIT_TAG_CONFIG],
      useFactory: (connectors: ConnectorAccess, config: CommitTagConfig) =>
        new CommitTagService(connectors, config),
    },
  ],
  exports: [CommitTagService],
})
export class CommitTagModule {}
