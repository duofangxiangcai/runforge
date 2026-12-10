import { Global, Module } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Pool } from 'pg'
import { PG_POOL } from '../../../core/db/database.module'
import { ArtifactStore } from '../../sto/artifact.store'
import { StoModule } from '../../sto/sto.module'
import './core-effectors' // registers EXT's Effectors with PH at import, before PhModule builds the catalogue
import { EXT_EFFECT_CONTEXT, effectContextLoader } from './effect-context'

// EXT's Effectors (core/effector/*) and the Run-context loader EXT.drain merges into every Effect
// (params.run, params.hold, the `from` Artifact). Global so DrainModule injects the loader by name.
@Global()
@Module({
  imports: [StoModule],
  providers: [
    {
      provide: EXT_EFFECT_CONTEXT,
      inject: [PG_POOL, ArtifactStore, ConfigService],
      useFactory: (pool: Pool, artifacts: ArtifactStore, config: ConfigService) =>
        effectContextLoader(pool, artifacts, config.get<string>('WORKFLOW_TARGET_REF_MAP')),
    },
  ],
  exports: [EXT_EFFECT_CONTEXT],
})
export class EffectorsModule {}
