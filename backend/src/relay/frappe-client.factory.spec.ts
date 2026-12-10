import { BadRequestException } from '@nestjs/common'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { InMemoryConnectorCredentialStore } from '../connector-credentials/connector-credential'
import { IntegrationSettings } from '../core/settings/integration-settings'
import type { Identity } from '../core/governance/identity'
import {
  ERPNEXT_CREDENTIAL_MISSING_CODE,
  FrappeClientFactory,
  globalErpnextAuthHeader,
} from './frappe-client.factory'

const WANG: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }
const NOW = '2026-06-10T00:00:00.000Z'

describe('FrappeClientFactory', () => {
  it('builds a client when the user has an ERPNext credential', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'K', apiSecret: 'S' }, NOW)
    const factory = new FrappeClientFactory(
      new ConnectorAccess(store),
      () => 'https://erp.example.com',
    )
    const client = await factory.forIdentity(WANG)
    expect(client).toBeDefined()
    expect(typeof client.getDoc).toBe('function')
  })

  it('rejects when the user has no credential', async () => {
    const factory = new FrappeClientFactory(
      new ConnectorAccess(new InMemoryConnectorCredentialStore()),
      () => 'https://e',
    )
    await expect(factory.forIdentity(WANG)).rejects.toThrow(BadRequestException)
  })

  // The code is what lets a page tell "you have not set up ERPNext" apart from any other 400, and
  // say so instead of "Bad Request".
  it('names the missing credential by a code a client can act on', async () => {
    const factory = new FrappeClientFactory(
      new ConnectorAccess(new InMemoryConnectorCredentialStore()),
      () => 'https://e',
    )
    const refusal = await factory.forIdentity(WANG).catch((e: unknown) => e)
    expect(refusal).toBeInstanceOf(BadRequestException)
    expect((refusal as BadRequestException).getResponse()).toEqual({
      statusCode: 400,
      message: 'No ERPNext credential configured: set it in Settings',
      error: 'Bad Request',
      code: ERPNEXT_CREDENTIAL_MISSING_CODE,
    })
    expect(ERPNEXT_CREDENTIAL_MISSING_CODE).toBe('erpnext-credential-missing')
  })

  it('sends an OAuth grant as a bearer header', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide(
      'wang',
      'erpnext',
      {
        kind: 'oauth',
        accessToken: 'oauth-at',
        refreshToken: 'oauth-rt',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        accountEmail: 'wang@example.com',
        accountId: 'wang@example.com',
      },
      NOW,
    )
    const factory = new FrappeClientFactory(new ConnectorAccess(store), () => 'https://e')
    const client = await factory.forIdentity(WANG)
    expect((client as unknown as { authHeader: string }).authHeader).toBe('Bearer oauth-at')
  })

  // A grant whose refresh was refused is, to the page, the same as no credential at all.
  it('treats a grant that needs a reconnect as a missing credential', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide(
      'wang',
      'erpnext',
      {
        kind: 'oauth',
        accessToken: 'oauth-at',
        refreshToken: 'oauth-rt',
        expiresAt: NOW,
        accountEmail: 'wang@example.com',
        accountId: 'wang@example.com',
        needsReconnect: true,
      },
      NOW,
    )
    const factory = new FrappeClientFactory(new ConnectorAccess(store), () => 'https://e')
    const refusal = await factory.forIdentity(WANG).catch((e: unknown) => e)
    expect((refusal as BadRequestException).getResponse()).toMatchObject({
      code: ERPNEXT_CREDENTIAL_MISSING_CODE,
    })
  })

  it('rejects when no base URL is configured', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'K', apiSecret: 'S' }, NOW)
    const factory = new FrappeClientFactory(new ConnectorAccess(store), () => '')
    await expect(factory.forIdentity(WANG)).rejects.toThrow(BadRequestException)
  })

  it('uses an ERPNEXT_BASE_URL applied after construction', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'K', apiSecret: 'S' }, NOW)
    const settings = new IntegrationSettings([], {})
    const factory = new FrappeClientFactory(
      new ConnectorAccess(store),
      () => settings.get('ERPNEXT_BASE_URL') ?? '',
    )
    await expect(factory.forIdentity(WANG)).rejects.toThrow(BadRequestException)
    settings.apply({
      key: 'ERPNEXT_BASE_URL',
      value: 'https://erp.example.com',
      updatedAt: NOW,
      updatedBy: 'admin',
    })
    await expect(factory.forIdentity(WANG)).resolves.toBeDefined()
  })
})

