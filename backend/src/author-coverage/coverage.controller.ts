import { Controller, Get, Headers, Post, ServiceUnavailableException } from '@nestjs/common'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { CoverageService } from './coverage.service'
import { Access } from '../core/governance/access.decorator'

// The per-author coverage BFF (KPI #13 data). Authenticated + governed like the AI-Ops dashboard.
// GET is role-aware in the service (Admin → org aggregate + all rows; everyone else → only their own
// row, matched by their /settings GitLab token). POST refresh is Admin-only and triggers the host batch.
@Controller('ai-ops/coverage')
export class CoverageController {
  constructor(
    private readonly auth: AuthService,
    private readonly governance: GovernanceService,
    private readonly coverage: CoverageService,
  ) {}

  @Get()
  view(@Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.governance.govern({ identity, action: 'ai_ops.coverage.read' }, async () => {
      const v = await this.coverage.viewFor(identity)
      if (!v) throw new ServiceUnavailableException('coverage snapshot not yet collected')
      return v
    })
  }

  @Access('admin', 'coverage refresh is restricted to the AI-Ops role')
  @Post('refresh')
  refresh(@Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.governance.govern(
      { identity, action: 'ai_ops.coverage.refresh', write: true },
      () => this.coverage.refresh(),
    )
  }
}
