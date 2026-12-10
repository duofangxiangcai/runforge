import { Controller, Get, Headers, ServiceUnavailableException } from '@nestjs/common'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { MrCycleTimeService } from './mr-cycle-time.service'

// The "MR cycle-time DE↔CN" BFF (KPI #8 data) — a live **average** merge-time. Authenticated + governed
// like the rest of the AI-Ops dashboard. The view is role-aware in the service: Admin → the whole-group
// average (read with the `.env` PAT, scope=all); everyone else → only their own assigned-MR average,
// read with the GitLab token they configured in /settings. Read-only — the read is live.
@Controller('ai-ops/mr-cycle-time')
export class MrCycleTimeController {
  constructor(
    private readonly auth: AuthService,
    private readonly governance: GovernanceService,
    private readonly mrCycle: MrCycleTimeService,
  ) {}

  @Get()
  view(@Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.governance.govern({ identity, action: 'ai_ops.mr_cycle_time.read' }, async () => {
      const v = await this.mrCycle.viewFor(identity)
      if (!v) throw new ServiceUnavailableException('mr-cycle-time source not configured')
      return v
    })
  }
}
