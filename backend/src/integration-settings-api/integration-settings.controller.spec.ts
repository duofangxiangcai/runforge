import { userRef } from '../core/logging/user-ref'
import { BadRequestException, ConflictException, Logger, NotFoundException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import type { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { IntegrationSettings, type SettingRow } from '../core/settings/integration-settings'
import {
  CATALOGUE,
  maskUserinfo,
  type SettingGroup,
  type SettingKey,
} from '../core/settings/integration-settings.catalogue'
import type {
  DecideWrite,
  IntegrationSettingsStore,
  SettingBinding,
  StoredSettings,
} from '../core/settings/integration-settings.store'
import { reloadable } from '../core/settings/reloadable'
import { ConnectorOAuthService } from '../connector-credentials/oauth/connector-oauth.service'
import { OAUTH_CLIENT_PROBE, type OAuthClientProbe } from './connection-tester'
import { IntegrationSettingsApiModule } from './integration-settings-api.module'
import { IntegrationSettingsController } from './integration-settings.controller'
import { IntegrationSettingsService, isConnectorGroup } from './integration-settings.service'

const TOKEN = 'glpat-VERY-SECRET'

const NO_REBIND: DecideWrite = () => ({ rebind: [] })

// The database half of the store in memory: save/remove decide on what it holds (as the store does
// under its write lock), and reload() re-reads what they wrote, as the LISTEN reload does, so the
// service's only apply path is exercised.
class FakeStore {
  readonly rows = new Map<SettingKey, SettingRow>()
  readonly bindings = new Map<SettingKey, string>()
  save = jest.fn(async (r: Omit<SettingRow, 'boundOrigin'>, decide: DecideWrite = NO_REBIND) => {
    const plan = decide(this.current())
    this.rows.set(r.key, {
      ...r,
      ...(plan.boundOrigin ? { boundOrigin: plan.boundOrigin } : {}),
    })
    this.rebind(plan.rebind)
    return plan
  })
  remove = jest.fn(async (k: SettingKey, decide: DecideWrite = NO_REBIND) => {
    const plan = decide(this.current())
    this.rows.delete(k)
    this.bindings.delete(k)
    this.rebind(plan.rebind)
    return plan
  })
  current = (): StoredSettings => ({
    rows: [...this.rows.values()],
    unrestored: [],
    bindings: [...this.bindings].map(([key, origin]) => ({ key, origin })),
  })
  readonly behindKeys = new Set<SettingKey>()
  failReads = 0
  reload = jest.fn(async (s: IntegrationSettings, k: SettingKey) => {
    if (this.failReads > 0) {
      this.failReads--
      this.behindKeys.add(k)
      return false
    }
    this.behindKeys.delete(k)
    const r = this.rows.get(k)
    if (r) s.apply(r)
    else s.remove(k)
    const b = this.bindings.get(k)
    if (b) s.bind(k, b)
    return true
  })
  behind = () => [...this.behindKeys]
  private rebind(rebind: SettingBinding[]): void {
    for (const b of rebind) {
      const r = this.rows.get(b.key)
      if (r) this.rows.set(b.key, { ...r, boundOrigin: b.origin })
      else this.bindings.set(b.key, b.origin)
    }
  }
}

function setup(
  role = 'Admin',
  env: NodeJS.ProcessEnv = {},
  rows: SettingRow[] = [],
  oauth: {
    probe?: OAuthClientProbe
    rejected?: (c: SettingGroup) => boolean
    note?: (c: SettingGroup, ok: boolean) => Promise<void>
  } = {},
) {
  const settings = new IntegrationSettings(rows, env)
  const fake = new FakeStore()
  for (const r of rows) fake.rows.set(r.key, r)
  const store = fake as unknown as IntegrationSettingsStore
  const audit = new AuditStore()
  const gov = new GovernanceService(audit)
  const service = new IntegrationSettingsService(
    settings,
    store,
    gov,
    oauth.probe,
    oauth.rejected || oauth.note
      ? ({
          clientRejected: async (c: SettingGroup) => oauth.rejected?.(c) ?? false,
          noteClientProbe: oauth.note ?? (async () => undefined),
        } as unknown as ConnectorOAuthService)
      : undefined,
  )
  service.onModuleInit()
  const auth = {
    authenticate: () => ({ username: 'alice', role, side: 'DE' }),
  } as unknown as AuthService
  return {
    ctl: new IntegrationSettingsController(auth, service),
    service,
    settings,
    store: fake,
    saved: () => fake.save.mock.calls.map((c) => c[0]),
    audit,
  }
}

describe('IntegrationSettingsController', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => jest.restoreAllMocks())

  it("an unknown key or 'constructor' is a 404", () => {
    const { ctl } = setup()
    expect(() => ctl.save('NOPE', { value: 'v' }, 'Bearer x')).toThrow(NotFoundException)
    expect(() => ctl.reset('constructor', {}, 'Bearer x')).toThrow(NotFoundException)
  })

  describe('the advisors group', () => {
    it('agents is not a connector group: no OAuth flag read, no connection test', async () => {
      expect(isConnectorGroup('agents')).toBe(false)
      expect(isConnectorGroup('tickets')).toBe(false)
      expect(isConnectorGroup('gitlab')).toBe(true)
      const rejected = jest.fn((_c: SettingGroup) => false)
      const { ctl } = setup('Admin', {}, [], { rejected })
      const { groups } = await ctl.list('Bearer x')
      expect(groups.map((g) => g.id)).toEqual(['gitlab', 'erpnext', 'tickets', 'agents'])
      expect(rejected.mock.calls.map((c) => c[0])).toEqual(['gitlab', 'erpnext'])
      expect(() => ctl.test('agents', 'Bearer x')).toThrow(BadRequestException)
    })

    it('lists the master switch and the built capability keys, none of them a secret', async () => {
      const { ctl } = setup()
      const agents = (await ctl.list('Bearer x')).groups[3].settings
      expect(agents.map((v) => v.key)).toContain('ADVISOR_TICKET_INVESTIGATOR_ENABLED')
      expect(agents.map((v) => v.key)).toContain('ADVISOR_CAP_C4')
      expect(agents.some((v) => v.secret)).toBe(false)
    })

    it('a built capability saves true or false only', async () => {
      const { ctl } = setup()
      expect(await ctl.save('ADVISOR_CAP_C4', { value: 'false' }, 'Bearer x')).toMatchObject({
        key: 'ADVISOR_CAP_C4',
        group: 'agents',
        source: 'page',
        value: 'false',
      })
      await expect(ctl.save('ADVISOR_CAP_C4', { value: 'on' }, 'Bearer x')).rejects.toThrow(
        BadRequestException,
      )
    })

    it('a not-built capability cannot be saved on: it is an unknown key', () => {
      const { ctl } = setup()
      expect(() => ctl.save('ADVISOR_CAP_C13', { value: 'true' }, 'Bearer x')).toThrow(
        NotFoundException,
      )
    })
  })

  it('GET never contains a secret value', async () => {
    const { ctl } = setup('Admin', { GITLAB_TOKEN: TOKEN, GITLAB_BASE_URL: 'https://gl.example' })
    const out = await ctl.list('Bearer x')
    const json = JSON.stringify(out)
    expect(json).not.toContain(TOKEN)
    expect(json).toContain('https://gl.example')
    const token = out.groups[0].settings.find((s) => s.key === 'GITLAB_TOKEN')
    expect(token).toMatchObject({ configured: true, source: 'environment', secret: true })
  })

  it('an invalid value is a 400 and nothing is stored', async () => {
    const { ctl, store, settings } = setup()
    await expect(ctl.save('GITLAB_BASE_URL', { value: 'not a url' }, 'Bearer x')).rejects.toThrow(
      BadRequestException,
    )
    expect(() => ctl.save('GITLAB_BASE_URL', {}, 'Bearer x')).toThrow(BadRequestException)
    expect(store.save).not.toHaveBeenCalled()
    expect(settings.source('GITLAB_BASE_URL')).toBe('unset')
  })

  // A credential inside a URL would be shown in clear on the page: it belongs in a token setting.
  it('a URL carrying credentials is a 400 that does not echo the value', async () => {
    const { ctl, store, audit } = setup()
    const cases: [string, string][] = [
      ['GITLAB_BASE_URL', 'https://oauth2:glpat-IN-URL@gl.example'],
      ['ERPNEXT_BASE_URL', 'https://glpat-IN-URL@erp.example'],
      ['HARNESS_REPO_URL_TEMPLATE', 'http://ro:glpat-IN-URL@gl.example/{repo}.git'],
    ]
    for (const [key, value] of cases) {
      const err = (await ctl.save(key, { value }, 'Bearer x').catch((e) => e)) as Error
      expect(err).toBeInstanceOf(BadRequestException)
      expect(err.message).toContain(key)
      expect(JSON.stringify((err as BadRequestException).getResponse())).not.toContain('IN-URL')
    }
    expect(store.save).not.toHaveBeenCalled()
    expect(JSON.stringify(audit.list())).not.toContain('IN-URL')
  })

  it('masks the whole userinfo up to the last @ before the path, not a path @', () => {
    expect(maskUserinfo('https://deploy:p@ss@host/x')).toBe('https://***@host/x')
    expect(maskUserinfo('https://user@x:pass@host/a')).toBe('https://***@host/a')
    expect(maskUserinfo('https://h/grp/@x')).toBe('https://h/grp/@x')
    const probes = ['https://deploy:p@ss@host/x', 'https://user@x:pass@host/a']
    const validate = CATALOGUE.GITLAB_BASE_URL.validate!
    for (const p of probes) {
      const out = validate(p)
      expect(out).toContain('GITLAB_BASE_URL')
      expect(out).not.toMatch(/ss@host|x:pass|deploy/)
    }
  })

  // The page pre-fills the edit field with the masked GET value; saving it back must not store '***@'.
  it('a masked or credential-carrying value on a non-secret key is a 400, nothing stored', async () => {
    const { ctl, store, audit } = setup()
    for (const value of ['https://***@host/x', 'https://u:p@host/x']) {
      const err = (await ctl
        .save('HARNESS_CONFIG_REPO', { value }, 'Bearer x')
        .catch((e) => e)) as Error
      expect(err).toBeInstanceOf(BadRequestException)
      expect(err.message).toContain('HARNESS_CONFIG_REPO')
      const body = JSON.stringify((err as BadRequestException).getResponse())
      expect(body).not.toContain('u:p')
      expect(body).not.toContain('***')
    }
    expect(store.save).not.toHaveBeenCalled()
    expect(JSON.stringify(audit.list())).not.toMatch(/u:p|\*\*\*/)
  })

  it('GET masks the credentials an environment URL carries', async () => {
    const { ctl } = setup('Admin', {
      HARNESS_REPO_URL_TEMPLATE: 'http://ro:glpat-IN-URL@gl.example/{repo}.git',
      MR_REVIEW_OCR_CLONE_BASE_URL: 'https://glpat-IN-URL@gl.example',
    })
    const out = await ctl.list('Bearer x')
    expect(JSON.stringify(out)).not.toContain('IN-URL')
    const view = out.groups[0].settings.find((v) => v.key === 'HARNESS_REPO_URL_TEMPLATE')
    expect(view?.value).toBe('http://***@gl.example/{repo}.git')
  })

  it("save → source 'page' (trimmed, '' skips the validator), reset → 'environment'", async () => {
    const { ctl, saved } = setup('Admin', { GITLAB_BASE_URL: 'https://env.example' })
    const view = await ctl.save('GITLAB_BASE_URL', { value: ' https://page.example ' }, 'Bearer x')
    expect(view).toMatchObject({
      source: 'page',
      value: 'https://page.example',
      updatedBy: 'alice',
    })
    expect(saved()[0].value).toBe('https://page.example')
    expect(await ctl.save('GITLAB_BASE_URL', { value: '' }, 'Bearer x')).toMatchObject({
      source: 'page',
      configured: false,
    })
    expect(await ctl.reset('GITLAB_BASE_URL', {}, 'Bearer x')).toMatchObject({
      source: 'environment',
      value: 'https://env.example',
    })
  })

  it('a committed write whose re-read fails answers the view marked pending, not an error', async () => {
    const { ctl, store } = setup('Admin', { GITLAB_GROUP: 'old' })
    store.failReads = 1
    const view = await ctl.save('GITLAB_GROUP', { value: 'new' }, 'Bearer x')
    expect(view).toMatchObject({ key: 'GITLAB_GROUP', value: 'old', pending: true })
    expect(store.rows.get('GITLAB_GROUP')?.value).toBe('new')
    await ctl.save('GITLAB_GROUP', { value: 'newer' }, 'Bearer x')
    const row = (await ctl.list('Bearer x')).groups[0].settings.find(
      (v) => v.key === 'GITLAB_GROUP',
    )
    expect(row).toMatchObject({ value: 'newer' })
    expect(row).not.toHaveProperty('pending')
  })

  it('the audit row carries the key and not the value', async () => {
    const { ctl, audit } = setup()
    await ctl.save('GITLAB_TOKEN', { value: TOKEN }, 'Bearer x')
    await ctl.reset('GITLAB_TOKEN', {}, 'Bearer x')
    const rows = audit.list()
    expect(rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['integration.setting.write', 'integration.setting.reset']),
    )
    expect(rows.every((r) => r.target === 'GITLAB_TOKEN' && r.outcome === 'ok')).toBe(true)
    expect(JSON.stringify(rows)).not.toContain(TOKEN)
  })

  it('lists a feature under every group whose keys it uses, and the redirect URI', async () => {
    const prev = process.env.OIDC_REDIRECT_URI
    process.env.OIDC_REDIRECT_URI = 'https://wb.example/api/auth/oidc/callback'
    try {
      const { ctl, settings } = setup()
      const keys: SettingKey[] = ['GITLAB_TOKEN', 'KB_ERPNEXT_API_KEY']
      reloadable({
        settings,
        keys,
        label: 'Fake',
        build: () => ({ instance: {}, variant: 'mock', reason: 'no token' }),
        fallback: () => ({ instance: {}, variant: 'unavailable' }),
      })
      const { groups } = await ctl.list('Bearer x')
      expect(groups.map((g) => g.features)).toEqual([
        [{ label: 'Fake', variant: 'mock', reason: 'no token' }],
        [{ label: 'Fake', variant: 'mock', reason: 'no token' }],
        [],
        [],
      ])
      // The ticket sources and the advisors have no OAuth connector.
      expect(groups[2]).toMatchObject({ id: 'tickets', oauthRedirectUri: '' })
      expect(groups[3]).toMatchObject({ id: 'agents', oauthRedirectUri: '' })
      expect(groups[0].oauthRedirectUri).toBe(
        'https://wb.example/api/connectors/oauth/gitlab/callback',
      )
    } finally {
      if (prev === undefined) delete process.env.OIDC_REDIRECT_URI
      else process.env.OIDC_REDIRECT_URI = prev
    }
  })

  it('GET shows an unrestored secret with its reason, unconfigured, and never a value', async () => {
    const { ctl, settings } = setup('Admin', { WORKFLOW_GITLAB_TOKEN: TOKEN })
    settings.markUnrestored('WORKFLOW_GITLAB_TOKEN', 'undecryptable')
    const out = await ctl.list('Bearer x')
    expect(JSON.stringify(out)).not.toContain(TOKEN)
    const view = out.groups[0].settings.find((v) => v.key === 'WORKFLOW_GITLAB_TOKEN')
    expect(view).toMatchObject({
      source: 'unrestored',
      unrestored: 'undecryptable',
      configured: false,
    })
    expect(view).not.toHaveProperty('value')
  })

  describe('tokens bound to the origin they were issued for', () => {
    const env = {
      GITLAB_BASE_URL: 'https://old.example',
      GITLAB_TOKEN: TOKEN,
      KB_GITLAB_TOKEN: 'kb-token',
      WORKFLOW_WEBHOOK_SECRET: 'hook',
    }

    it('a base URL save that moves configured tokens is a 409 naming their labels, nothing stored', async () => {
      const { ctl, store, settings, audit } = setup('Admin', env)
      const err = (await ctl
        .save('GITLAB_BASE_URL', { value: 'https://new.example' }, 'Bearer x')
        .catch((e) => e)) as ConflictException
      expect(err).toBeInstanceOf(ConflictException)
      const body = err.getResponse() as { keys: string[]; settingKeys: string[]; message: string }
      // Webhook secrets are received, not sent: they are not bound and not listed.
      expect(body.keys.sort()).toEqual([
        CATALOGUE.GITLAB_TOKEN.label,
        CATALOGUE.KB_GITLAB_TOKEN.label,
      ])
      expect(body.settingKeys.sort()).toEqual(['GITLAB_TOKEN', 'KB_GITLAB_TOKEN'])
      expect(body.message).toContain('GITLAB_BASE_URL')
      expect(JSON.stringify(body) + JSON.stringify(audit.list())).not.toMatch(/glpat|kb-token/)
      expect(store.rows.size).toBe(0)
      expect(settings.get('GITLAB_BASE_URL')).toBe('https://old.example')
    })

    it('a save on the same origin, or of a token, needs no confirmation', async () => {
      const { ctl, store } = setup('Admin', env)
      await ctl.save('GITLAB_BASE_URL', { value: 'https://old.example/gitlab' }, 'Bearer x')
      await ctl.save('GITLAB_REVIEW_TOKEN', { value: 'review' }, 'Bearer x')
      expect(store.rows.get('GITLAB_REVIEW_TOKEN')?.boundOrigin).toBe('https://old.example')
    })

    it('confirmTokens stores the base URL, rebinds the tokens and audits the rebinding', async () => {
      const { ctl, store, audit } = setup('Admin', env)
      const view = await ctl.save(
        'GITLAB_BASE_URL',
        { value: 'https://new.example', confirmTokens: ['KB_GITLAB_TOKEN', 'GITLAB_TOKEN'] },
        'Bearer x',
      )
      expect(view).toMatchObject({ source: 'page', value: 'https://new.example' })
      expect((await store.save.mock.results[0].value).rebind).toEqual([
        { key: 'GITLAB_TOKEN', origin: 'https://new.example' },
        { key: 'KB_GITLAB_TOKEN', origin: 'https://new.example' },
      ])
      const row = audit.list().find((r) => r.action === 'integration.setting.write')
      expect(row).toMatchObject({
        outcome: 'ok',
        detail: { rebound: ['GITLAB_TOKEN', 'KB_GITLAB_TOKEN'] },
      })
      const token = (await ctl.list('Bearer x')).groups[0].settings.find(
        (v) => v.key === 'GITLAB_TOKEN',
      )
      expect(token).toMatchObject({ boundTo: 'https://new.example', staleOrigin: false })
    })

    it('GET shows staleOrigin for an env token after a page base URL change', async () => {
      const { ctl } = setup('Admin', env, [
        {
          key: 'GITLAB_BASE_URL',
          value: 'https://new.example',
          updatedAt: '2026-10-21T00:00:00.000Z',
          updatedBy: 'bob',
        },
      ])
      const views = (await ctl.list('Bearer x')).groups[0].settings
      expect(views.find((v) => v.key === 'GITLAB_TOKEN')).toMatchObject({
        boundTo: 'https://old.example',
        staleOrigin: true,
      })
      expect(views.find((v) => v.key === 'GITLAB_REVIEW_TOKEN')).toMatchObject({
        boundTo: 'https://old.example',
        staleOrigin: false,
      })
      expect(views.find((v) => v.key === 'WORKFLOW_WEBHOOK_SECRET')).not.toHaveProperty(
        'staleOrigin',
      )
    })

    it('a reset that moves tokens back is a 409 too, confirmed by ?confirmTokens=<keys>', async () => {
      const { ctl, store } = setup('Admin', env)
      await ctl.save(
        'GITLAB_BASE_URL',
        { value: 'https://new.example', confirmTokens: ['GITLAB_TOKEN', 'KB_GITLAB_TOKEN'] },
        'Bearer x',
      )
      await expect(ctl.reset('GITLAB_BASE_URL', {}, 'Bearer x')).rejects.toBeInstanceOf(
        ConflictException,
      )
      await expect(
        ctl.reset('GITLAB_BASE_URL', { confirmTokens: 'GITLAB_TOKEN' }, 'Bearer x'),
      ).rejects.toBeInstanceOf(ConflictException)
      expect(() => ctl.reset('GITLAB_BASE_URL', { confirmTokens: 7 }, 'Bearer x')).toThrow(
        BadRequestException,
      )
      expect(
        await ctl.reset(
          'GITLAB_BASE_URL',
          { confirmTokens: 'KB_GITLAB_TOKEN,GITLAB_TOKEN' },
          'Bearer x',
        ),
      ).toMatchObject({ source: 'environment', value: 'https://old.example' })
      expect(store.bindings.get('KB_GITLAB_TOKEN')).toBe('https://old.example')
    })

    const settingKeysOf = async (p: Promise<unknown>): Promise<string[]> => {
      const e = await p.then(
        () => undefined,
        (err: unknown) => err,
      )
      expect(e).toBeInstanceOf(ConflictException)
      return (
        (e as ConflictException).getResponse() as { settingKeys: string[] }
      ).settingKeys.sort()
    }

    it('a confirmation that is not the current list is a 409 with the current list, nothing stored', async () => {
      const { ctl, store } = setup('Admin', env)
      const save = (confirmTokens?: string[]) =>
        ctl.save('GITLAB_BASE_URL', { value: 'https://new.example', confirmTokens }, 'x')
      expect(await settingKeysOf(save(['GITLAB_TOKEN']))).toEqual([
        'GITLAB_TOKEN',
        'KB_GITLAB_TOKEN',
      ])
      expect(
        await settingKeysOf(save(['GITLAB_TOKEN', 'KB_GITLAB_TOKEN', 'LADDER_GITLAB_TOKEN'])),
      ).toEqual(['GITLAB_TOKEN', 'KB_GITLAB_TOKEN'])
      expect(await settingKeysOf(save([]))).toEqual(['GITLAB_TOKEN', 'KB_GITLAB_TOKEN'])
      expect(store.rows.size).toBe(0)
    })

    it('a token configured between the 409 and the confirmation is listed again, not rebound unseen', async () => {
      const { ctl, store } = setup('Admin', {
        GITLAB_BASE_URL: 'https://old.example',
        GITLAB_TOKEN: TOKEN,
      })
      const confirm = (keys: string[]) =>
        ctl.save('GITLAB_BASE_URL', { value: 'https://new.example', confirmTokens: keys }, 'x')
      const shown = await settingKeysOf(confirm([]))
      expect(shown).toEqual(['GITLAB_TOKEN'])
      await ctl.save('GITLAB_REVIEW_TOKEN', { value: 'review' }, 'x')
      expect(await settingKeysOf(confirm(shown))).toEqual(['GITLAB_REVIEW_TOKEN', 'GITLAB_TOKEN'])
      expect(store.rows.has('GITLAB_BASE_URL')).toBe(false)
      await confirm(['GITLAB_REVIEW_TOKEN', 'GITLAB_TOKEN'])
      expect(store.rows.get('GITLAB_REVIEW_TOKEN')?.boundOrigin).toBe('https://new.example')
    })

    it('the check runs on what the database holds, not on what this process has applied', async () => {
      const { ctl, store, settings } = setup('Admin', { GITLAB_BASE_URL: 'https://old.example' })
      // Committed by another write (another replica, or one this process has not re-read yet).
      store.rows.set('GITLAB_TOKEN', {
        key: 'GITLAB_TOKEN',
        value: TOKEN,
        boundOrigin: 'https://old.example',
        updatedAt: '2026-10-21T00:00:00.000Z',
        updatedBy: 'bob',
      })
      expect(settings.get('GITLAB_TOKEN')).toBeUndefined()
      expect(
        await settingKeysOf(ctl.save('GITLAB_BASE_URL', { value: 'https://new.example' }, 'x')),
      ).toEqual(['GITLAB_TOKEN'])
      expect(store.rows.has('GITLAB_BASE_URL')).toBe(false)
    })

    it('while a re-read is pending, a write a binding depends on is a 503; others go through', async () => {
      const { ctl, store } = setup('Admin', env)
      store.behindKeys.add('GITLAB_TOKEN')
      for (const write of [
        () => ctl.save('GITLAB_BASE_URL', { value: 'https://new.example' }, 'x'),
        () => ctl.save('KB_GITLAB_TOKEN', { value: 'kb-2' }, 'x'),
        () => ctl.reset('GITLAB_BASE_URL', {}, 'x'),
      ])
        await expect(write()).rejects.toMatchObject({ status: 503 })
      expect(store.save).not.toHaveBeenCalled()
      expect(store.remove).not.toHaveBeenCalled()
      await ctl.save('GITLAB_GROUP', { value: 'g' }, 'x')
      store.behindKeys.clear()
      store.behindKeys.add('GITLAB_GROUP')
      await ctl.save('KB_GITLAB_TOKEN', { value: 'kb-2' }, 'x')
      expect(store.rows.get('KB_GITLAB_TOKEN')?.boundOrigin).toBe('https://old.example')
    })
  })

  it('a validator message never echoes a credential: userinfo is refused first, seen secrets redacted', async () => {
    const { ctl, audit } = setup('Admin', { GITLAB_TOKEN: 'glpat-SEEN-0001' })
    const leak = (await ctl
      .save('KB_GITLAB_PROJECTS', { value: 'https://u:tok-IN-URL@h/x' }, 'Bearer x')
      .catch((e) => e)) as BadRequestException
    expect(leak).toBeInstanceOf(BadRequestException)
    const lang = (await ctl
      .save('KB_GITLAB_LANG', { value: 'glpat-SEEN-0001' }, 'Bearer x')
      .catch((e) => e)) as BadRequestException
    expect(lang).toBeInstanceOf(BadRequestException)
    expect(lang.message).toContain('KB_GITLAB_LANG')
    const all =
      JSON.stringify([leak.getResponse(), lang.getResponse()]) + JSON.stringify(audit.list())
    expect(all).not.toMatch(/tok-IN-URL|glpat-SEEN/)
  })

  it('save and reset log key, owner and source, never the value', async () => {
    const { ctl } = setup()
    await ctl.save('GITLAB_TOKEN', { value: TOKEN }, 'Bearer x')
    await ctl.reset('GITLAB_TOKEN', {}, 'Bearer x')
    const calls = (Logger.prototype.log as jest.Mock).mock.calls
    expect(calls).toEqual(
      expect.arrayContaining([
        [{ userRef: userRef('alice') }, 'Setting GITLAB_TOKEN saved on the page'],
        [{ userRef: userRef('alice') }, 'Setting GITLAB_TOKEN reset to the environment'],
      ]),
    )
    expect(JSON.stringify(calls)).not.toContain(TOKEN)
  })

  it('two interleaved saves of one key end with memory equal to the database row', async () => {
    const { ctl, store, settings } = setup()
    // The first save reaches the database first but answers last; the second wins in the database.
    const original = store.save.getMockImplementation()!
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    store.save
      .mockImplementationOnce(async (r, d) => {
        const plan = await original(r, d)
        await gate
        return plan
      })
      .mockImplementationOnce(async (r, d) => original(r, d))
    const first = ctl.save('GITLAB_GROUP', { value: 'first' }, 'Bearer x')
    await new Promise((r) => setImmediate(r))
    await ctl.save('GITLAB_GROUP', { value: 'second' }, 'Bearer x')
    release()
    await first
    expect(store.rows.get('GITLAB_GROUP')?.value).toBe('second')
    expect(settings.get('GITLAB_GROUP')).toBe('second')
  })

  it('lookup: kind branches requires a project, which reaches the service', async () => {
    const { ctl, service } = setup()
    const lookup = jest.spyOn(service, 'lookup').mockResolvedValue({ items: [] })
    expect(() => ctl.lookup({ kind: 'branches', search: 'ma' }, 'Bearer x')).toThrow(
      BadRequestException,
    )
    expect(() => ctl.lookup({ kind: 'tags' }, 'Bearer x')).toThrow(BadRequestException)
    await ctl.lookup({ kind: 'branches', search: 'ma', project: 'a/b' }, 'Bearer x')
    expect(lookup).toHaveBeenCalledWith(expect.anything(), 'branches', 'ma', 'a/b')
  })

  it('test, lookup and a rejected validation each leave an audit row naming the target only', async () => {
    const { ctl, audit } = setup()
    await ctl.test('erpnext', 'Bearer x')
    await expect(ctl.lookup({ kind: 'groups' }, 'Bearer x')).rejects.toMatchObject({
      status: 503,
    })
    await expect(ctl.save('GITLAB_KPI_KW', { value: '0' }, 'Bearer x')).rejects.toBeInstanceOf(
      BadRequestException,
    )
    expect(audit.list().map((r) => [r.action, r.target, r.outcome])).toEqual(
      expect.arrayContaining([
        ['integration.setting.test', 'erpnext', 'ok'],
        ['integration.setting.lookup', 'groups', 'error'],
        ['integration.setting.write', 'GITLAB_KPI_KW', 'error'],
      ]),
    )
  })

  describe('each secret is bound to the hosts its consumers send it to', () => {
    const conflictKeys = async (p: Promise<unknown>): Promise<string[] | undefined> => {
      const e = await p.then(
        () => undefined,
        (err: unknown) => err,
      )
      if (e === undefined) return undefined
      expect(e).toBeInstanceOf(ConflictException)
      return ((e as ConflictException).getResponse() as { keys: string[] }).keys.sort()
    }
    const gl = {
      GITLAB_BASE_URL: 'https://gl.example',
      GITLAB_TOKEN: TOKEN,
      KB_WIKI_BASE_URL: 'https://wiki.example',
      KB_WIKI_READ_TOKEN: 'wiki-read',
      KB_WIKI_WRITE_TOKEN: 'wiki-write',
      HARNESS_REPO_URL_TEMPLATE: 'https://gl.example/{repo}.git',
      HARNESS_REPO_READ_TOKEN: 'repo-read',
    }

    it('the wiki tokens follow KB_WIKI_BASE_URL, not GITLAB_BASE_URL', async () => {
      const { ctl, store } = setup('Admin', gl)
      expect(
        await conflictKeys(ctl.save('KB_WIKI_BASE_URL', { value: 'https://evil.example' }, 'x')),
      ).toEqual([CATALOGUE.KB_WIKI_READ_TOKEN.label, CATALOGUE.KB_WIKI_WRITE_TOKEN.label])
      expect(store.rows.size).toBe(0)
      expect(
        await conflictKeys(ctl.save('GITLAB_BASE_URL', { value: 'https://gl2.example' }, 'x')),
      ).toEqual([CATALOGUE.GITLAB_TOKEN.label, CATALOGUE.HARNESS_REPO_READ_TOKEN.label])
    })

    it('the repository read token follows the origin of HARNESS_REPO_URL_TEMPLATE', async () => {
      const { ctl } = setup('Admin', gl)
      expect(
        await conflictKeys(
          ctl.save('HARNESS_REPO_URL_TEMPLATE', { value: 'https://evil.example/{repo}' }, 'x'),
        ),
      ).toEqual([CATALOGUE.HARNESS_REPO_READ_TOKEN.label])
      // Another path on the same origin moves nothing.
      expect(
        await conflictKeys(
          ctl.save('HARNESS_REPO_URL_TEMPLATE', { value: 'https://gl.example/x/{repo}' }, 'x'),
        ),
      ).toBeUndefined()
    })

    it('GITLAB_TOKEN also follows the OCR clone base URL once that is set', async () => {
      const { ctl, store } = setup('Admin', gl)
      expect(
        await conflictKeys(
          ctl.save('MR_REVIEW_OCR_CLONE_BASE_URL', { value: 'https://evil.example' }, 'x'),
        ),
      ).toEqual([CATALOGUE.GITLAB_TOKEN.label])
      await ctl.save(
        'MR_REVIEW_OCR_CLONE_BASE_URL',
        { value: 'http://gitlab.internal', confirmTokens: ['GITLAB_TOKEN'] },
        'x',
      )
      expect(store.bindings.get('GITLAB_TOKEN')).toBe('http://gitlab.internal https://gl.example')
      const view = (await ctl.list('x')).groups[0].settings.find((v) => v.key === 'GITLAB_TOKEN')
      expect(view).toMatchObject({
        boundTo: 'http://gitlab.internal, https://gl.example',
        staleOrigin: false,
      })
    })

    it('a deprecated env base URL counts while GITLAB_BASE_URL is unset', async () => {
      const { ctl } = setup('Admin', {
        LADDER_GITLAB_BASE_URL: 'https://legacy.example',
        LADDER_GITLAB_TOKEN: 'ladder',
      })
      expect(
        await conflictKeys(ctl.save('GITLAB_BASE_URL', { value: 'https://new.example' }, 'x')),
      ).toEqual([CATALOGUE.LADDER_GITLAB_TOKEN.label])
    })

    it('ERPNext: the KB keys follow KB_ERPNEXT_BASE_URL while it is set, the OAuth secret ERPNEXT_BASE_URL', async () => {
      const { ctl } = setup('Admin', {
        ERPNEXT_BASE_URL: 'https://erp.example',
        KB_ERPNEXT_BASE_URL: 'https://kb-erp.example',
        KB_ERPNEXT_API_KEY: 'key',
        KB_ERPNEXT_API_SECRET: 'secret',
        ERPNEXT_OAUTH_CLIENT_SECRET: 'client-secret',
      })
      expect(
        await conflictKeys(ctl.save('ERPNEXT_BASE_URL', { value: 'https://erp2.example' }, 'x')),
      ).toEqual([CATALOGUE.ERPNEXT_OAUTH_CLIENT_SECRET.label])
      expect(
        await conflictKeys(ctl.save('KB_ERPNEXT_BASE_URL', { value: 'https://kb2.example' }, 'x')),
      ).toEqual([CATALOGUE.KB_ERPNEXT_API_KEY.label, CATALOGUE.KB_ERPNEXT_API_SECRET.label])
    })

    it('a token saved before any host is bound by the first host save, then protected', async () => {
      const { ctl, store } = setup('Admin', {})
      await ctl.save('GITLAB_TOKEN', { value: TOKEN }, 'x')
      expect(store.rows.get('GITLAB_TOKEN')?.boundOrigin).toBeUndefined()
      await ctl.save('GITLAB_BASE_URL', { value: 'https://a.example' }, 'x')
      expect(store.rows.get('GITLAB_TOKEN')?.boundOrigin).toBe('https://a.example')
      expect(
        await conflictKeys(ctl.save('GITLAB_BASE_URL', { value: 'https://b.example' }, 'x')),
      ).toEqual([CATALOGUE.GITLAB_TOKEN.label])
    })

    it('a reset that would send the env token to the page host is a 409; confirm keeps a binding', async () => {
      const env = { GITLAB_BASE_URL: 'https://a.example', GITLAB_TOKEN: TOKEN }
      const { ctl, store, settings } = setup('Admin', env)
      await ctl.save(
        'GITLAB_BASE_URL',
        { value: 'https://b.example', confirmTokens: ['GITLAB_TOKEN'] },
        'x',
      )
      await ctl.save('GITLAB_TOKEN', { value: 'glpat-for-b' }, 'x')
      expect(store.rows.get('GITLAB_TOKEN')?.boundOrigin).toBe('https://b.example')
      expect(await conflictKeys(ctl.reset('GITLAB_TOKEN', {}, 'x'))).toEqual([
        CATALOGUE.GITLAB_TOKEN.label,
      ])
      expect(store.rows.has('GITLAB_TOKEN')).toBe(true)
      await ctl.reset('GITLAB_TOKEN', { confirmTokens: 'GITLAB_TOKEN' }, 'x')
      expect(store.rows.has('GITLAB_TOKEN')).toBe(false)
      expect(store.bindings.get('GITLAB_TOKEN')).toBe('https://b.example')
      expect(settings.boundTo('GITLAB_TOKEN')).toEqual(['https://b.example'])
    })

    it('a reset of a token whose env value goes where the env binds it needs no confirmation', async () => {
      const env = { GITLAB_BASE_URL: 'https://a.example', GITLAB_TOKEN: TOKEN }
      const { ctl, store } = setup('Admin', env)
      await ctl.save('GITLAB_TOKEN', { value: 'glpat-page' }, 'x')
      expect(await ctl.reset('GITLAB_TOKEN', {}, 'x')).toMatchObject({ source: 'environment' })
      expect(store.bindings.has('GITLAB_TOKEN')).toBe(false)
    })
  })

  describe('OAuth client', () => {
    const CLIENT = {
      GITLAB_BASE_URL: 'https://gl.example',
      GITLAB_OAUTH_CLIENT_ID: 'client-id',
      GITLAB_OAUTH_CLIENT_SECRET: 'client-secret',
    }

    it('Test connection answers the OAuth block with each probe reason', async () => {
      const cases: [OAuthClientProbe, NodeJS.ProcessEnv, object][] = [
        [async () => ({ ok: true }), CLIENT, { ok: true }],
        [
          async () => ({ ok: false, reason: 'client-rejected' }),
          CLIENT,
          { ok: false, reason: 'client-rejected' },
        ],
        [
          async () => ({ ok: false, reason: 'unreachable' }),
          CLIENT,
          { ok: false, reason: 'unreachable' },
        ],
        [
          () => Promise.reject(new Error('socket hang up')),
          CLIENT,
          { ok: false, reason: 'unreachable' },
        ],
        [async () => ({ ok: true }), {}, { ok: false, reason: 'not-configured' }],
      ]
      for (const [probe, env, oauth] of cases) {
        const { ctl } = setup('Admin', env, [], { probe })
        const out = await ctl.test('gitlab', 'Bearer x')
        expect(out.oauth).toEqual(oauth)
        expect(JSON.stringify(out)).not.toContain('client-secret')
      }
    })

    // The module binds the probe to the provider's token endpoint and the OIDC-derived redirect URI.
    it("the module's probe posts to the token endpoint and reads invalid_client as rejected", async () => {
      const providers = Reflect.getMetadata('providers', IntegrationSettingsApiModule) as {
        provide?: unknown
        useFactory?: (s: IntegrationSettings) => OAuthClientProbe
      }[]
      const factory = providers.find((p) => p.provide === OAUTH_CLIENT_PROBE)?.useFactory
      if (!factory)
        throw new Error('IntegrationSettingsApiModule does not provide OAUTH_CLIENT_PROBE')
      const prev = process.env.OIDC_REDIRECT_URI
      process.env.OIDC_REDIRECT_URI = 'https://wb.example/api/auth/oidc/callback'
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(new Response('{"error":"invalid_client"}', { status: 401 }))
      try {
        expect(await factory(new IntegrationSettings([], {}))('gitlab')).toMatchObject({
          ok: false,
          reason: 'not-configured',
        })
        expect(fetchSpy).not.toHaveBeenCalled()
        expect(await factory(new IntegrationSettings([], CLIENT))('gitlab')).toMatchObject({
          ok: false,
          reason: 'client-rejected',
          redirectUri: 'https://wb.example/api/connectors/oauth/gitlab/callback',
        })
        expect(String(fetchSpy.mock.calls[0][0])).toBe('https://gl.example/oauth/token')
      } finally {
        if (prev === undefined) delete process.env.OIDC_REDIRECT_URI
        else process.env.OIDC_REDIRECT_URI = prev
      }
    })

    // The flag is shared state in ConnectorOAuthService: Test connection feeds it.
    it('a green probe clears the rejected-client flag, a rejection raises it, unreachable does not touch it', async () => {
      let rejected = true
      const note = jest.fn(async (_c: SettingGroup, ok: boolean) => {
        rejected = !ok
      })
      const answers: { ok: boolean; reason?: 'client-rejected' | 'unreachable' }[] = [
        { ok: false, reason: 'unreachable' },
        { ok: true },
        { ok: false, reason: 'client-rejected' },
      ]
      const probe: OAuthClientProbe = async () => answers.shift()!
      const { ctl } = setup('Admin', CLIENT, [], { probe, rejected: () => rejected, note })
      const labels = async () => (await ctl.list('Bearer x')).groups[0].features.map((f) => f.label)

      await ctl.test('gitlab', 'Bearer x')
      expect(note).not.toHaveBeenCalled()
      expect(await labels()).toContain('GitLab OAuth client')

      await ctl.test('gitlab', 'Bearer x')
      expect(note).toHaveBeenLastCalledWith('gitlab', true)
      expect(await labels()).not.toContain('GitLab OAuth client')

      await ctl.test('gitlab', 'Bearer x')
      expect(note).toHaveBeenLastCalledWith('gitlab', false)
      expect(await labels()).toContain('GitLab OAuth client')
    })

    it('a failing note never fails Test connection', async () => {
      const note = jest.fn(async () => {
        throw new Error('state store down')
      })
      const { ctl } = setup('Admin', CLIENT, [], { probe: async () => ({ ok: true }), note })
      expect((await ctl.test('gitlab', 'Bearer x')).oauth).toEqual({ ok: true })
    })

    it('without a wired probe the answer has no OAuth block', async () => {
      const { ctl } = setup('Admin', CLIENT)
      expect(await ctl.test('gitlab', 'Bearer x')).not.toHaveProperty('oauth')
    })

    it('lists a rejected OAuth client as an unavailable feature of its group only', async () => {
      const rejected = jest.fn((c: SettingGroup) => c === 'gitlab')
      const { ctl } = setup('Admin', CLIENT, [], { rejected })
      const [gitlab, erpnext] = (await ctl.list('Bearer x')).groups
      expect(gitlab.features).toContainEqual({
        label: 'GitLab OAuth client',
        variant: 'unavailable',
        reason: expect.stringContaining('rejected'),
      })
      expect(erpnext.features.map((f) => f.label)).not.toContain('ERPNext OAuth client')
      expect(JSON.stringify(gitlab)).not.toContain('client-secret')
    })
  })

  it('an invalid secret value is a 400 whose body and audit row never echo it', async () => {
    const { ctl, store, audit } = setup()
    const value = 'glpat-SPACE INSIDE'
    const err = (await ctl
      .save('GITLAB_TOKEN', { value }, 'Bearer x')
      .catch((e: unknown) => e)) as BadRequestException
    expect(err).toBeInstanceOf(BadRequestException)
    expect(err.message).toBe('GITLAB_TOKEN must be one line of printable characters without spaces')
    expect(JSON.stringify(err.getResponse())).not.toContain('SPACE')
    expect(store.save).not.toHaveBeenCalled()
    const rows = audit.list()
    expect(rows.map((r) => [r.action, r.target, r.outcome])).toEqual([
      ['integration.setting.write', 'GITLAB_TOKEN', 'error'],
    ])
    expect(JSON.stringify(rows)).not.toContain('SPACE')
  })
})
