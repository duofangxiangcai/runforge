import { Inject, Logger, Module, OnModuleInit } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { Pool } from 'pg'
import { GroupRoleStore } from '../auth/group-role.store'
import { PG_POOL } from '../core/db/database.module'
import { UsersModule } from '../users/users.module'
import { SweepLock } from '../core/db/sweep-lock'
import { BroadcastController } from './broadcast.controller'
import { InboxController } from './inbox.controller'
import { NOTIFICATION_DRAIN_LOCK_KEY } from './notification-drain-lock'
import { NotificationDrainService } from './notification-drain.service'
import { NotificationMessageRepo } from './notification-message.repo'
import { NotificationPreferenceRepo } from './notification-preference.repo'
import { NotificationRepo } from './notification.repo'
import { NOTIFICATION_PORT } from './notification.port'
import { ensureNotificationTables } from './notification.tables'
import { OutboxNotificationAdapter } from './outbox-notification.adapter'
import { TEAMS_CONFIG, TeamsSender, type TeamsConfig } from './teams.sender'

// The notification centre: the inbox API + preferences (`InboxController`), the administrator
// broadcast (`BroadcastController`), the port `publish()` writes through (`NOTIFICATION_PORT` ->
// `OutboxNotificationAdapter`), and the drain that turns a published row into per-recipient
// deliveries (`NotificationDrainService`). `UsersModule` for `UsersService` (the drain's audience
// source, the inbox's identity->subscriber lookup, and the broadcast's recipient count) — every
// other dependency (`PG_POOL`, `AuthService`, `AuditStore`) comes from the `@Global()` DatabaseModule
// / CoreModule, so nothing else needs importing.
@Module({
  imports: [UsersModule],
  controllers: [InboxController, BroadcastController],
  providers: [
    NotificationRepo,
    NotificationMessageRepo,
    NotificationPreferenceRepo,
    // Not `AuthModule`'s export: AuthModule pulls in OidcService, whose `openid-client` import is
    // pure ESM and takes down every jest suite that transitively imports this module — the exact
    // problem `approval.module.ts` already worked around, word for word the same fix. A second
    // GroupRoleStore instance is safe: it holds no in-memory state, only SQL, and its DDL is
    // `create table if not exists`.
    {
      provide: GroupRoleStore,
      inject: [PG_POOL],
      useFactory: (pool: Pool) => new GroupRoleStore(pool),
    },
    // Not a plain `TeamsSender` class provider: its constructor's second parameter (`fetchImpl`,
    // defaulted to `globalThis.fetch`) has no `@Inject`/`@Optional`, so TypeScript's emitted design
    // type for it is the bare `Function`, and Nest's DI — the first time this class is ever actually
    // constructed through a container rather than `new`'d directly in a spec — tries to resolve a
    // `Function` provider and fails the whole graph. A factory that calls `new TeamsSender(config)`
    // sidesteps reflection for that parameter entirely and lets its own default apply, with no change
    // needed to teams.sender.ts itself.
    {
      provide: TeamsSender,
      inject: [TEAMS_CONFIG],
      useFactory: (config: TeamsConfig) => new TeamsSender(config),
    },
    NotificationDrainService,
    { provide: NOTIFICATION_PORT, useClass: OutboxNotificationAdapter },
    {
      provide: TEAMS_CONFIG,
      inject: [ConfigService],
      useFactory: (config: ConfigService): TeamsConfig => ({
        webhookUrl: config.get<string>('NOTIFICATION_TEAMS_WEBHOOK_URL') ?? null,
        // `||`, not a `get` default: the chart's flat env map renders an unset key as "", and an
        // empty base makes every card link throw in `new URL`.
        externalBaseUrl:
          config.get<string>('WORKBENCH_EXTERNAL_BASE_URL') || 'http://localhost:3001',
      }),
    },
    // This module's OWN advisory lock, keyed on NOTIFICATION_DRAIN_LOCK_KEY — never
    // WorkflowModule's SweepLock (SWEEP_LOCK_KEY). Sharing that key would make the drain contend
    // with the sweep for one lock, so a replica that never wins the sweep would never deliver a
    // notification either: exactly the failure a separate key exists to prevent, arriving silently.
    // Mirrors WorkflowModule's own `{ provide: SweepLock, useFactory: (pool) => new SweepLock(pool) }`
    // registration, with the one difference that matters here — the key.
    {
      provide: SweepLock,
      inject: [PG_POOL],
      useFactory: (pool: Pool) => new SweepLock(pool, NOTIFICATION_DRAIN_LOCK_KEY),
    },
  ],
  // NotificationDrainService, and now NOTIFICATION_PORT: WP-40.10 connects the real producers
  // (ApprovalTimeoutService, the docs-agent abandon flow) that live in other modules, so the port
  // has to be resolvable from outside this one. NOT SweepLock: exporting it would let another
  // importer resolve THIS module's lock instance by accident, defeating the separate-key guarantee
  // above.
  exports: [NotificationDrainService, NOTIFICATION_PORT],
})
export class NotificationModule implements OnModuleInit {
  private readonly logger = new Logger(NotificationModule.name)

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // onModuleInit, not bootstrap: producers (EXT notify port, drains) may write during bootstrap.
  async onModuleInit(): Promise<void> {
    await ensureNotificationTables(this.pool)
    this.logger.log('Ensured notification tables exist')
  }
}
