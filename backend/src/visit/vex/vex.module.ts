import { Global, Module } from '@nestjs/common'
import { ClarificationModule } from '../../core/clarification/clarification.module'
import { EngineShellModule } from '../../engine/shell/engine-shell.module'
import { RunEngine } from '../../engine/eng/run-engine'
import { LaModule } from '../../engine/la/la.module'
import { StoModule } from '../../edges/sto/sto.module'
import { ExtPortsModule } from '../../edges/ext/ports/ext-ports.module'
import { RUNNER_ATTEMPT_HANDLER } from '../../runner/rnr/server/runner-attempt.port'
import { GateRunner } from '../jdg/gate-runner'
import './runtime-profile.source'
import './core-sources'
import { VexHacAdapter, VexRunnerHandler } from './vex.adapters'
import { VisitExecutor } from './visit-executor.service'
import { VEX_ENGINE, VEX_GATES } from './vex.ports'
import './vex.schema'

// HAC's HAC_VEX port (engine/hac/hac.ports.ts), bound by name: HAC -> VEX is the drawn edge, VEX never imports HAC.
const HAC_VEX = 'HAC_VEX'

// VEX: Visit leases and takeover, phases, Units, Attempts, classify/dispose, Journal, Route resolution
// (VEX.md). It binds the runner endpoint handler RNR's controller calls and the port HAC resolves Routes
// through. ENG's RunEngine and JDG's GateRunner come from their @Global modules.
@Global()
@Module({
  imports: [EngineShellModule, LaModule, StoModule, ExtPortsModule, ClarificationModule],
  providers: [
    VisitExecutor,
    VexRunnerHandler,
    VexHacAdapter,
    { provide: VEX_ENGINE, useExisting: RunEngine },
    { provide: VEX_GATES, useExisting: GateRunner },
    { provide: RUNNER_ATTEMPT_HANDLER, useExisting: VexRunnerHandler },
    { provide: HAC_VEX, useExisting: VexHacAdapter },
  ],
  exports: [VisitExecutor, RUNNER_ATTEMPT_HANDLER, HAC_VEX],
})
export class VexModule {}
