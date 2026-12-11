import { Global, Module, type OnApplicationBootstrap } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { DrainLoops } from '../../engine/shell'
import { ExtPortsModule } from '../ext/ports/ext-ports.module'
import { GIT_HOST_PORT, type GitHostPort } from '../ext/ports/gitlab/git-host.port'
import { HltService } from '../hlt/hlt.service'
import { CiObserver } from './ci-observer.service'
import { CioExternalEvidence } from './external-evidence'
import { cioConfigFromEnv } from './cio.types'
import './cio.schema'

// CIO in the backend process (CIO §2): loop `cio.tick` (60 s, liveness false: a stall alerts, never
// fails /livez). Calls only EXT.ports and HLT (FF-10). Stations read the decision through EXT's
// CiCauseSource (`ciCause.read`) over the view `ci_cause_current`; CIO itself exports nothing to them.

// HAC's port token, spelled out (a value import of HAC would be a CIO → HAC edge, FF-10).
const HAC_EXTERNAL_EVIDENCE = 'HAC_EXTERNAL_EVIDENCE'

// Global so HAC resolves HAC_EXTERNAL_EVIDENCE (the Run's MR approvals and head pipeline) from here.
@Global()
@Module({
  imports: [ExtPortsModule],
  providers: [
    {
      provide: CiObserver,
      inject: [PG_POOL, GIT_HOST_PORT, HltService],
      useFactory: (pool: Pool, git: GitHostPort, hlt: HltService) =>
        new CiObserver(pool, git, hlt, cioConfigFromEnv(process.env)),
    },
    {
      provide: CioExternalEvidence,
      inject: [PG_POOL, GIT_HOST_PORT],
      useFactory: (pool: Pool, git: GitHostPort) => new CioExternalEvidence(pool, git),
    },
    { provide: HAC_EXTERNAL_EVIDENCE, useExisting: CioExternalEvidence },
  ],
  exports: [CiObserver, CioExternalEvidence, HAC_EXTERNAL_EVIDENCE],
})
export class CioModule implements OnApplicationBootstrap {
  constructor(
    private readonly observer: CiObserver,
    private readonly loops: DrainLoops,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.CIO_DISABLED === 'true') return
    await this.loops.start({
      name: 'cio.tick',
      intervalS: cioConfigFromEnv(process.env).tickS,
      liveness: false,
      step: async () => {
        await this.observer.tick()
        return 0
      },
    })
  }
}
