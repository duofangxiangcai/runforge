import { newTickId, withLogContext } from '../core/logging/log-context'
import { runsWorkerDrivers } from '../core/app-role'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common'
import { CoreModule } from '../core/core.module'
import { TextGenModule } from '../core/textgen/textgen.module'
import { RequirementController } from './requirement.controller'
import { RequirementSessionRepo } from './requirement.repo'
import { RequirementSessionService } from './requirement-session.service'
import { RequirementInterrogationService } from './requirement-interrogation.service'
import {
  REQUIREMENT_WORKSPACE_OPTIONS,
  RequirementWorkspaceService,
  type RequirementWorkspaceOptions,
} from './workspace/requirement-workspace.service'
import { errorMessage } from '../core/util/error-message'
import { parseEnvNumber, parsePositiveEnv } from '../core/util/env-number'

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_BUDGET_BYTES = 500 * 1024 * 1024
const SWEEP_INTERVAL_MS = 60 * 60 * 1000

// Floor for the TTL (6 minutes). `> 0` isn't enough: `'1e-9'`, `'.5'` are both valid positive
// numbers, yet parse into a sub-second TTL — the next tick then wipes everyone's workspace, same
// outcome as if it were read as 0. The more destructive a value is, the blunter its gate should be.
const MIN_TTL_HOURS = 0.1

// Pure function, easy to test. **Any misconfiguration falls back to the default**: a TTL read as
// 0 (or sub-second) would wipe everyone's workspace in one go on the next tick — that isn't a
// "misconfiguration", it's data loss.
export function readWorkspaceOptions(env: NodeJS.ProcessEnv): RequirementWorkspaceOptions {
  const hours = parseEnvNumber(env.REQUIREMENT_WORKSPACE_TTL_HOURS, undefined, {
    min: MIN_TTL_HOURS,
  })
  const ttlMs = hours === undefined ? DEFAULT_TTL_MS : hours * 60 * 60 * 1000
  const mb = parsePositiveEnv(env.REQUIREMENT_WORKSPACE_MAX_MB, undefined)
  const maxBytesPerSession = mb === undefined ? DEFAULT_BUDGET_BYTES : mb * 1024 * 1024
  return {
    root: env.REQUIREMENT_WORKSPACE_ROOT || join(tmpdir(), 'example-requirement-workspaces'),
    ttlMs,
    maxBytesPerSession,
  }
}

@Module({
  imports: [CoreModule, TextGenModule],
  controllers: [RequirementController],
  providers: [
    RequirementSessionRepo,
    RequirementSessionService,
    RequirementInterrogationService,
    { provide: REQUIREMENT_WORKSPACE_OPTIONS, useFactory: () => readWorkspaceOptions(process.env) },
    RequirementWorkspaceService,
  ],
  // EvalModule (REQ-0033) runs the requirement-interrogation capability against this SAME service —
  // an eval that grades a reimplementation grades nothing — so it must be resolvable outside this
  // module's own providers.
  exports: [RequirementInterrogationService],
})
export class RequirementModule implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(RequirementModule.name)
  private timer: NodeJS.Timeout | null = null

  constructor(private readonly workspace: RequirementWorkspaceService) {}

  // TTL reclamation. Follows the same approach as kb.module.ts / workflow.module.ts, using
  // setInterval — **do not add a second scheduler**.
  onApplicationBootstrap(): void {
    if (!runsWorkerDrivers()) return // worker work (APP_ROLE, core/app-role.ts)
    const tick = () =>
      withLogContext({ reqId: newTickId('requirement') }, () => {
        this.workspace
          .sweepExpired(Date.now())
          .then((removed) => {
            if (removed > 0) {
              this.logger.log(`workspace sweep removed ${removed} expired session(s)`)
            }
          })
          .catch((err: unknown) => this.logger.warn(`workspace sweep failed: ${errorMessage(err)}`))
      })
    tick()
    this.timer = setInterval(tick, SWEEP_INTERVAL_MS)
    // The timer shouldn't pin the process in the event loop.
    this.timer.unref?.()
  }

  onApplicationShutdown(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
