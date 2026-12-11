import { Inject, Module, OnApplicationBootstrap } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../../../core/db/database.module'
import { NotificationModule } from '../../../notification/notification.module'
import { NOTIFICATION_PORT, type NotificationPort } from '../../../notification/notification.port'
import { RelayModule } from '../../../relay/relay.module'
import { RelayService } from '../../../relay/relay.service'
import { CLUSTER_PORT, K8sClusterPort, readClusterConfig } from './cluster/cluster.port'
import {
  ArgoCdDeployObservation,
  DEPLOY_OBSERVATION_PORT,
  readArgoCdConfig,
} from './deploy/deploy-observation.port'
import { GIT_HOST_PORT } from './gitlab/git-host.port'
import { GitLabGitHost, readGitLabBotConfig } from './gitlab/gitlab-git-host'
import { InboxNotifyAdapter, NOTIFY_PORT } from './notify/notify.port'
import { OutboundWrapperService } from './outbound-wrapper'
import { RelayTicketPort } from './ticket/relay-ticket-port'
import { TICKET_PORT } from './ticket/ticket.port'
import { HltService } from '../../hlt/hlt.service'
import { OUTBOUND_WRAPPER, type ExtHealthSink } from './types'
import { GitLabWikiPort, WIKI_PORT, readWikiConfig } from './wiki/wiki.port'
import { CI_CAUSE_SOURCE, DbCiCauseSource } from './ci-cause/ci-cause.source'
import {
  CONFIG_REPO_PORT,
  GitLabConfigRepoPort,
  readConfigRepoConfig,
} from './config-repo/config-repo.port'
import {
  CONNECTOR_OAUTH_PORT,
  ConnectorAccessOAuth,
  IDENTITY_PORT,
  UsersIdentity,
} from './identity/identity.port'
import { TICKET_BOT_IDENTITY } from './ticket/relay-ticket-port'
import { ConnectorAccess } from '../../../connector-credentials/connector-access.service'
import { ConnectorCredentialsModule } from '../../../connector-credentials/connector-credentials.module'
import { UsersModule } from '../../../users/users.module'
import { UsersService } from '../../../users/users.service'
import './ext-ports.schema'

// EXT.ports (EXT §1 L2 1-2): the outbound wrapper and the domain ports. Consumers inject the port
// tokens; EXT.drain injects the same ports and hands the Effector-facing write methods to PH. Breaker transitions open/close HLT's OutageWindow (HltService, global); 401/403 raise
// credential-rejected.
// Unconfigured ports answer `failed core/plugin-host:port-unconfigured` (K-031), never a mock.
@Module({
  imports: [RelayModule, NotificationModule, UsersModule, ConnectorCredentialsModule],
  providers: [
    {
      provide: OUTBOUND_WRAPPER,
      inject: [PG_POOL, { token: HltService, optional: true }],
      useFactory: (pool: Pool | null, health?: ExtHealthSink) =>
        new OutboundWrapperService({ pool, health: health ?? null }),
    },
    {
      provide: GIT_HOST_PORT,
      inject: [OUTBOUND_WRAPPER, PG_POOL, { token: HltService, optional: true }],
      useFactory: (w: OutboundWrapperService, pool: Pool | null, health?: ExtHealthSink) =>
        new GitLabGitHost(readGitLabBotConfig(process.env), w, {
          pool,
          health: health ?? null,
          dbNow: () => w.dbNow(),
        }),
    },
    {
      provide: TICKET_PORT,
      inject: [RelayService, OUTBOUND_WRAPPER, PG_POOL],
      useFactory: (relay: RelayService, w: OutboundWrapperService, pool: Pool | null) =>
        new RelayTicketPort(relay, w, pool, () => w.dbNow()),
    },
    {
      provide: WIKI_PORT,
      inject: [OUTBOUND_WRAPPER, PG_POOL],
      useFactory: (w: OutboundWrapperService, pool: Pool | null) =>
        new GitLabWikiPort(readWikiConfig(process.env), w, pool),
    },
    {
      provide: DEPLOY_OBSERVATION_PORT,
      inject: [OUTBOUND_WRAPPER],
      useFactory: (w: OutboundWrapperService) =>
        new ArgoCdDeployObservation(readArgoCdConfig(process.env), w),
    },
    {
      provide: CLUSTER_PORT,
      inject: [OUTBOUND_WRAPPER],
      useFactory: (w: OutboundWrapperService) =>
        new K8sClusterPort(readClusterConfig(process.env), w),
    },
    {
      provide: NOTIFY_PORT,
      inject: [NOTIFICATION_PORT, OUTBOUND_WRAPPER],
      useFactory: (inbox: NotificationPort, w: OutboundWrapperService) =>
        new InboxNotifyAdapter(inbox, w),
    },
    {
      provide: CONFIG_REPO_PORT,
      inject: [OUTBOUND_WRAPPER],
      useFactory: (w: OutboundWrapperService) =>
        new GitLabConfigRepoPort(readConfigRepoConfig(process.env), w),
    },
    {
      provide: CI_CAUSE_SOURCE,
      inject: [OUTBOUND_WRAPPER, PG_POOL],
      useFactory: (w: OutboundWrapperService, pool: Pool | null) =>
        new DbCiCauseSource(pool, () => w.dbNow()),
    },
    {
      provide: IDENTITY_PORT,
      inject: [UsersService],
      useFactory: (users: UsersService) => {
        const gl = readGitLabBotConfig(process.env)
        const ticketEmail =
          process.env.EXT_TICKET_BOT_EMAIL?.trim() ||
          `${TICKET_BOT_IDENTITY.username}@noreply.local`
        return new UsersIdentity({
          users: () => users.findAll(),
          bots: {
            ...(gl
              ? {
                  gitlab: {
                    name: gl.botName,
                    email: gl.botEmail,
                    credentialId: 'env:EXT_GITLAB_WRITE_TOKEN',
                  },
                }
              : {}),
            ticket: {
              name: TICKET_BOT_IDENTITY.username,
              email: ticketEmail,
              credentialId: 'connector:erpnext|jira',
            },
          },
          operationsRole: process.env.EXT_OPERATIONS_ROLE?.trim() || 'Operator',
        })
      },
    },
    {
      provide: CONNECTOR_OAUTH_PORT,
      inject: [OUTBOUND_WRAPPER, { token: ConnectorAccess, optional: true }],
      useFactory: (w: OutboundWrapperService, access?: ConnectorAccess) =>
        new ConnectorAccessOAuth(access ?? null, () => w.dbNow()),
    },
  ],
  exports: [
    OUTBOUND_WRAPPER,
    GIT_HOST_PORT,
    TICKET_PORT,
    WIKI_PORT,
    DEPLOY_OBSERVATION_PORT,
    CLUSTER_PORT,
    NOTIFY_PORT,
    CONFIG_REPO_PORT,
    CI_CAUSE_SOURCE,
    IDENTITY_PORT,
    CONNECTOR_OAUTH_PORT,
  ],
})
export class ExtPortsModule implements OnApplicationBootstrap {
  constructor(@Inject(OUTBOUND_WRAPPER) private readonly wrapper: OutboundWrapperService) {}

  // Tables exist by now (EngineShellModule.onModuleInit applied every schema unit).
  async onApplicationBootstrap(): Promise<void> {
    await this.wrapper.load()
  }
}
