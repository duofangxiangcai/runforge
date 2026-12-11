import { Module, OnApplicationBootstrap } from '@nestjs/common'
import { GovernanceService } from '../core/governance/governance.service'
import { KbModule } from '../core/kb/kb.module'
import { KbWriteModule } from '../core/kb/write/kb-write.module'
import { FreshnessScanDriver } from './freshness-scan.driver'
import { KbEventsController } from './kb-events.controller'
import { KbController } from './kb.controller'
import { KB_WRITE_ACTIONS, KbWriteController } from './kb-write.controller'
import { StoModule } from '../edges/sto/sto.module'
import { HacModule } from '../engine/hac/hac.module'
import { STATION6_DRAFT_ACTIONS, Station6DraftsController } from './station6-drafts.controller'

// The KB BFF app (`apps/kb`, DESIGN-0003) over the shared `core/kb` read contract, plus the routes
// of the write path of `WP-39.6`. It adds the HTTP surface only -- auth + query parsing + 404
// mapping + audited reads -- and delegates every lookup to the exported `KbReadService`.
// `AuthService` + `GovernanceService` come from the global CoreModule.
//
// The write path itself (the gate, its store, the event backstop, station 6's held drafts and the
// freshness scan) is bound in `KbWriteModule` (`core/kb/write/kb-write.module.ts`), which this
// module imports, and which the two other consumers of the gate import as well.
//
// Every write it exposes registers on the bounded-write allow-list in `onApplicationBootstrap`
// (terminal-module pattern). That is not bookkeeping: an action that is not on the list is refused
// by the envelope (the `opts.write` branch of `GovernanceService.govern`), so a missing entry is a
// route that 403s forever.
@Module({
  // StoModule + HacModule: the station-6 held drafts are docs PendingItems acted on through HAC.
  imports: [KbModule, KbWriteModule, StoModule, HacModule],
  // The driver that runs `KbWriteModule`'s freshness scan when `KB_FRESHNESS_SCAN_MINUTES` switches
  // it on.
  providers: [FreshnessScanDriver],
  // The reads, the write routes, and the wiki event receiver. `KbEventsController` was registered
  // nowhere until now, so every delivery from the wiki platform reached a 404 and the backstop of
  // `UC-KNOW-22` never ran.
  controllers: [KbController, KbWriteController, KbEventsController, Station6DraftsController],
})
export class KbApiModule implements OnApplicationBootstrap {
  constructor(private readonly gov: GovernanceService) {}

  async onApplicationBootstrap(): Promise<void> {
    // `kb.refresh` is the manual refresh trigger the reader page owns; the six others are the write
    // path's routes, taken from the constant those routes audit under so the two cannot drift.
    this.gov.registerWrite('kb.refresh', ...Object.values(KB_WRITE_ACTIONS))
    this.gov.registerWrite(
      STATION6_DRAFT_ACTIONS.confirm,
      STATION6_DRAFT_ACTIONS.discard,
      STATION6_DRAFT_ACTIONS.redraft,
    )
  }
}
