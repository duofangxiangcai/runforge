import { Module } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { LoopAccounting } from './loop-accounting'
import './la.schema'

// LA as a provider: a library over the shared pool. Config: LA_COST_DEFAULT_PER_RUN (USD, optional),
// LA_REMIND_TIMEZONE (default Asia/Shanghai).
@Module({
  providers: [
    {
      provide: LoopAccounting,
      inject: [PG_POOL, ConfigService],
      useFactory: (pool: Pool, config: ConfigService) => {
        const cost = config.get<string>('LA_COST_DEFAULT_PER_RUN')
        return new LoopAccounting(pool, {
          costDefaultPerRun: cost ? Number(cost) : undefined,
          remindTimezone: config.get<string>('LA_REMIND_TIMEZONE') ?? 'Asia/Shanghai',
        })
      },
    },
  ],
  exports: [LoopAccounting],
})
export class LaModule {}
