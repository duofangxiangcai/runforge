import {
  Global,
  Inject,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { errorMessage } from '../../core/util/error-message'
import { HltService } from '../../edges/hlt/hlt.service'
import { ArtifactStore } from '../../edges/sto/artifact.store'
import { LedgerStore } from '../../edges/sto/ledger.store'
import { StoModule } from '../../edges/sto/sto.module'
import { PluginHost } from '../../visit/ph'
import { LaModule } from '../la/la.module'
import { LoopAccounting } from '../la/loop-accounting'
import { DrainLoops } from '../shell'
import { WfrModule } from '../wfr/wfr.module'
import { WorkflowRegistry } from '../wfr/workflow-registry'
import './eng.schema'
import './repeat-rules'
import { RunEngine } from './run-engine'

// ENG as a provider. Callers (SWP, HAC, VEX) inject RunEngine; nothing else may (FF-10 lint).
// Config: ENG_REMIND_TIMEZONE (default Asia/Shanghai, same as LA).
@Global()
@Module({
  imports: [LaModule, StoModule, WfrModule],
  providers: [
    {
      provide: RunEngine,
      inject: [
        PG_POOL,
        PluginHost,
        LoopAccounting,
        WorkflowRegistry,
        LedgerStore,
        ArtifactStore,
        HltService,
        ConfigService,
      ],
      useFactory: (
        pool: Pool,
        ph: PluginHost,
        la: LoopAccounting,
        wfr: WorkflowRegistry,
        ledger: LedgerStore,
        artifacts: ArtifactStore,
        hlt: HltService,
        config: ConfigService,
      ) =>
        new RunEngine({
          pool,
          ph,
          la,
          wfr,
          ledger,
          artifacts,
          hlt,
          remindTimezone: config.get<string>('ENG_REMIND_TIMEZONE') ?? 'Asia/Shanghai',
          multiRepo: config.get<string>('WORKFLOW_MULTI_REPO') === 'true',
        }),
    },
  ],
  exports: [RunEngine],
})
export class EngModule implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('ENG')

  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly engine: RunEngine,
    private readonly loops: DrainLoops,
    private readonly hlt: HltService,
    @Inject(PG_POOL) private readonly pool: Pool,
  ) {}

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer)
  }

  async onApplicationBootstrap(): Promise<void> {
    // ENG §12 metrics on HLT's /api/metrics; the DB-backed gauges refresh every 60 s.
    this.hlt.registerMetrics('eng', () => this.engine.metrics.text())
    const refresh = () =>
      this.engine.metrics
        .refresh(this.pool)
        .catch((err) => this.logger.warn(`metrics refresh failed: ${errorMessage(err)}`))
    void refresh()
    this.timer = setInterval(() => void refresh(), 60_000)
    this.timer.unref()
    await this.engine
      .startup()
      .catch((err) => this.logger.error(`startup check failed: ${errorMessage(err)}`))
    await this.loops.start({
      name: 'eng.outbox',
      intervalS: 5,
      liveness: true,
      wakeChannels: ['outbox'],
      step: () => this.engine.engConsumerStep(),
    })
  }
}
