import {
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
import { HltService } from '../hlt/hlt.service'
import { ArtifactUploadController } from './artifact-upload.controller'
import { ArtifactStore } from './artifact.store'
import { LedgerStore } from './ledger.store'
import { Retention } from './retention'
import './sto.schema'

// STO: Artifacts, Ledger, PendingItem, in-tx writer, retention / erasure, disk pressure.
// Config: STO_ROOT (default /ssd/workbench-artifacts, a fixed-size filesystem in the target layout),
// STO_SSD_PATH (default /ssd). Calls only HLT (alerts, disk samples, watchdog).
@Module({
  controllers: [ArtifactUploadController],
  providers: [
    {
      provide: ArtifactStore,
      inject: [PG_POOL, ConfigService],
      useFactory: (pool: Pool, config: ConfigService) =>
        new ArtifactStore(pool, config.get<string>('STO_ROOT') ?? '/ssd/workbench-artifacts'),
    },
    { provide: LedgerStore, inject: [PG_POOL], useFactory: (pool: Pool) => new LedgerStore(pool) },
    {
      provide: Retention,
      inject: [PG_POOL, ArtifactStore, HltService, ConfigService],
      useFactory: (pool: Pool, store: ArtifactStore, hlt: HltService, config: ConfigService) =>
        new Retention(pool, store, hlt, { ssdPath: config.get<string>('STO_SSD_PATH') ?? '/ssd' }),
    },
  ],
  exports: [ArtifactStore, LedgerStore, Retention],
})
export class StoModule implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('STO')
  private readonly timers: NodeJS.Timeout[] = []

  constructor(
    private readonly retention: Retention,
    @Inject(HltService) private readonly hlt: HltService,
  ) {}

  onApplicationBootstrap(): void {
    this.loop('sto.reclaim', 600, () => this.retention.reclaimTick())
    this.loop('sto.disk', 30, () => this.retention.sampleDisk())
  }

  onModuleDestroy(): void {
    for (const t of this.timers) clearInterval(t)
  }

  private loop(name: string, intervalS: number, fn: () => Promise<unknown>): void {
    this.hlt.registerLoop(name, intervalS, true)
    let running = false
    const t = setInterval(() => {
      if (running || this.hlt.inOutage('database')) return // DB outage: loops pause (HLT inv 5)
      running = true
      // A failed iteration still ticks: the loop is alive; its failure is alerted on its own (W22).
      fn()
        .catch((err) => this.logger.error(`${name} failed: ${errorMessage(err)}`))
        .finally(() => {
          running = false
          this.hlt.tick(name)
        })
    }, intervalS * 1000)
    t.unref()
    this.timers.push(t)
  }
}
