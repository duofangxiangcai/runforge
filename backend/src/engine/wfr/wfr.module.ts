import { Global, Logger, Module, OnApplicationBootstrap, Optional } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { HltService } from '../../edges/hlt/hlt.service'
import { PluginHost } from '../../visit/ph'
import { PhModule } from '../../visit/ph/ph.module'
import {
  DENY_ALL_AGENTS,
  UsersTableIdentity,
  WorkflowRegistry,
  type AgentResolver,
  type PrincipalResolver,
} from './workflow-registry'
import './wfr.schema'
import { parseEnvNumber } from '../../core/util/env-number'

// AGT and EXT.ports bind these from their own @Global modules; until then Agents are refused
// (V-27 default deny) and signers resolve over the users table.
export const WFR_AGENTS = 'WFR_AGENTS'
export const WFR_IDENTITY = 'WFR_IDENTITY'

// Image path of the built-in WorkflowSources (PKD, PKT); config `wfr.builtinSourcesDir` overrides.
const DEFAULT_BUILTIN_DIR = join(__dirname, '..', '..', 'packs', 'workflows')

@Global()
@Module({
  imports: [PhModule],
  providers: [
    {
      provide: WorkflowRegistry,
      inject: [
        PluginHost,
        ConfigService,
        { token: PG_POOL, optional: true },
        { token: WFR_AGENTS, optional: true },
        { token: WFR_IDENTITY, optional: true },
        { token: HltService, optional: true },
      ],
      useFactory: (
        ph: PluginHost,
        config: ConfigService,
        pool?: Pool | null,
        agents?: AgentResolver,
        identity?: PrincipalResolver,
        hlt?: HltService,
      ) =>
        new WorkflowRegistry({
          pool: pool ?? null,
          ph,
          agents: agents ?? DENY_ALL_AGENTS,
          identity: identity ?? new UsersTableIdentity(pool ?? null),
          alerts: hlt ?? null,
          builtinSourcesDir: config.get<string>('wfr.builtinSourcesDir') ?? DEFAULT_BUILTIN_DIR,
          cacheMaxVersions: parseEnvNumber(config.get<string>('wfr.cacheMaxVersions'), 64, {
            integer: true,
            min: 1,
          }),
        }),
    },
  ],
  exports: [WorkflowRegistry],
})
export class WfrModule implements OnApplicationBootstrap {
  private readonly logger = new Logger(WfrModule.name)

  constructor(
    private readonly registry: WorkflowRegistry,
    @Optional() private readonly hlt?: HltService,
  ) {}

  // Startup reseed (WFR §2 reseedBuiltins). A quarantined built-in is a HealthAlert, not a boot
  // failure (WI-2); HLT's /readyz part 'wfr-loaded' is set once the reseed ran.
  async onApplicationBootstrap(): Promise<void> {
    try {
      const results = await this.registry.reseedBuiltins()
      this.logger.log(
        `Built-in workflows reseeded: ${results.map((r) => r.kind).join(', ') || 'none'}`,
      )
    } catch (err) {
      this.logger.error(`Built-in workflow reseed failed: ${(err as Error).message}`)
      return
    }
    this.hlt?.setReady('wfr-loaded')
  }
}
