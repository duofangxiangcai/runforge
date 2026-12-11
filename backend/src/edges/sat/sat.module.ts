import { Inject, Module, Optional, type OnApplicationBootstrap } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { KbWriteModule } from '../../core/kb/write/kb-write.module'
import { WikiEventService } from '../../core/kb/write/wiki-event.service'
import { DrainLoops } from '../../engine/shell'
import { MODEL_GATEWAY_V2, type ModelGateway } from '../../runtime/mgw/mgw.types'
import { GateRunner } from '../../visit/jdg/gate-runner'
import { PluginHost } from '../../visit/ph'
import { ExtPortsModule } from '../ext/ports/ext-ports.module'
import { GIT_HOST_PORT, type GitHostPort } from '../ext/ports/gitlab/git-host.port'
import { TICKET_PORT, type TicketPort } from '../ext/ports/ticket/ticket.port'
import { readWikiConfig, WIKI_PORT, type WikiPort } from '../ext/ports/wiki/wiki.port'
import { HltService } from '../hlt/hlt.service'
import { ArtifactStore } from '../sto/artifact.store'
import { LedgerStore } from '../sto/ledger.store'
import { StoModule } from '../sto/sto.module'
import { AdvisorService } from './advisor.service'
import { DocSessionService } from './doc-session.service'
import { MrReviewService } from './mr-review.service'
import { RecordingService } from './recording.service'
import { SatController } from './sat.controller'
import { SatInbox } from './sat-inbox'
import { SAT_ADVISOR, SAT_SWITCHES, satConfigFromEnv } from './sat.types'
import { SatSwitches, SourceHealth } from './switches.service'
import { WikiObserver } from './wiki-observer.service'
import './sat.schema'

// SAT (SAT.md): advisors, AI MR review, wiki observer, doc sessions, Run recordings. Each behind its
// own kill switch (sat_switch) and shed with the satellites; none holds a Run write API (FF-10: SAT
// may call AGT, JDG, CAP, PH, MGW, STO, PORTS, HLT only). Loops are liveness:false (a stall alerts,
// never fails /livez). SAT_DISABLED=true starts no loop (the routes still answer).
const cfg = satConfigFromEnv(process.env)

