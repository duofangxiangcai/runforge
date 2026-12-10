import { Global, Inject, Logger, Module, OnModuleInit } from '@nestjs/common'
import type { Pool } from 'pg'
import { DatabaseModule, PG_POOL } from '../../core/db/database.module'
import { CLOCK, DbClock } from './clock'
import { DrainLoops } from './drain-loop'
import { LoopRegistry } from './loop-registry'
import { applySchemas } from './schema-registry'
import { WakeHub } from './wake'
import './engine-common.schema'

// Runtime shell: Clock, NOTIFY wake hub, drain-loop factory, loop watchdog registry, and the schema
// aggregator. onModuleInit applies every registered schema unit; DatabaseModule is imported so its
// onModuleInit (create schema, DDL gate) runs first. Nest gives every @Global module the same hook
// distance and runs them in scan order, before all non-global modules; AppModule therefore lists this
// module right after DatabaseModule, so the schema pass precedes every other module's onModuleInit.
@Global()
@Module({
  imports: [DatabaseModule],
  providers: [
    { provide: LoopRegistry, useFactory: () => new LoopRegistry() },
    { provide: CLOCK, useClass: DbClock },
    WakeHub,
    DrainLoops,
  ],
  exports: [LoopRegistry, CLOCK, WakeHub, DrainLoops],
})
export class EngineShellModule implements OnModuleInit {
  private readonly logger = new Logger(EngineShellModule.name)

  constructor(@Inject(PG_POOL) private readonly pool: Pool | null) {}

  async onModuleInit(): Promise<void> {
    if (!this.pool) return // no-database deployment shape / composed specs
    const applied = await applySchemas(this.pool)
    this.logger.log(`Applied ${applied.length} schema units`)
  }
}
