import type { FactoryProvider } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { ClarifyService } from '../core/text-clarify/clarify.service'
import { GovernanceService } from '../core/governance/governance.service'
import { TextGenerationService } from '../core/textgen/textgen.service'
import { DescriptionDigestService } from './description-digest.service'
import { FormSuggestionService } from './form-suggestion.service'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { InMemoryConnectorCredentialStore } from '../connector-credentials/connector-credential'
import { IntegrationSettings } from '../core/settings/integration-settings'
import type { SettingKey } from '../core/settings/integration-settings.catalogue'
import { isLive, reloadableState } from '../core/settings/reloadable'
import { JIRA_CONFIG, isJiraTicketId, type JiraConfig } from './jira/jira-config'
import { ERPNEXT_GLOBAL_AUTH, FrappeClientFactory } from './frappe-client.factory'
import { JiraRelayService } from './jira/jira-relay.service'
import { RelayService } from './relay.service'
import { TextTranslationService } from './text-translation.service'
import { TitleTranslationService } from './title-translation.service'
import { InternalRelayService } from './internal/internal-relay.service'
import { RelayModule } from './relay.module'
import { ERPNEXT_TIME_ZONE } from './ticket-time'

// The internal source's wiring, read off the module's own provider list: no DI graph or database.
function factory(token: unknown): FactoryProvider['useFactory'] {
  const providers = Reflect.getMetadata('providers', RelayModule) as Array<Partial<FactoryProvider>>
  const found = providers.find((p) => p.provide === token)
  if (!found?.useFactory) throw new Error(`no factory provider for ${String(token)}`)
  return found.useFactory
}

const row = (key: SettingKey, value: string) => ({
  key,
  value,
  updatedAt: '2026-10-23T00:00:00Z',
  updatedBy: 'admin',
})

