import { Global, Inject, Logger, Module, OnModuleInit, Optional } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { EngineShellModule } from '../../engine/shell/engine-shell.module'
import { PH_HEALTH, PH_PORTS, PluginHost, type PhHealthSink, type PortHandles } from './plugin-host'
import './core-plugins'
import './ph.schema'

// Packs register their plugins at module top level (`registerPlugin`) and must be imported before
// PhModule initialises; EngineShellModule is imported so the PH tables exist first.
@Global()
@Module({
  imports: [EngineShellModule],
  providers: [
    {
      provide: PluginHost,
      inject: [
        { token: PH_PORTS, optional: true },
        { token: PH_HEALTH, optional: true },
      ],
      useFactory: (ports?: PortHandles, health?: PhHealthSink) =>
        new PluginHost(ports ?? {}, health ?? null),
    },
  ],
  exports: [PluginHost],
})
export class PhModule implements OnModuleInit {
  private readonly logger = new Logger(PhModule.name)

  constructor(
    private readonly host: PluginHost,
    private readonly config: ConfigService,
    @Optional() @Inject(PG_POOL) private readonly pool: Pool | null,
  ) {}

  // A refused catalogue fails the boot (PH §5): the image is not started.
  async onModuleInit(): Promise<void> {
    const res = await this.host.loadCatalogue({
      pool: this.pool,
      imageTag: this.config.get<string>('IMAGE_TAG', 'dev'),
    })
    if (res.refused.length > 0) {
      throw new Error(
        `plugin catalogue refused: ${res.refused.map((i) => `${i.code} ${i.at}: ${i.message}`).join('; ')}`,
      )
    }
    this.logger.log(`Plugin catalogue loaded: ${res.plugins} plugins, ${res.reasons} reasons`)
  }
}
