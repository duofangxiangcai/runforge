import {
  Global,
  Inject,
  Logger,
  Module,
  Optional,
  type OnApplicationBootstrap,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { errorMessage } from '../../core/util/error-message'
import { ArtifactStore } from '../../edges/sto/artifact.store'
import { StoModule } from '../../edges/sto/sto.module'
import { HltService } from '../../edges/hlt/hlt.service'
import type { AlertCause } from '../../edges/hlt/alert-causes'
import { EngineShellModule } from '../../engine/shell/engine-shell.module'
import { MODEL_GATEWAY_V2 } from '../../runtime/mgw/mgw.types'
import { PluginHost } from '../ph/plugin-host'
import './core-sources'
import { GateRunner } from './gate-runner'
import { JdgStore } from './jdg.store'
import type { JdgModelGateway } from './jdg.types'
import { repairsFromEnv } from './panel/lane-verdict'
import './jdg.schema'

// JDG: gate chain, verdictKey, Verdict store, Panel rounds (JDG.md). VEX calls GateRunner.runChain;
// SAT reuses it with run.id null. MGW provides MODEL_GATEWAY_V2; without it a Panel gate fails with
// core/gateway:purpose-not-admitted instead of guessing.
@Global()
@Module({
  imports: [EngineShellModule, StoModule],
  providers: [
    {
      provide: JdgStore,
      inject: [PG_POOL],
      useFactory: (pool: Pool) => new JdgStore(pool),
    },
    {
      provide: GateRunner,
      inject: [
        JdgStore,
        PluginHost,
        HltService,
        ArtifactStore,
        ConfigService,
        { token: MODEL_GATEWAY_V2, optional: true },
      ],
      useFactory: (
        store: JdgStore,
        host: PluginHost,
        hlt: HltService,
        artifacts: ArtifactStore,
        config: ConfigService,
        gateway?: JdgModelGateway,
      ) =>
        new GateRunner({
          store,
          host,
          gateway: gateway ?? null,
          raise: (subject, cause, evidence) => hlt.raise(subject, cause as AlertCause, evidence),
          readArtifact: (id) => artifacts.get(id),
          panel: {
            purpose: config.get<string>('JDG_REVIEWER_PURPOSE', 'panel-review'),
            repairs: repairsFromEnv(config.get<string>('JDG_LANE_REPAIR')),
            deferS: Number(config.get<string>('JDG_PANEL_DEFER_S', '30')),
            starvedAlertS: Number(config.get<string>('JDG_PANEL_STARVED_ALERT_S', '900')),
            maxOutputTokens: Number(config.get<string>('JDG_LANE_MAX_OUTPUT_TOKENS', '8000')),
          },
        }),
    },
  ],
  exports: [GateRunner, JdgStore],
})
export class JdgModule implements OnApplicationBootstrap {
  constructor(
    private readonly store: JdgStore,
    @Optional() @Inject(MODEL_GATEWAY_V2) private readonly gateway: JdgModelGateway | null,
  ) {}

  // Restart: in-flight Lane calls of decided rounds are lost (late verdicts, JDG §9.4), never charged.
  async onApplicationBootstrap(): Promise<void> {
    const log = new Logger(JdgModule.name)
    if (!this.gateway)
      log.warn('MODEL_GATEWAY_V2 not bound: Panel gates fail until MGW is registered')
    try {
      const n = await this.store.abortOrphanedLanes()
      if (n > 0) log.log(`closed ${n} orphaned Lane rows as aborted`)
    } catch (err) {
      log.warn(`orphaned Lane sweep failed: ${errorMessage(err)}`)
    }
  }
}
