import {
  Global,
  Inject,
  Module,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Pool } from 'pg'
import { PG_POOL } from '../../../core/db/database.module'
import { IntegrationSettings } from '../../../core/settings/integration-settings'
import { DrainLoops } from '../../../engine/shell'
import { PluginHost } from '../../../visit/ph'
import { HltService } from '../../hlt/hlt.service'
import { ExtPortsModule } from '../ports/ext-ports.module'
import { NOTIFY_PORT, type NotifyPort } from '../ports/notify/notify.port'
import { EXT_EFFECT_CONTEXT, type EffectContextLoader } from '../effectors/effect-context'
import { OUTBOUND_WRAPPER, type OutboundWrapper } from '../ports/types'
import { EffectDrainer } from './effect-drainer'
import { WebhookVerifier, type WebhookSource } from './webhook-verifier'
import './drain.schema'

// EXT.drain (EXT §1 L2 3-4): the outbox drainer, the operator actions HAC calls (D-13.11) and the
// webhook verifier SWP calls (D-13.2). Global so HAC and SWP get the tokens by name, without a code
// edge into DRAIN (FF-10 draws SWP -> PORTS for the verifier and HAC -> DRAIN).

// Webhook secrets: catalogued integration settings (per request, so a change on the settings page
// applies to the next delivery); Jira has no catalogued key yet and reads JIRA_WEBHOOK_SECRET.
const SECRET_KEY = {
  gitlab: 'WORKFLOW_WEBHOOK_SECRET',
  erpnext: 'WORKFLOW_ERPNEXT_WEBHOOK_SECRET',
  kb: 'KB_WIKI_WEBHOOK_SECRET',
} as const

@Global()
@Module({
  imports: [ExtPortsModule],
  providers: [
    {
      provide: WebhookVerifier,
      inject: [IntegrationSettings, ConfigService, { token: HltService, optional: true }],
      useFactory: (settings: IntegrationSettings, config: ConfigService, hlt?: HltService) =>
        new WebhookVerifier(
          (source: WebhookSource) =>
            source === 'jira'
              ? config.get<string>('JIRA_WEBHOOK_SECRET')
              : settings.get(SECRET_KEY[source]),
          hlt ?? null,
        ),
    },
    // SWP's webhook endpoint injects this name (engine/swp/webhook.controller.ts).
    { provide: 'EXT_WEBHOOK_VERIFIER', useExisting: WebhookVerifier },
    {
      provide: EffectDrainer,
      // EXT_EFFECT_CONTEXT by name (EffectorsModule): the Run context loader reads STO's Artifact view,
      // which DRAIN does not import (FF-10).
      inject: [
        PG_POOL,
        PluginHost,
        OUTBOUND_WRAPPER,
        NOTIFY_PORT,
        { token: EXT_EFFECT_CONTEXT, optional: true },
        { token: HltService, optional: true },
        DrainLoops,
      ],
      useFactory: (
        pool: Pool,
        ph: PluginHost,
        wrapper: OutboundWrapper,
        notifyPort: NotifyPort,
        context: EffectContextLoader | undefined,
        hlt: HltService | undefined,
        loops: DrainLoops,
      ) =>
        new EffectDrainer({
          pool,
          ph,
          wrapper,
          notifyPort,
          context: context ?? null,
          hlt: hlt ?? null,
          loops,
        }),
    },
    // HAC's OperatorEffectActions port (engine/hac/hac.ports.ts HAC_OPERATOR_EFFECTS), bound by name so
    // EXT never imports HAC (HAC → EXT.drain is the downward edge).
    {
      provide: 'HAC_OPERATOR_EFFECTS',
      inject: [EffectDrainer],
      useFactory: (d: EffectDrainer) => ({
        retryNow: async (id: number, by: string, expect: string) => {
          if (expect !== 'pending' && expect !== 'confirming')
            return { ok: false, text: `cannot retry a ${expect} execution` }
          const r = await d.retryNow(String(id), by, expect)
          return r === 'ok'
            ? { ok: true }
            : { ok: false, text: 'the execution changed meanwhile (stale)' }
        },
        markResolvedExternally: async (id: number, by: string, note: string) => {
          const r = await d.markResolvedExternally(String(id), by, note)
          return r === 'ok'
            ? { ok: true }
            : { ok: false, text: 'the execution is not open (stale)' }
        },
      }),
    },
  ],
  exports: [WebhookVerifier, 'EXT_WEBHOOK_VERIFIER', EffectDrainer, 'HAC_OPERATOR_EFFECTS'],
})
export class DrainModule implements OnApplicationBootstrap, OnModuleDestroy {
  constructor(
    private readonly drainer: EffectDrainer,
    @Optional() @Inject(PG_POOL) private readonly pool: Pool | null,
    private readonly verifier: WebhookVerifier,
    @Optional() private readonly hlt: HltService | null,
  ) {}

  // Tables exist by now (EngineShellModule.onModuleInit). No database: nothing to drain.
  async onApplicationBootstrap(): Promise<void> {
    // P6: webhook intake counters for /api/metrics (swp_* family; the verifier is SWP's intake guard).
    this.hlt?.registerMetrics('webhook', () =>
      ['# TYPE wb_webhook_rejected_total counter']
        .concat(
          [...this.verifier.rejectedTotal].map(([k, n]) => {
            const [source, ...reason] = k.split(':')
            return `wb_webhook_rejected_total{source="${source}",reason="${reason.join(':')}"} ${n}`
          }),
        )
        .join('\n'),
    )
    if (this.pool) await this.drainer.start()
  }

  async onModuleDestroy(): Promise<void> {
    await this.drainer.stop()
  }
}
