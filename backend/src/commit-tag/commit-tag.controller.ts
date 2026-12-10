import { Controller, Get, Headers, ServiceUnavailableException } from '@nestjs/common'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { CommitTagService } from './commit-tag.service'

// The "Commits with mandatory tag" BFF (KPI #2 data). Authenticated + governed like the rest of the
// AI-Ops dashboard. The view is role-aware in the service: Admin → org aggregate + every author row
// (read with the `.env` PAT); everyone else → only their own row, read with the GitLab token they
// configured in /settings. Read-only — no write/refresh path (the read is live).
@Controller('ai-ops/commit-tag')
export class CommitTagController {
  constructor(
    private readonly auth: AuthService,
    private readonly governance: GovernanceService,
    private readonly commitTag: CommitTagService,
  ) {}

  @Get()
  view(@Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.governance.govern({ identity, action: 'ai_ops.commit_tag.read' }, async () => {
      const v = await this.commitTag.viewFor(identity)
      if (!v) throw new ServiceUnavailableException('commit-tag source not configured')
      return v
    })
  }
}