describe('RelayModule ticket source wiring', () => {
  const internal = (settings: IntegrationSettings) =>
    factory(InternalRelayService)(settings, {}, {}, {}, {}) as InternalRelayService

  it('reads the internal switch from INTERNAL_TICKETS_ENABLED', () => {
    expect(
      reloadableState(internal(new IntegrationSettings([], { INTERNAL_TICKETS_ENABLED: 'true' })))
        ?.variant,
    ).toBe('real')
    const off = reloadableState(
      internal(new IntegrationSettings([], { INTERNAL_TICKETS_ENABLED: '1' })),
    )
    expect(off?.variant).toBe('unavailable')
    expect(off?.reason).toMatch(/INTERNAL_TICKETS_ENABLED/)
  })

  it('switches the internal source on from a settings row, without a restart', () => {
    const settings = new IntegrationSettings([], {})
    const svc = internal(settings)
    expect(isLive(svc)).toBe(false)
    settings.apply(row('INTERNAL_TICKETS_ENABLED', 'true'))
    expect(isLive(svc)).toBe(true)
    settings.apply(row('INTERNAL_TICKETS_ENABLED', 'false'))
    expect(isLive(svc)).toBe(false)
  })

  it('switches Jira on from settings rows, and the config follows', () => {
    const settings = new IntegrationSettings([], {})
    const jira = factory(JiraRelayService)(settings, {}, {}, {}) as JiraRelayService
    const cfg = factory(JIRA_CONFIG)(settings) as JiraConfig
    expect(isLive(jira)).toBe(false)
    expect(isJiraTicketId(cfg, 'WB-1')).toBe(false)
    settings.apply(row('JIRA_BASE_URL', 'https://jira.example'))
    settings.apply(row('JIRA_PROJECT_KEYS', 'wb'))
    expect(isLive(jira)).toBe(true)
    expect(isJiraTicketId(cfg, 'WB-1')).toBe(true)
  })

  // Review focus 4: a Jira key equal to the internal prefix never becomes a Jira config.
  it('keeps Jira off, naming the clash, when a project key is the internal prefix', () => {
    const settings = new IntegrationSettings([], {
      JIRA_BASE_URL: 'https://jira.example',
      JIRA_PROJECT_KEYS: 'WB,AIWB',
    })
    const cfg = factory(JIRA_CONFIG)(settings) as JiraConfig
    expect(reloadableState(cfg)?.reason).toMatch(/AIWB/)
    expect(isJiraTicketId(cfg, 'WB-1')).toBe(false)
  })

  it('hands the ERPNext time zone to the Frappe client factory', () => {
    const providers = Reflect.getMetadata('providers', RelayModule) as Array<
      Partial<FactoryProvider>
    >
    const frappe = providers.find((p) => p.provide === FrappeClientFactory)!
    const at = frappe.inject!.indexOf(ERPNEXT_TIME_ZONE)
    expect(at).toBeGreaterThanOrEqual(0)
    const args: unknown[] = [{}, 'https://erp.example', 'UTC']
    args[at] = 'America/New_York'
    expect((frappe.useFactory!(...args) as FrappeClientFactory).timeZone).toBe('America/New_York')
  })

  it('hands the global ERPNext key from the integration settings to the Frappe client factory', async () => {
    const providers = Reflect.getMetadata('providers', RelayModule) as Array<
      Partial<FactoryProvider>
    >
    const frappe = providers.find((p) => p.provide === FrappeClientFactory)!
    const at = frappe.inject!.indexOf(ERPNEXT_GLOBAL_AUTH)
    expect(at).toBeGreaterThanOrEqual(0)
    const settings = new IntegrationSettings([], {
      ERPNEXT_API_KEY: 'GK',
      ERPNEXT_API_SECRET: 'GS',
    })
    const global = factory(ERPNEXT_GLOBAL_AUTH)(settings) as () => string | null
    expect(global()).toBe('token GK:GS')
    const args: unknown[] = [
      new ConnectorAccess(new InMemoryConnectorCredentialStore()),
      () => 'https://erp.example',
      'UTC',
    ]
    args[at] = global
    const client = await (frappe.useFactory!(...args) as FrappeClientFactory).forIdentity({
      username: 'wang',
      role: 'CN Developer',
      side: 'CN',
    })
    expect(client.sharedCredential).toBe(true)
  })

  it('fails startup naming an invalid ERPNEXT_TIME_ZONE, and defaults to Europe/Berlin', () => {
    const before = process.env.ERPNEXT_TIME_ZONE
    try {
      delete process.env.ERPNEXT_TIME_ZONE
      expect(factory(ERPNEXT_TIME_ZONE)()).toBe('Europe/Berlin')
      process.env.ERPNEXT_TIME_ZONE = 'Nowhere/Land'
      expect(() => factory(ERPNEXT_TIME_ZONE)()).toThrow(/Nowhere\/Land/)
    } finally {
      if (before === undefined) delete process.env.ERPNEXT_TIME_ZONE
      else process.env.ERPNEXT_TIME_ZONE = before
    }
  })
})

// Resolved through Nest DI, not `new`: a `T | null` constructor parameter carries no usable design
// type, so only a real injector shows whether the bound source services reach RelayService.
describe('RelayService source injection', () => {
  async function relayWith(extra: Array<{ provide: unknown; useValue: unknown }>) {
    const plain = [
      GovernanceService,
      TitleTranslationService,
      FormSuggestionService,
      ClarifyService,
      TextGenerationService,
      TextTranslationService,
      DescriptionDigestService,
    ].map((provide) => ({ provide, useValue: {} }))
    const mod = await Test.createTestingModule({
      providers: [
        RelayService,
        { provide: FrappeClientFactory, useValue: { configured: false } },
        ...plain,
        ...(extra as Array<{ provide: never; useValue: unknown }>),
      ],
    }).compile()
    return mod.get(RelayService)
  }

  const bound = { setOnWrite: () => undefined }

  it('receives the Jira and internal services when they are bound', async () => {
    const relay = await relayWith([
      { provide: JiraRelayService, useValue: bound },
      { provide: InternalRelayService, useValue: bound },
    ])
    expect(relay.sources()).toEqual(['jira', 'internal'])
  })

  it('serves neither when neither is bound', async () => {
    expect((await relayWith([])).sources()).toEqual([])
  })
})
