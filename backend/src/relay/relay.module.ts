import { Module, OnApplicationBootstrap } from '@nestjs/common'
import type { Pool } from 'pg'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { ConnectorCredentialsModule } from '../connector-credentials/connector-credentials.module'
import { IntegrationSettings } from '../core/settings/integration-settings'
import type { SettingKey } from '../core/settings/integration-settings.catalogue'
import { reloadable, unavailableInstance, type Built } from '../core/settings/reloadable'
import { TextClarifyModule } from '../core/text-clarify/text-clarify.module'
import { GovernanceService } from '../core/governance/governance.service'
import { TextGenModule } from '../core/textgen/textgen.module'
import { FormSuggestionService } from './form-suggestion.service'
import {
  ERPNEXT_BASE_URL,
  ERPNEXT_GLOBAL_AUTH,
  FrappeClientFactory,
  globalErpnextAuthHeader,
} from './frappe-client.factory'
import { ERPNEXT_TIME_ZONE, readErpnextTimeZone } from './ticket-time'
import { RelayController } from './relay.controller'
import { RelayService } from './relay.service'
import { GitLabProjectsService } from './gitlab-projects.service'
import { RelayTextTranslationStore } from './relay-text-translation.store'
import { RelayTitleTranslationStore } from './relay-title-translation.store'
import { DescriptionDigestService } from './description-digest.service'
import { TextTranslationService } from './text-translation.service'
import { TitleTranslationService } from './title-translation.service'
import { JIRA_CONFIG, readJiraConfig, type JiraConfig } from './jira/jira-config'
import { TICKET_LINK, ticketLinkFor } from './ticket-url'
import { JiraClientFactory } from './jira/jira-client.factory'
import { JiraRelayService } from './jira/jira-relay.service'
import { AuthAccountStore } from '../core/governance/auth-account.store'
import { PG_POOL } from '../core/db/database.module'
import { internalTicketsEnabled } from './internal/internal-config'
import { InternalTicketStore } from './internal/internal-ticket.store'
import { InternalRelayService } from './internal/internal-relay.service'
import { ProjectsModule } from '../projects/projects.module'
import { ProjectRepositorySetStore } from '../projects/project-repository-set.store'
import { TICKET_PROJECT_CATALOG } from './ticket-routing'
import { ticketProjectCatalog } from './ticket-project-catalog'

const JIRA_KEYS: SettingKey[] = [
  'JIRA_BASE_URL',
  'JIRA_PROJECT_KEYS',
  'JIRA_FIELD_REPO',
  'JIRA_FIELD_PROJECT',
  'JIRA_FIELD_LINE',
  'JIRA_FIELD_REQUIREMENT_REF',
  'JIRA_FIELD_DIRECTION',
]
const JIRA_UNSET = 'JIRA_BASE_URL or JIRA_PROJECT_KEYS is not set'
// The config while Jira is off: no project key, so no ticket id is read as Jira's.
const JIRA_OFF: JiraConfig = Object.freeze({
  baseUrl: '',
  projectKeys: [],
  defaultProject: '',
  fields: { repo: '', requirementRef: '', direction: '', project: '', line: '' },
})
const off = <T extends object>(label: string, reason: string): Built<T> => ({
  instance: unavailableInstance<T>(label, reason),
  variant: 'unavailable',
  reason,
})

