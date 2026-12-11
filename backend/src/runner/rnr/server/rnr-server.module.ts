import { Global, Module } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../../../core/db/database.module'
import {
  RUNNER_TOKEN_VERIFIER,
  type RunnerTokenVerifier,
} from '../../../edges/sto/artifact-upload.controller'
import {
  MGW_TOKEN_STORE,
  MODEL_GATEWAY_V2,
  type ModelGateway,
} from '../../../runtime/mgw/mgw.types'
import { AttemptTokens } from './attempt-tokens'
import { RunnerEndpointsController } from './runner-endpoints.controller'
import './rnr.schema'

// Backend side of RNR: the Attempt token store (D-13.1) and the :3002 runner endpoints. Global.
// - MGW_TOKEN_STORE -> AttemptTokens: MGW wraps the store (grantAttemptToken / verifyScopedToken / revoke*)
//   without importing RNR (FF-10: the only edge is RNR -> MGW).
// - STO's RUNNER_TOKEN_VERIFIER (bundle / transcript / checkpoint uploads) and the runner endpoints both go
//   through MgwService.verifyScopedToken, which revokes once the Attempt or Run ended (FF-22, Q-028).
// VEX binds RUNNER_ATTEMPT_HANDLER.
@Global()
@Module({
  controllers: [RunnerEndpointsController],
  providers: [
    {
      provide: AttemptTokens,
      inject: [PG_POOL],
      useFactory: (pool: Pool) => new AttemptTokens(pool),
    },
    { provide: MGW_TOKEN_STORE, useExisting: AttemptTokens },
    {
      provide: RUNNER_TOKEN_VERIFIER,
      inject: [MODEL_GATEWAY_V2],
      useFactory: (mgw: Pick<ModelGateway, 'verifyScopedToken'>): RunnerTokenVerifier => ({
        verifyScopedToken: async (bearer, scope) => {
          const v = await mgw.verifyScopedToken(bearer, scope)
          return v.ok
            ? {
                attemptId: v.attemptId,
                runId: v.runId,
                ...(v.attribution.ticketId ? { ticketRef: v.attribution.ticketId } : {}),
              }
            : null
        },
      }),
    },
  ],
  exports: [AttemptTokens, MGW_TOKEN_STORE, RUNNER_TOKEN_VERIFIER],
})
export class RnrServerModule {}
