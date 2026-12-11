import {
  Global,
  Inject,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { PURPOSES } from '../../core/ai-provider'
import { parseOptionalMasterKey } from '../../core/crypto/aes-gcm'
import { PG_POOL } from '../../core/db/database.module'
import { SecretStore } from '../../core/secrets/secret-store'
import { errorMessage } from '../../core/util/error-message'
import { LaModule } from '../../engine/la/la.module'
import { LoopAccounting } from '../../engine/la/loop-accounting'
import { EngineShellModule } from '../../engine/shell/engine-shell.module'
import { HltService } from '../../edges/hlt/hlt.service'
import { ExtPortsModule } from '../../edges/ext/ports/ext-ports.module'
import { OUTBOUND_WRAPPER, type OutboundWrapper } from '../../edges/ext/ports/types'
import type { ModelRoutePort } from '../agt/model-route.port'

// AGT's MODEL_ROUTE_PORT, bound by name (AGT -> MGW is the drawn edge; MGW never imports AGT values).
const MODEL_ROUTE_PORT = 'MODEL_ROUTE_PORT'
import { MgwAliasController } from './alias.controller'
import { MgwService, type MgwHealth, type MgwTokens } from './gateway.service'
import { MGW_TOKEN_STORE, MGW_USAGE_READ, MODEL_GATEWAY_V2, MgwRefusalError } from './mgw.types'
import './mgw.schema'
import { DAY_MS } from '../../core/util/duration'
import { parsePositiveEnv } from '../../core/util/env-number'
import type { Queryable } from '../../engine/shell'

// MGW as a Nest module (global): the gateway for JDG/HAC/SAT/VEX/CAP (MODEL_GATEWAY_V2), AGT's
// ModelRoutePort, PH's `usage.read` port and the :3002 alias routes. Tokens: the store bound to
// MGW_TOKEN_STORE (RNR's AttemptTokens, by RnrServerModule); MGW wraps grant/verify/revoke, and RnrServerModule
// binds STO's RUNNER_TOKEN_VERIFIER to MgwService.verifyScopedToken.
// Env: MGW_PSEUDONYM_KEY (64 hex; falls back to CONNECTOR_SECRET_KEY), MGW_SPEND_CEILING_PER_DAY
// (USD, seed of the account row, default 20.00), MGW_SPEND_ZONE (default Europe/Berlin).

const AGT_MAX_OUTPUT_TOKENS = 8192

function routePort(mgw: MgwService): ModelRoutePort {
  return {
    listPurposes: () => mgw.listPurposes(),
    routeIndependent: (a, b, p) => mgw.routeIndependent(a, b, p),
    async call(ctx, req) {
      const a = ctx.attribution
      const r = await mgw.call(
        {
          attribution: {
            ...(a.runId ? { runId: a.runId } : {}),
            ...(a.ticketId ? { ticketId: a.ticketId } : {}),
            agentId: a.agentId ?? 'in-process',
            agentVersion: a.agentVersion ?? 'unversioned',
          },
        },
        {
          purpose: req.purpose,
          model: req.model,
          messages: [
            { role: 'system', content: req.system },
            { role: 'user', content: req.user, untrusted: true },
          ],
          maxOutputTokens: AGT_MAX_OUTPUT_TOKENS,
          deadlineAt: new Date(Date.now() + req.timeoutMs).toISOString(),
        },
      )
      if (!r.ok) throw new MgwRefusalError(r.refusal, r.deterministic, r.usageLogId, r.evidence)
      return { text: r.text }
    },
  }
}

@Global()
@Module({
  imports: [EngineShellModule, LaModule, ExtPortsModule],
  controllers: [MgwAliasController],
  providers: [
    {
      provide: MgwService,
      inject: [
        PG_POOL,
        LoopAccounting,
        SecretStore,
        ConfigService,
        HltService,
        MGW_TOKEN_STORE,
        OUTBOUND_WRAPPER,
      ],
      useFactory: (
        pool: Pool,
        la: LoopAccounting,
        secrets: SecretStore,
        config: ConfigService,
        hlt: HltService,
        tokens: MgwTokens,
        wrapper: OutboundWrapper,
      ) => {
        const log = new Logger('MGW')
        const health: MgwHealth = hlt
        let key =
          parseOptionalMasterKey(config.get<string>('MGW_PSEUDONYM_KEY'), 'MGW_PSEUDONYM_KEY') ??
          parseOptionalMasterKey(config.get<string>('CONNECTOR_SECRET_KEY'), 'CONNECTOR_SECRET_KEY')
        if (!key) {
          // Pseudonyms still apply; only reversal of mappings made before the next restart is lost.
          log.warn(
            'MGW_PSEUDONYM_KEY / CONNECTOR_SECRET_KEY unset: pseudonym key is ephemeral for this process',
          )
          key = randomBytes(32)
        }
        return new MgwService(pool, la, secrets, wrapper, tokens, health, key)
      },
    },
    { provide: MODEL_GATEWAY_V2, useExisting: MgwService },
    { provide: MGW_USAGE_READ, useExisting: MgwService },
    { provide: MODEL_ROUTE_PORT, inject: [MgwService], useFactory: routePort },
  ],
  exports: [MgwService, MODEL_GATEWAY_V2, MGW_USAGE_READ, MODEL_ROUTE_PORT],
})
export class MgwModule implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(MgwModule.name)
  private readonly timers: NodeJS.Timeout[] = []

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly mgw: MgwService,
    private readonly config: ConfigService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await seedConfig(this.pool, {
        // numeric(12,2) stores NaN, and NaN compares above every spend: a bad value would lift the ceiling.
        perDay: parsePositiveEnv(this.config.get<string>('MGW_SPEND_CEILING_PER_DAY'), 20),
        zone: this.config.get<string>('MGW_SPEND_ZONE') ?? 'Europe/Berlin',
      })
      const restored = await this.mgw.restorePermits()
      if (restored) this.log.log(`re-reserved permits for ${restored} live Attempt grants`)
      await this.mgw.deriveAdmission()
    } catch (err) {
      this.log.error(`MGW bootstrap: ${errorMessage(err)}`)
    }
    const every = (ms: number, job: () => Promise<void>, name: string): void => {
      const t = setInterval(
        () => void job().catch((e) => this.log.warn(`${name}: ${errorMessage(e)}`)),
        ms,
      )
      t.unref()
      this.timers.push(t)
    }
    every(60_000, () => this.mgw.deriveAdmission(), 'purpose admission')
    every(DAY_MS, () => this.mgw.dailyJob(), 'daily retention')
  }

  onModuleDestroy(): void {
    for (const t of this.timers) clearInterval(t)
  }
}

/** Seeds purposes (from the registered purpose list) and the account ceiling; Admin edits win. */
export async function seedConfig(
  pool: Queryable,
  ceiling: { perDay: number; zone: string },
): Promise<void> {
  for (const p of PURPOSES) {
    await pool.query(
      `insert into purpose (name, protocol, tools, counts_to_budget) values ($1, $2, $3, $4) on conflict (name) do nothing`,
      [
        p.id,
        p.wire === 'text' ? null : p.wire,
        p.tools,
        p.chargesAttempt === true || p.group === 'review-lanes',
      ],
    )
  }
  await pool.query(
    `insert into spend_ceiling (scope, per_day, zone) values ('account', $1, $2) on conflict (scope) do nothing`,
    [ceiling.perDay, ceiling.zone],
  )
}
