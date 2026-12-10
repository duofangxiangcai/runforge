import { Global, Inject, Logger, Module, type OnApplicationBootstrap } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { TextGenModule } from '../../core/textgen/textgen.module'
import { errorMessage } from '../../core/util/error-message'
import { EngineShellModule } from '../../engine/shell/engine-shell.module'
import './agt.schema'
import { ensureScorecardView } from './agt.scorecard'
import { InProcessAgentsService } from './inprocess/in-process-agents.service'
import { AgentRegistryService } from './registry/agent-registry.service'

// AGT: registry, admission, fingerprint, tier table, CLI adapters and in-process runs.
// MGW (global MgwModule) provides MODEL_ROUTE_PORT.
// EngineShellModule is imported so its schema pass (our tables) runs before our own init.
@Global()
@Module({
  imports: [TextGenModule, EngineShellModule],
  providers: [
    AgentRegistryService,
    InProcessAgentsService,
    // WFR's Agent resolver (V-27, V-47 at publish), bound by name: WFR -> AGT is the drawn edge.
    { provide: 'WFR_AGENTS', useExisting: AgentRegistryService },
  ],
  exports: [AgentRegistryService, InProcessAgentsService, 'WFR_AGENTS'],
})
export class AgtModule implements OnApplicationBootstrap {
  constructor(@Inject(PG_POOL) private readonly pool: Pool | null) {}

  // After every module's schema is applied: the scorecard view needs VEX / HAC / MGW views.
  async onApplicationBootstrap(): Promise<void> {
    if (!this.pool) return
    try {
      await ensureScorecardView(this.pool)
    } catch (err) {
      new Logger(AgtModule.name).warn(`v_agent_scorecard not created: ${errorMessage(err)}`)
    }
  }
}
