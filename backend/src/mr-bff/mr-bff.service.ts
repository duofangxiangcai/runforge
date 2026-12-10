import { BadRequestException, Injectable } from '@nestjs/common'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import { GitLabMrClientFactory } from './gitlab-mr-client'
import type { GitLabMrClient } from './gitlab-mr-client'
import type { MrDetail, MrListResult } from './mr-contract'

// The /api/mr BFF spine. Reads run as the acting user's GitLab PAT (resolved server-side); no token ->
// an empty, unconfigured result (never the shared GITLAB_TOKEN). The one write is the bounded
// `mr.comment`, audited through the governance envelope.
@Injectable()
export class MrBffService {
  constructor(
    private readonly clients: GitLabMrClientFactory,
    private readonly gov: GovernanceService,
  ) {}

  private async require(identity: Identity): Promise<GitLabMrClient> {
    const client = await this.clients.forIdentity(identity)
    if (!client) {
      throw new BadRequestException('No GitLab credential configured — set it in Settings')
    }
    return client
  }

  async list(identity: Identity): Promise<MrListResult> {
    const client = await this.clients.forIdentity(identity)
    if (!client) return { configured: false, items: [] }
    return this.gov.govern({ identity, action: 'mr.list', target: 'gitlab' }, async () => ({
      configured: true,
      items: await client.listMine(),
    }))
  }

  async get(identity: Identity, project: string, iid: string): Promise<MrDetail> {
    const client = await this.require(identity)
    return this.gov.govern({ identity, action: 'mr.get', target: `${project}!${iid}` }, () =>
      client.detail(project, iid),
    )
  }

  async comment(identity: Identity, project: string, iid: string, body: string): Promise<MrDetail> {
    if (!body?.trim()) throw new BadRequestException('A comment body is required')
    const client = await this.require(identity)
    return this.gov.govern(
      { identity, action: 'mr.comment', write: true, target: `${project}!${iid}` },
      () => client.comment(project, iid, body.trim()),
    )
  }
}
