import { Module, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ConnectorCredentialsModule } from '../connector-credentials/connector-credentials.module'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { runsWorkerDrivers } from '../core/app-role'
import { CoreModule } from '../core/core.module'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { GovernanceService } from '../core/governance/governance.service'
import { CoverageController } from './coverage.controller'
import { CoverageService, COVERAGE_CONFIG, type CoverageConfig } from './coverage.service'
import { CoverageSnapshotStore } from './coverage-snapshot'
import { PgCoverageSnapshotStore } from './pg-coverage-snapshot.store'
import { CoverageRefreshSchedule, parseCoverageRefreshHours } from './coverage-refresh.schedule'

// Per-author coverage (KPI #13 data path). The snapshot is produced by the host batch
// (`ops/coverage-kpi`) and persisted in Postgres (`coverage_snapshot`); the BFF serves a role/identity-
// redacted view. Auth/governance/audit come from the global CoreModule; the acting user's GitLab token
// is resolved via ConnectorCredentialsModule's ConnectorAccess. Sensitive (PII + role gate): never
// `ai-auto`.
@Module({
  imports: [CoreModule, ConnectorCredentialsModule],
  controllers: [CoverageController],
  providers: [
    PgCoverageSnapshotStore,
    { provide: CoverageSnapshotStore, useExisting: PgCoverageSnapshotStore },
    {
      provide: COVERAGE_CONFIG,
      inject: [ConfigService, IntegrationSettings],
      // Fields read at call time, so a GITLAB_BASE_URL saved on the settings page takes effect
      // without a restart. The trigger pair is not catalogued and stays environment-only.
      useFactory: (cfg: ConfigService, settings: IntegrationSettings): CoverageConfig => ({
        get gitlabBaseUrl() {
          return settings.get('GITLAB_BASE_URL') ?? ''
        },
        triggerUrl: cfg.get<string>('COVERAGE_TRIGGER_URL', ''),
        triggerToken: cfg.get<string>('COVERAGE_TRIGGER_TOKEN', ''),
      }),
    },
    {
      provide: CoverageService,
      inject: [CoverageSnapshotStore, ConnectorAccess, COVERAGE_CONFIG],
      useFactory: (
        store: CoverageSnapshotStore,
        connectors: ConnectorAccess,
        config: CoverageConfig,
      ) => new CoverageService(store, connectors, config),
    },
  ],
  exports: [CoverageService],
})
export class AuthorCoverageModule implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly schedule: CoverageRefreshSchedule

  constructor(
    private readonly gov: GovernanceService,
    coverage: CoverageService,
    snapshots: CoverageSnapshotStore,
    private readonly config: ConfigService,
  ) {
    this.schedule = new CoverageRefreshSchedule(coverage, gov, snapshots)
  }

  async onApplicationBootstrap(): Promise<void> {
    this.gov.registerWrite('ai_ops.coverage.refresh')
    // The daily refresh runs here rather than from a timer on the batch host: see
    // coverage-refresh.schedule.ts for why an external caller can no longer hold a bearer. A timer,
    // so the `api` role leaves it to the worker.
    if (!runsWorkerDrivers()) return
    await this.schedule.start(
      parseCoverageRefreshHours(this.config.get<string>('COVERAGE_REFRESH_INTERVAL_HOURS')),
    )
  }

  onModuleDestroy(): void {
    this.schedule.stop()
  }
}