// A deployment can run on one ERPNext API key of its own, with nobody storing a personal one.
describe('FrappeClientFactory with the global ERPNext key', () => {
  const GLOBAL = () => 'token GK:GS'
  const noCredentials = () => new ConnectorAccess(new InMemoryConnectorCredentialStore())
  const factoryOver = (access: ConnectorAccess, global: () => string | null = GLOBAL) =>
    new FrappeClientFactory(access, () => 'https://erp.example', undefined, global)

  // What ERPNext would receive: the Authorization header of the client's next request.
  let sent: string[] = []
  beforeEach(() => {
    sent = []
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      sent.push(new Headers(init?.headers).get('authorization') ?? '')
      return new Response(JSON.stringify({ message: 'svc@erp.example' }), {
        headers: { 'content-type': 'application/json' },
      })
    })
  })
  afterEach(() => jest.restoreAllMocks())
  const headerOf = async (client: { whoAmI(): Promise<string> }) => {
    await client.whoAmI()
    return sent.at(-1)
  }

  it('serves a user who has stored no credential, marked as shared', async () => {
    const client = await factoryOver(noCredentials()).forIdentity(WANG)
    expect(await headerOf(client)).toBe('token GK:GS')
    expect(client.sharedCredential).toBe(true)
  })

  // A personal credential keeps working as before: ERPNext then attributes the user's writes to them.
  it('steps back for a personal credential, which is not shared', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'K', apiSecret: 'S' }, NOW)
    const client = await factoryOver(new ConnectorAccess(store)).forIdentity(WANG)
    expect(await headerOf(client)).toBe('token K:S')
    expect(client.sharedCredential).toBe(false)
  })

  // A stored credential that stopped working is the person's to repair. Falling back would switch
  // who they are in ERPNext without telling them.
  it('refuses rather than falls back while a stored grant needs a reconnect', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide(
      'wang',
      'erpnext',
      {
        kind: 'oauth',
        accessToken: 'at',
        refreshToken: 'rt',
        expiresAt: NOW,
        accountEmail: 'wang@example.com',
        accountId: 'wang@example.com',
        needsReconnect: true,
      },
      NOW,
    )
    const refusal = await factoryOver(new ConnectorAccess(store))
      .forIdentity(WANG)
      .catch((e: unknown) => e)
    expect((refusal as BadRequestException).getResponse()).toMatchObject({
      code: ERPNEXT_CREDENTIAL_MISSING_CODE,
    })
  })

  it('refuses rather than falls back for a credential issued by another host', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide(
      'wang',
      'erpnext',
      { kind: 'manual', apiKey: 'K', apiSecret: 'S', origin: 'https://old.example' },
      NOW,
    )
    const access = new ConnectorAccess(
      store,
      undefined,
      undefined,
      undefined,
      () => 'https://erp.example',
    )
    const refusal = await factoryOver(access)
      .forIdentity(WANG)
      .catch((e: unknown) => e)
    expect((refusal as BadRequestException).getResponse()).toMatchObject({
      code: ERPNEXT_CREDENTIAL_MISSING_CODE,
    })
  })

  it('still names the missing credential when neither is there', async () => {
    const refusal = await factoryOver(noCredentials(), () => null)
      .forIdentity(WANG)
      .catch((e: unknown) => e)
    expect((refusal as BadRequestException).getResponse()).toMatchObject({
      code: ERPNEXT_CREDENTIAL_MISSING_CODE,
    })
  })

  // One client per global key: who that key is in ERPNext is then asked once, not per comment.
  it('hands everyone the same client while the key and base URL stay', async () => {
    let header = 'token GK:GS'
    const factory = factoryOver(noCredentials(), () => header)
    const first = await factory.forIdentity(WANG)
    const second = await factory.forIdentity({ ...WANG, username: 'li' })
    expect(second).toBe(first)
    await first.whoAmI()
    await second.whoAmI()
    expect(sent).toHaveLength(1)

    header = 'token GK:rotated'
    expect(await factory.forIdentity(WANG)).not.toBe(first)
  })
})

describe('globalErpnextAuthHeader', () => {
  const row = (key: 'ERPNEXT_API_KEY' | 'ERPNEXT_API_SECRET', value: string) => ({
    key,
    value,
    updatedAt: NOW,
    updatedBy: 'admin',
  })

  it('builds the token header from ERPNEXT_API_KEY and ERPNEXT_API_SECRET', () => {
    const settings = new IntegrationSettings([], {
      ERPNEXT_API_KEY: 'GK',
      ERPNEXT_API_SECRET: 'GS',
    })
    expect(globalErpnextAuthHeader(settings)()).toBe('token GK:GS')
  })

  it('is null while either half is unset', () => {
    expect(globalErpnextAuthHeader(new IntegrationSettings([], {}))()).toBeNull()
    expect(
      globalErpnextAuthHeader(new IntegrationSettings([], { ERPNEXT_API_KEY: 'GK' }))(),
    ).toBeNull()
    expect(
      globalErpnextAuthHeader(new IntegrationSettings([], { ERPNEXT_API_SECRET: 'GS' }))(),
    ).toBeNull()
  })

  // Read at every call, so a key rotated on the settings page applies to the next request.
  it('follows a key changed after it was bound', () => {
    const settings = new IntegrationSettings([], {
      ERPNEXT_API_KEY: 'GK',
      ERPNEXT_API_SECRET: 'GS',
    })
    const header = globalErpnextAuthHeader(settings)
    settings.apply(row('ERPNEXT_API_SECRET', 'rotated'))
    expect(header()).toBe('token GK:rotated')
  })
})
