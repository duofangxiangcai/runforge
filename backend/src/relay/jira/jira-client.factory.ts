import { BadRequestException, Inject, Injectable } from '@nestjs/common'
import { ConnectorAccess } from '../../connector-credentials/connector-access.service'
import type { Identity } from '../../core/governance/identity'
import { JIRA_CONFIG, type JiraConfig } from './jira-config'
import { JiraRestClient } from './jira-rest-client'

// The `code` of the refusal for a user who has stored no Jira credential, so a page can tell that one
// cause (fixed in Settings) from any other 400.
export const JIRA_CREDENTIAL_MISSING_CODE = 'jira-credential-missing'

// Builds a Jira client bound to the *acting user's* credential (email + API token), resolved
// server-side through ConnectorAccess. Same shape as FrappeClientFactory.
@Injectable()
export class JiraClientFactory {
  constructor(
    private readonly credentials: ConnectorAccess,
    @Inject(JIRA_CONFIG) private readonly config: JiraConfig | null,
  ) {}

  async forIdentity(identity: Identity): Promise<JiraRestClient> {
    if (!this.config) {
      throw new BadRequestException('Jira is not configured (JIRA_BASE_URL, JIRA_PROJECT_KEYS)')
    }
    const authHeader = await this.credentials.jiraAuthHeader(identity.username)
    if (!authHeader) {
      throw new BadRequestException({
        statusCode: 400,
        message: 'No Jira credential configured: set it in Settings',
        error: 'Bad Request',
        code: JIRA_CREDENTIAL_MISSING_CODE,
      })
    }
    return new JiraRestClient(this.config.baseUrl, authHeader)
  }
}
