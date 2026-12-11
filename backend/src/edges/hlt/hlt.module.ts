import { Global, Module } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { APP_INTERCEPTOR } from '@nestjs/core'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { LoopRegistry } from '../../engine/shell'
import { HltProbesController, HttpMetricsInterceptor } from './hlt-probes.controller'
import { type DirectSender, HLT_DIRECT_SENDER, HltService, type ReadyPart } from './hlt.service'
import './hlt.schema'

// Global: every component may call HltService (raise, recover, outage windows, watchdog). The direct
// sender is bound to null until a NotifyPort channel adapter exists (G-HLT-1); HLT then raises
// (health, direct-sender-unconfigured) at boot, as designed. HLT_READY_PARTS overrides which parts
// /readyz waits for (default db, takeover-scan, wfr-loaded).
@Global()
@Module({
  controllers: [HltProbesController],
  providers: [
    { provide: HLT_DIRECT_SENDER, useValue: null },
    {
      provide: HltService,
      inject: [PG_POOL, LoopRegistry, HLT_DIRECT_SENDER, ConfigService],
      useFactory: (
        pool: Pool,
        loops: LoopRegistry,
        sender: DirectSender | null,
        config: ConfigService,
      ) => {
        const parts = config.get<string>('HLT_READY_PARTS')
        return new HltService(pool, loops, sender, {
          ...(parts ? { readyParts: parts.split(',').map((p) => p.trim()) as ReadyPart[] } : {}),
        })
      },
    },
    { provide: APP_INTERCEPTOR, useClass: HttpMetricsInterceptor },
  ],
  exports: [HltService],
})
export class HltModule {}