@Module({
  imports: [ExtPortsModule, StoModule, KbWriteModule],
  controllers: [SatController],
  providers: [
    {
      provide: SatSwitches,
      inject: [PG_POOL],
      useFactory: (pool: Pool) => new SatSwitches(pool, cfg),
    },
    {
      provide: SourceHealth,
      inject: [HltService],
      useFactory: (hlt: HltService) => new SourceHealth(hlt, cfg.sourceFailuresToAlert),
    },
    {
      provide: AdvisorService,
      inject: [
        PG_POOL,
        SatSwitches,
        SourceHealth,
        { token: MODEL_GATEWAY_V2, optional: true },
        TICKET_PORT,
        WIKI_PORT,
      ],
      useFactory: (
        pool: Pool,
        sw: SatSwitches,
        src: SourceHealth,
        gw: ModelGateway | undefined,
        t: TicketPort,
        w: WikiPort,
      ) => new AdvisorService(pool, sw, src, gw ?? null, t, w, cfg.advisor),
    },
    {
      provide: MrReviewService,
      inject: [
        PG_POOL,
        SatSwitches,
        SourceHealth,
        { token: MODEL_GATEWAY_V2, optional: true },
        GIT_HOST_PORT,
      ],
      useFactory: (
        pool: Pool,
        sw: SatSwitches,
        src: SourceHealth,
        gw: ModelGateway | undefined,
        git: GitHostPort,
      ) => new MrReviewService(pool, sw, src, gw ?? null, git, cfg.mrReview),
    },
    {
      provide: WikiObserver,
      inject: [
        PG_POOL,
        SatSwitches,
        SourceHealth,
        WIKI_PORT,
        { token: WikiEventService, optional: true },
      ],
      useFactory: (
        pool: Pool,
        sw: SatSwitches,
        src: SourceHealth,
        w: WikiPort,
        ev: WikiEventService | undefined,
      ) =>
        new WikiObserver(
          pool,
          sw,
          src,
          w,
          ev ? async (wiki, page) => void (await ev.handle({ wiki, page, kind: 'update' })) : null,
        ),
    },
    {
      provide: DocSessionService,
      inject: [
        PG_POOL,
        SatSwitches,
        { token: MODEL_GATEWAY_V2, optional: true },
        WIKI_PORT,
        { token: GateRunner, optional: true },
        { token: PluginHost, optional: true },
        LedgerStore,
      ],
      useFactory: (
        pool: Pool,
        sw: SatSwitches,
        gw: ModelGateway | undefined,
        w: WikiPort,
        jdg: GateRunner | undefined,
        ph: PluginHost | undefined,
        l: LedgerStore,
      ) => new DocSessionService(pool, sw, gw ?? null, w, jdg ?? null, ph ?? null, l, cfg),
    },
    {
      provide: RecordingService,
      inject: [PG_POOL, SatSwitches, ArtifactStore],
      useFactory: (pool: Pool, sw: SatSwitches, a: ArtifactStore) =>
        new RecordingService(pool, sw, a),
    },
    {
      provide: SatInbox,
      inject: [PG_POOL, SatSwitches, MrReviewService, WikiObserver],
      useFactory: (pool: Pool, sw: SatSwitches, mr: MrReviewService, w: WikiObserver) =>
        new SatInbox(pool, sw, mr, w, readWikiConfig(process.env)?.wikis ?? []),
    },
    { provide: SAT_SWITCHES, useExisting: SatSwitches },
    { provide: SAT_ADVISOR, useExisting: AdvisorService },
  ],
  exports: [SAT_SWITCHES, SAT_ADVISOR, SatSwitches, AdvisorService],
})
export class SatModule implements OnApplicationBootstrap {
  private lastFreshnessDay = ''

  constructor(
    private readonly loops: DrainLoops,
    private readonly switches: SatSwitches,
    private readonly advisor: AdvisorService,
    private readonly mr: MrReviewService,
    private readonly wiki: WikiObserver,
    private readonly docs: DocSessionService,
    private readonly inbox: SatInbox,
    @Optional() @Inject(PG_POOL) private readonly pool?: Pool,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.pool || process.env.SAT_DISABLED === 'true') return
    await this.switches.refresh()
    await this.advisor.recover()
    await this.docs.recover()
    const once = (fn: () => Promise<unknown>) => async () => (await fn(), 0)
    await this.loops.start({
      name: 'sat.shed',
      intervalS: Math.max(5, cfg.switchRefreshS),
      liveness: false,
      step: once(() => this.switches.evaluateShed()),
    })
    await this.loops.start({
      name: 'sat.advisor',
      intervalS: 10,
      liveness: false,
      step: () => this.advisor.step(),
      maxStepsPerTick: 5,
    })
    await this.loops.start({
      name: 'sat.doc-session',
      intervalS: 10,
      liveness: false,
      step: () => this.docs.step(),
      maxStepsPerTick: 5,
    })
    await this.loops.start({
      name: 'sat.redraft',
      intervalS: 60,
      liveness: false,
      step: once(() => this.docs.redraftTick()),
    })
    await this.loops.start({
      name: 'sat.inbox',
      intervalS: 15,
      liveness: false,
      step: () => this.inbox.step(),
      maxStepsPerTick: 10,
    })
    await this.loops.start({
      name: 'sat.mr-review.sweep',
      intervalS: Math.max(60, cfg.mrReview.pollS),
      liveness: false,
      step: once(() => this.mr.sweep()),
    })
    await this.loops.start({
      name: 'sat.wiki-freshness',
      intervalS: 600,
      liveness: false,
      step: once(async () => {
        const now = new Date()
        const day = now.toISOString().slice(0, 10)
        if (now.getUTCHours() < cfg.wikiObserver.freshnessHourUtc || day === this.lastFreshnessDay)
          return
        this.lastFreshnessDay = day
        await this.wiki.freshnessScan()
      }),
    })
  }
}
