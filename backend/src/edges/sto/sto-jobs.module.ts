import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  HttpCode,
  Inject,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Post,
  Req,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Pool } from 'pg'
import { z } from 'zod'
import { PG_POOL } from '../../core/db/database.module'
import { Access } from '../../core/governance/access.decorator'
import type { AuthedRequest } from '../../core/governance/auth.guard'
import { parseBody } from '../../core/http/zod-validation.pipe'
import { errorMessage } from '../../core/util/error-message'
import { parseEnvNumber } from '../../core/util/env-number'
import { HltService } from '../hlt/hlt.service'
import { ArtifactStore } from './artifact.store'
import { BackupService } from './backup.service'
import { markLostArtifacts } from './lost-scan'
import { Retention } from './retention'
import './retention-registry'
import { StoMetrics } from './sto-metrics'
import { StoModule } from './sto.module'

// D-12 / D-13.6 jobs on top of StoModule: the backup record scan (hourly), the metrics refresh (60 s) and the
// Admin erase entry. Reclaim itself is StoModule's loop `sto.reclaim`; every tick leaves a retention_run row.
// Config: STO_BACKUP_DIR (default /backup/workbench-pg), STO_BACKUP_KEEP (default 14).
const EraseBody = z.object({ ticketRef: z.string().min(1).max(200) }).strict()

@Access('admin')
@Controller('sto')
export class StoEraseController {
  constructor(private readonly retention: Retention) {}

  // Erasure by ticket (STO §7). The response carries the hash and per-table counts, never the ticket content.
  @Post('erase')
  @HttpCode(200)
  async erase(@Body() body: unknown, @Req() req: AuthedRequest) {
    const { ticketRef } = parseBody(EraseBody, body)
    try {
      return await this.retention.erase(ticketRef, req.identity?.username ?? 'admin')
    } catch (err) {
      const msg = errorMessage(err)
      if (msg.includes('open Run')) throw new ConflictException(msg)
      throw new BadRequestException(msg)
    }
  }
}

@Module({
  imports: [StoModule],
  controllers: [StoEraseController],
  providers: [
    {
      provide: BackupService,
      inject: [PG_POOL, ConfigService],
      useFactory: (pool: Pool, config: ConfigService) =>
        new BackupService(pool, {
          dir: config.get<string>('STO_BACKUP_DIR') ?? '/backup/workbench-pg',
          // NaN / 0 / negative would make prune() delete every dump: a bad value keeps the default 14.
          keep: parseEnvNumber(config.get<string>('STO_BACKUP_KEEP'), 14, {
            integer: true,
            min: 1,
          }),
        }),
    },
    {
      provide: StoMetrics,
      inject: [Retention, ArtifactStore],
      useFactory: (r: Retention, s: ArtifactStore) => new StoMetrics(r, s),
    },
  ],
})
export class StoJobsModule implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('STO.jobs')
  private readonly timers: NodeJS.Timeout[] = []

  constructor(
    private readonly backup: BackupService,
    private readonly metrics: StoMetrics,
    private readonly store: ArtifactStore,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(HltService) private readonly hlt: HltService,
  ) {}

  onApplicationBootstrap(): void {
    this.hlt.registerMetrics('sto', () => this.metrics.text())
    this.loop('sto.backup', 3600, false, async () => {
      const r = await this.backup.scan()
      if (r.dumps + r.failed + r.drills + r.pruned > 0)
        this.logger.log(`backup scan ${JSON.stringify(r)}`)
    })
    this.loop('sto.verify', 3600, false, async () => {
      const r = await markLostArtifacts(this.pool, this.store.root, this.hlt)
      if (r.lost > 0)
        this.logger.warn(`artifact scan: ${r.lost} of ${r.checked} stored artifacts lost`)
    })
    this.loop('sto.metrics', 60, false, () => this.metrics.safeRefresh(this.pool))
  }

  onModuleDestroy(): void {
    for (const t of this.timers) clearInterval(t)
  }

  private loop(
    name: string,
    intervalS: number,
    liveness: boolean,
    fn: () => Promise<unknown>,
  ): void {
    this.hlt.registerLoop(name, intervalS, liveness)
    let running = false
    const run = (): void => {
      if (running || this.hlt.inOutage('database')) return
      running = true
      fn()
        .catch((err) => this.logger.error(`${name} failed: ${errorMessage(err)}`))
        .finally(() => {
          running = false
          this.hlt.tick(name)
        })
    }
    const t = setInterval(run, intervalS * 1000)
    t.unref()
    this.timers.push(t)
    setTimeout(run, 5000).unref()
  }
}
