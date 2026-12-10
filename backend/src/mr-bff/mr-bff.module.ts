import { Module } from '@nestjs/common'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { ConnectorCredentialsModule } from '../connector-credentials/connector-credentials.module'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { GITLAB_BASE_URL, GitLabMrClientFactory } from './gitlab-mr-client'
import { MrController } from './mr-bff.controller'
import { MrBffService } from './mr-bff.service'

// The /api/mr BFF (user-facing GitLab reads + the one bounded `mr.comment`). Distinct from the
// background MR-review worker (apps/mr-review): this path runs as the *logged-in user's* token and never
// falls back to the shared GITLAB_TOKEN. `mr.comment` is already on the governance allow-list.
// Security-sensitive (per-user credential): never `ai-auto`.
@Module({
  imports: [ConnectorCredentialsModule],
  controllers: [MrController],
  providers: [
    MrBffService,
    {
      provide: GITLAB_BASE_URL,
      inject: [IntegrationSettings],
      useFactory: (settings: IntegrationSettings) => () => settings.get('GITLAB_BASE_URL') ?? '',
    },
    {
      provide: GitLabMrClientFactory,
      inject: [ConnectorAccess, GITLAB_BASE_URL],
      useFactory: (access: ConnectorAccess, baseUrl: () => string) =>
        new GitLabMrClientFactory(access, baseUrl),
    },
  ],
  // Exported for the gateway's gitlab axis (`gitlabMrToolset`): one per-user GitLab path, not two.
  exports: [MrBffService],
})
export class MrBffModule {}
