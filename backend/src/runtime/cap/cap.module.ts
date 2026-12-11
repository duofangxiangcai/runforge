import { Global, Inject, Logger, Module, type OnApplicationBootstrap } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { DrainLoops } from '../../engine/shell'
import { EngineShellModule } from '../../engine/shell/engine-shell.module'
import { CLUSTER_PORT, type ClusterPort } from '../../edges/ext/ports/cluster/cluster.port'
import { ExtPortsModule } from '../../edges/ext/ports/ext-ports.module'
import { GIT_HOST_PORT, type GitHostPort } from '../../edges/ext/ports/gitlab/git-host.port'
import { HltService } from '../../edges/hlt/hlt.service'
import { ArtifactStore } from '../../edges/sto/artifact.store'
import { StoModule } from '../../edges/sto/sto.module'
import type { AgtShedPort } from '../agt/model-route.port'

// AGT's AGT_SHED_PORT, bound by name (AGT -> CAP is the drawn edge; CAP never imports AGT values).
const AGT_SHED_PORT = 'AGT_SHED_PORT'
import { MODEL_GATEWAY_V2, type ModelGateway } from '../mgw/mgw.types'
import { readCapConfig, type CapConfig } from './cap.config'
import { CapLoops } from './cap-loops'
import './cap.schema'
import { CAPACITY_PORT, DEBUG_TERMINAL_PORT, IMAGE_PROBE_PORT, RUN_CREDENTIALS } from './cap.types'
import { CapacityService } from './capacity.service'
import { DebugTerminalService } from './debug-terminal'
import { SessionHostController } from './session-host.controller'

export const CAP_CONFIG = Symbol('CAP_CONFIG')

// CAP: CapacityPool, Pod / SessionHost Workspaces, image probes, NetworkPolicy, OOM enlarge, reaping
// and cleanup, Run credential revocation, debug terminal transport. Global so VEX, AGT, SAT and HAC
// inject the ports by token. Also provides AGT's shed port (AGT reads v_shed_level through it).
@Global()
@Module({
  imports: [EngineShellModule, ExtPortsModule, StoModule],
  controllers: [SessionHostController],
  providers: [
    { provide: CAP_CONFIG, useFactory: () => readCapConfig(process.env) },
    {
      provide: DEBUG_TERMINAL_PORT,
      inject: [PG_POOL, CLUSTER_PORT, CAP_CONFIG],
      useFactory: (pool: Pool, cluster: ClusterPort, cfg: CapConfig) =>
        new DebugTerminalService(pool, cluster, cfg),
    },
    {
      provide: CAPACITY_PORT,
      inject: [
        PG_POOL,
        CLUSTER_PORT,
        GIT_HOST_PORT,
        HltService,
        CAP_CONFIG,
        DEBUG_TERMINAL_PORT,
        MODEL_GATEWAY_V2,
        ArtifactStore,
      ],
      useFactory: (
        pool: Pool,
        cluster: ClusterPort,
        git: GitHostPort,
        hlt: HltService,
        cfg: CapConfig,
        terminals: DebugTerminalService,
        mgw: ModelGateway,
        store: ArtifactStore,
      ) =>
        new CapacityService({
          pool,
          cluster,
          git,
          hlt,
          cfg,
          schema: process.env.DB_SCHEMA ?? 'app',
          mgw,
          terminals,
          store,
        }),
    },
    { provide: RUN_CREDENTIALS, useExisting: CAPACITY_PORT },
    { provide: IMAGE_PROBE_PORT, useExisting: CAPACITY_PORT },
    {
      provide: AGT_SHED_PORT,
      inject: [PG_POOL],
      useFactory: (pool: Pool): AgtShedPort => ({
        level: async () =>
          (await pool.query<{ level: number }>(`select level from v_shed_level`)).rows[0]?.level ??
          0,
      }),
    },
  ],
  exports: [
    CAPACITY_PORT,
    RUN_CREDENTIALS,
    IMAGE_PROBE_PORT,
    DEBUG_TERMINAL_PORT,
    AGT_SHED_PORT,
    CAP_CONFIG,
  ],
})
export class CapModule implements OnApplicationBootstrap {
  private readonly log = new Logger(CapModule.name)

  constructor(
    @Inject(CAPACITY_PORT) private readonly cap: CapacityService,
    @Inject(PG_POOL) private readonly pool: Pool | null,
    private readonly loops: DrainLoops,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.pool) return
    // Host-restart rule of the overcommit machine, applied at backend start (the conservative side).
    await this.pool.query(
      `update overcommit_level set level = 1.00, state = 'off', changed_at = now(), reason = 'start' where id = 1`,
    )
    this.log.log(`CAP namespace ${this.cap.ns}, registries ${this.cap.cfg.registries.join(',')}`)
    await new CapLoops(this.cap).start(this.loops)
  }
}