// The /api/relay BFF (Stage 2A): serves /tickets from real Helpdesk HD Ticket per logged-in user,
// with display-only AI trilingual titles (never written back to ERPNext). Security-sensitive: not
// `ai-auto`.
@Module({
  // ProjectsModule for the workbench projects a ticket may name (design record 2026-11-04, §5.1).
  imports: [ConnectorCredentialsModule, TextGenModule, TextClarifyModule, ProjectsModule],
  controllers: [RelayController],
  providers: [
    RelayService,
    FormSuggestionService,
    RelayTitleTranslationStore,
    TitleTranslationService,
    RelayTextTranslationStore,
    TextTranslationService,
    DescriptionDigestService,
    // The workbench projects a ticket may name, for the routing checks and the form's picker.
    {
      provide: TICKET_PROJECT_CATALOG,
      inject: [ProjectRepositorySetStore],
      useFactory: (store: ProjectRepositorySetStore) => ticketProjectCatalog(store),
    },
    {
      // Always an instance. Without a GitLab read credential its `search` answers
      // `{ configured: false }` (read per call from the integration settings), and the form then
      // falls back to a plain text box rather than showing an empty dropdown that reads as "your
      // group has no projects".
      provide: GitLabProjectsService,
      inject: [IntegrationSettings],
      useFactory: (settings: IntegrationSettings) => new GitLabProjectsService(settings),
    },
    {
      provide: ERPNEXT_BASE_URL,
      inject: [IntegrationSettings],
      useFactory: (settings: IntegrationSettings) => () => settings.get('ERPNEXT_BASE_URL') ?? '',
    },
    // The deployment's own ERPNext key, for users who have stored no credential of their own.
    {
      provide: ERPNEXT_GLOBAL_AUTH,
      inject: [IntegrationSettings],
      useFactory: globalErpnextAuthHeader,
    },
    // An unknown zone name fails startup here, naming it.
    { provide: ERPNEXT_TIME_ZONE, useFactory: () => readErpnextTimeZone(process.env) },
    {
      provide: FrappeClientFactory,
      inject: [ConnectorAccess, ERPNEXT_BASE_URL, ERPNEXT_TIME_ZONE, ERPNEXT_GLOBAL_AUTH],
      useFactory: (
        access: ConnectorAccess,
        baseUrl: () => string,
        timeZone: string,
        globalAuth: () => string | null,
      ) => new FrappeClientFactory(access, baseUrl, timeZone, globalAuth),
    },
    // Jira is the second ticket source, and optional: with JIRA_BASE_URL or JIRA_PROJECT_KEYS unset
    // it is unavailable and RelayService serves ERPNext alone. Reloadable on the ticket settings, so
    // the settings page switches it without a restart. The config itself is exported for the
    // adapters that tell a Jira id from an ERPNext one; off, it holds no project key.
    {
      provide: JIRA_CONFIG,
      inject: [IntegrationSettings],
      useFactory: (settings: IntegrationSettings) =>
        reloadable<JiraConfig>({
          settings,
          keys: JIRA_KEYS,
          label: 'Jira configuration',
          listed: false,
          build: (env) => {
            const cfg = readJiraConfig(env)
            return cfg
              ? { instance: cfg, variant: 'real' }
              : { instance: JIRA_OFF, variant: 'unavailable', reason: JIRA_UNSET }
          },
          fallback: (reason) => ({ instance: JIRA_OFF, variant: 'unavailable', reason }),
        }),
    },
    // Where a ticket opens in its own tracker, for the ticket page's link (relay.controller.ts).
    {
      provide: TICKET_LINK,
      inject: [ERPNEXT_BASE_URL, JIRA_CONFIG],
      useFactory: ticketLinkFor,
    },
    {
      provide: JiraRelayService,
      inject: [IntegrationSettings, ConnectorAccess, GovernanceService, TitleTranslationService],
      useFactory: (
        settings: IntegrationSettings,
        access: ConnectorAccess,
        gov: GovernanceService,
        titles: TitleTranslationService,
      ) =>
        reloadable<JiraRelayService>({
          settings,
          keys: JIRA_KEYS,
          label: 'Jira ticket source',
          build: (env) => {
            const cfg = readJiraConfig(env)
            return cfg
              ? {
                  instance: new JiraRelayService(
                    new JiraClientFactory(access, cfg),
                    gov,
                    titles,
                    cfg,
                  ),
                  variant: 'real',
                }
              : off('Jira ticket source', JIRA_UNSET)
          },
          fallback: (reason) => off('Jira ticket source', reason),
        }),
    },
    // The built-in engine is the third source, on only with INTERNAL_TICKETS_ENABLED=true. Off, no
    // tables are touched (the store creates them on first use), and RelayService answers `AIWB-` ids
    // with a 404. A Jira key equal to the internal prefix never reaches a Jira config.
    {
      provide: InternalRelayService,
      inject: [
        IntegrationSettings,
        PG_POOL,
        AuthAccountStore,
        GovernanceService,
        TitleTranslationService,
      ],
      useFactory: (
        settings: IntegrationSettings,
        pool: Pool,
        accounts: AuthAccountStore,
        gov: GovernanceService,
        titles: TitleTranslationService,
      ) =>
        reloadable<InternalRelayService>({
          settings,
          keys: ['INTERNAL_TICKETS_ENABLED'],
          label: 'Built-in tickets',
          build: (env) =>
            internalTicketsEnabled(env)
              ? {
                  instance: new InternalRelayService(
                    new InternalTicketStore(pool),
                    accounts,
                    gov,
                    titles,
                  ),
                  variant: 'real',
                }
              : off('Built-in tickets', 'INTERNAL_TICKETS_ENABLED is not true'),
          fallback: (reason) => off('Built-in tickets', reason),
        }),
    },
  ],
  // `FrappeClientFactory` is exported for DiagnosticsModule's ERPNext probes (diagnostics.module.ts),
  // so they reach ERPNext through the same client, deployment and credential custody as the relay
  // instead of building a second one over `ConnectorAccess` + `ERPNEXT_BASE_URL`.
  exports: [RelayService, FrappeClientFactory, JIRA_CONFIG],
})
export class RelayModule implements OnApplicationBootstrap {
  constructor(private readonly gov: GovernanceService) {}

  onApplicationBootstrap(): void {
    this.gov.registerWrite(
      'relay.ticket.create',
      'relay.ticket.update',
      'relay.ticket.transition',
      // Setting a status by name — the action-free successor to `relay.ticket.transition`. Its own
      // audited write, because who moved a ticket and to what is exactly what the trail is for.
      'relay.ticket.status',
      'relay.thread.post',
      // Files hang off the comment they were posted with, so attaching one is its own write.
      'relay.thread.attach',
      // Uploading an attachment is its own write, audited per file rather than folded into the
      // create record — a file leaving a workstation for ERPNext deserves its own trail.
      'relay.ticket.attach',
      // Assignment puts work on a named person's queue in ERPNext. That is a write with a subject, so
      // it gets its own record inside the create rather than disappearing into it.
      'relay.ticket.assign',
    )
  }
}
