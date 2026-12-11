import {
  Global,
  Inject,
  Module,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { ExtPortsModule } from '../../edges/ext/ports/ext-ports.module'
import { TICKET_PORT, type TicketPort } from '../../edges/ext/ports/ticket/ticket.port'
import { HltService } from '../../edges/hlt/hlt.service'
import { PluginHost } from '../../visit/ph'
import { EngModule } from '../eng/eng.module'
import { RunEngine } from '../eng/run-engine'
import { LaModule } from '../la/la.module'
import { LoopAccounting } from '../la/loop-accounting'
import { DrainLoops, WakeHub } from '../shell'
import { WfrModule } from '../wfr/wfr.module'
import { WorkflowRegistry } from '../wfr/workflow-registry'
import { SweepService } from './sweep.service'
import { WebhookController } from './webhook.controller'
import './swp.schema'

// SWP (SWP.md): the sweep scheduler and the webhook endpoint. Global so HAC sees its HAC_SWEEP port.
@Global()
@Module({
  imports: [EngModule, WfrModule, LaModule, ExtPortsModule],
  controllers: [WebhookController],
  providers: [
    {
      provide: SweepService,
      inject: [
        PG_POOL,
        PluginHost,
        WorkflowRegistry,
        RunEngine,
        LoopAccounting,
        HltService,
        TICKET_PORT,
        DrainLoops,
        WakeHub,
      ],
      useFactory: (
        pool: Pool,
        ph: PluginHost,
        wfr: WorkflowRegistry,
        engine: RunEngine,
        la: LoopAccounting,
        hlt: HltService,
        tickets: TicketPort,
        loops: DrainLoops,
        wake: WakeHub,
      ) => new SweepService({ pool, ph, wfr, engine, la, hlt, tickets, loops, wake }),
    },
    // HAC's "Sweep now" port (engine/hac/hac.ports.ts HAC_SWEEP), bound by name: SWP never imports HAC.
    {
      provide: 'HAC_SWEEP',
      inject: [SweepService],
      useFactory: (s: SweepService) => ({
        requestRound: async (target: { runId: string } | { slotKey: string }, by: string) => {
          if ('runId' in target) await s.requestRound({ runId: target.runId }, by)
          else if (target.slotKey.startsWith('intake:'))
            await s.requestRound({ intake: target.slotKey.slice(7) }, by)
          else await s.requestRound({ runId: target.slotKey.replace(/^run:/, '') }, by)
        },
      }),
    },
  ],
  exports: [SweepService, 'HAC_SWEEP'],
})
export class SwpModule implements OnApplicationBootstrap, OnModuleDestroy {
  constructor(
    private readonly sweep: SweepService,
    @Optional() @Inject(PG_POOL) private readonly pool: Pool | null,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.pool) await this.sweep.start()
  }

  async onModuleDestroy(): Promise<void> {
    await this.sweep.stop()
  }
}
