import { Inject, Injectable, Optional } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import type { Pool } from 'pg'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { appRole } from '../core/app-role'
import { PG_POOL } from '../core/db/database.module'
import {
  AiProviderService,
  AiProviderTester,
  MODEL_GATEWAY_ADMIN,
  type GatewayService,
} from '../core/ai-provider'
import { KB_STORE } from '../core/kb/kb.module'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { reloadableStates } from '../core/settings/reloadable'
import { IntegrationSettingsService } from '../integration-settings-api/integration-settings.service'
import { FrappeClientFactory } from '../relay/frappe-client.factory'
import { JiraRestClient } from '../relay/jira/jira-rest-client'
import { readJiraConfigOrNull } from '../relay/jira/jira-config'
import { APPROVAL_IDENTITY } from '../core/identity/approval-identity'
import { SWEEP_IDENTITY } from '../core/identity/sweep-identity'
import {
  cliProbes,
  harnessArtifactsProbe,
  secretsProbe,
  teamsProbe,
} from './config-probes'
import {
  confluenceProbe,
  jiraProbe,
  oidcProbe,
  teiProbes,
  victoriaLogsProbe,
} from './http-probes'
import type { DiagnosticsReport, Probe } from './diagnostics.types'
import {
  connectorProbe,
  erpnextServiceIdentityProbe,
  featuresProbe,
  gatewayProbe,
  kbStoreProbe,
  providerProbes,
} from './service-probes'
import { runProbes } from './run-probes'
import { versionCheck } from './version-probe'

// Runs every probe and returns the report.
@Injectable()
export class DiagnosticsService {
  constructor(
    private readonly gov: GovernanceService,
    private readonly settings: IntegrationSettings,
    private readonly access: ConnectorAccess,
    private readonly integration: IntegrationSettingsService,
    private readonly providers: AiProviderService,
    private readonly providerTester: AiProviderTester,
    @Inject(MODEL_GATEWAY_ADMIN) private readonly gateway: GatewayService,
    @Inject(KB_STORE) private readonly kbStore: unknown,
    private readonly refs: ModuleRef,
    private readonly frappe: FrappeClientFactory,
    @Optional() @Inject(PG_POOL) private readonly pool?: Pool | null,
  ) {}

  run(identity: Identity, frontendCommit?: string): Promise<DiagnosticsReport> {
    return this.gov.govern({ identity, action: 'diagnostics.run', target: 'all' }, async () => ({
      ranAt: new Date().toISOString(),
      role: appRole(),
      backendCommit: process.env.APP_COMMIT || null,
      backendVersion: process.env.APP_VERSION || null,
      checks: await runProbes(this.probes(identity, frontendCommit), this.secrets()),
    }))
  }

  protected probes(identity: Identity, frontendCommit?: string): Probe[] {
    return [
      {
        id: 'version',
        category: 'version',
        label: 'Backend and frontend build',
        run: async () => versionCheck(process.env.APP_COMMIT, frontendCommit),
      },
      {
        id: 'db.app',
        category: 'database',
        label: 'App database schema',
        run: async () => {
          if (!this.pool) return { status: 'not-configured', reason: 'no database pool' }
          const { rows } = await this.pool.query<{ s: string }>('select current_schema() as s')
          const expected = process.env.DB_SCHEMA || 'app'
          if (rows[0]?.s === expected) return { status: 'ok' }
          return {
            status: 'fail',
            reason: `current schema is ${rows[0]?.s}, expected ${expected}`,
            hint: 'Check DB_SCHEMA and the database user search_path.',
          }
        },
      },
      harnessArtifactsProbe(this.settings.env()),
      teamsProbe(this.settings.env()),
      secretsProbe(this.settings.env()),
      ...cliProbes(this.settings.env()),
      oidcProbe(this.settings.env()),
      ...teiProbes(this.settings.env()),
      victoriaLogsProbe(this.settings.env()),
      confluenceProbe(this.settings.env()),
      this.jira(identity),
      connectorProbe('gitlab', (g) => this.integration.runConnectionTest(g)),
      connectorProbe(
        'erpnext',
        (g) => this.integration.runConnectionTest(g),
        () =>
          ['ERPNEXT_BASE_URL', 'KB_ERPNEXT_BASE_URL', 'ERPNEXT_API_KEY', 'KB_ERPNEXT_API_KEY'].some(
            (k) => !!this.settings.env()[k]?.trim(),
          ),
      ),
      erpnextServiceIdentityProbe(
        SWEEP_IDENTITY,
        'every sweep pass skips, so no ticket is taken in or advanced',
        () => this.frappe.configured,
        (i) => this.frappe.resolve(i),
      ),
      erpnextServiceIdentityProbe(
        APPROVAL_IDENTITY,
        'the approval station retries every tick without resolving an approver',
        () => this.frappe.configured,
        (i) => this.frappe.resolve(i),
      ),
      kbStoreProbe(this.kbStore),
      providerProbes(
        () => this.providers.list(),
        (id) => this.providerTester.test(id),
      ),
      gatewayProbe(() => this.gateway.state()),
      featuresProbe(() => reloadableStates(this.settings)),
    ]
  }

  // Harness and workflow providers are looked up at run time, not imported, like K8S_API above.
  private lookup<T>(token: unknown): T | null {
    try {
      return this.refs.get<T>(token as never, { strict: false })
    } catch {
      return null
    }
  }

  // `myself` is non-null only when the Admin has a usable stored Jira token (else the probe warns).
  protected jira(identity: Identity): Probe {
    const env = this.settings.env()
    const cfg = readJiraConfigOrNull(env)
    return {
      id: 'jira',
      category: 'source',
      label: 'Jira',
      run: async (signal) => {
        // One credential lookup: it may stamp an origin onto a legacy row, so it is not repeated.
        const header = cfg ? await this.access.jiraAuthHeader(identity.username) : null
        const myself =
          cfg && header
            ? async () => {
                const user = await new JiraRestClient(cfg.baseUrl, header).myself()
                return user.displayName ?? user.accountId
              }
            : null
        return jiraProbe(env, myself).run(signal)
      },
    }
  }

  protected secrets(): (string | undefined)[] {
    const env = this.settings.env()
    return [
      ...this.settings.seenSecrets(),
      env.HARNESS_ARTIFACT_SECRET,
      env.HARNESS_CONFIG_GITLAB_TOKEN,
      env.HARNESS_CONFIG_GITLAB_WRITE_TOKEN,
      env.CONNECTOR_SECRET_KEY,
      env.KB_WRITE_GRANT_SECRET,
      env.KB_WIKI_WEBHOOK_SECRET,
      env.NOTIFICATION_TEAMS_WEBHOOK_URL,
      env.KB_CONFLUENCE_TOKEN,
      env.WORKFLOW_ARGOCD_TOKEN,
      env.OIDC_CLIENT_SECRET,
    ]
  }
}
