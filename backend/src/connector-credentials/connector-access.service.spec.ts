import { Logger } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import {
  ConnectorCredentialStore,
  InMemoryConnectorCredentialStore,
  type OAuthConnectorSecret,
} from './connector-credential'
import {
  CONNECTOR_REFRESH,
  CONNECTOR_REVOKE,
  ClientRejectedError,
  ConnectorAccess,
  GrantRefusedError,
  type ConnectorRefresh,
} from './connector-access.service'

const NOW = '2026-06-10T00:00:00.000Z'

function grant(expiresInMs: number, accessToken = 'AT-old'): OAuthConnectorSecret {
  return {
    kind: 'oauth',
    accessToken,
    refreshToken: 'RT-old',
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    accountEmail: 'wang@example.com',
    accountId: '42',
  }
}

const HOUR = 3_600_000

describe('ConnectorAccess', () => {
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('manual gitlab → kind private; oauth gitlab → kind bearer', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', { kind: 'manual', apiKey: 'glpat', apiSecret: '' }, NOW)
    await store.provide('li', 'gitlab', grant(HOUR, 'AT'), NOW)
    const access = new ConnectorAccess(store)
    expect(await access.gitlabToken('wang')).toEqual({ value: 'glpat', kind: 'private' })
    expect(await access.gitlabToken('li')).toEqual({ value: 'AT', kind: 'bearer' })
  })

  it('erpnext header: manual → "token k:s", oauth → "Bearer t"', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'k', apiSecret: 's' }, NOW)
    await store.provide('li', 'erpnext', grant(HOUR, 't'), NOW)
    const access = new ConnectorAccess(store)
    expect(await access.erpnextAuthHeader('wang')).toBe('token k:s')
    expect(await access.erpnextAuthHeader('li')).toBe('Bearer t')
  })

  it('jira: a manual token → basic auth; bound to its host, never revoked', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'jira', { kind: 'manual', apiKey: 'a@b.c', apiSecret: 'T' }, NOW)
    let host = 'https://jira.example'
    const origin = jest.fn(() => host)
    const revoke = jest.fn(async () => 'revoked' as const)
    const access = new ConnectorAccess(store, undefined, revoke, undefined, origin)
    expect(await access.jiraAuthHeader('wang')).toBe(
      `Basic ${Buffer.from('a@b.c:T').toString('base64')}`,
    )
    expect(await access.status('wang', 'jira')).toEqual({
      configured: true,
      kind: 'manual',
      updatedAt: NOW,
    })
    expect(origin).toHaveBeenCalledWith('jira')
    // JIRA_BASE_URL moved (the settings page): the token stays where it was issued.
    host = 'https://elsewhere.example'
    expect(await access.jiraAuthHeader('wang')).toBeNull()
    expect(await access.status('wang', 'jira')).toMatchObject({
      needsReconnect: true,
      reconnectReason: 'host-changed',
    })
    host = 'https://jira.example'
    expect(await access.jiraAuthHeader('wang')).not.toBeNull()
    await access.disconnect('wang', 'jira')
    expect(await access.jiraAuthHeader('wang')).toBeNull()
    expect(revoke).not.toHaveBeenCalled()
  })

  it('answers null when nothing is stored', async () => {
    const access = new ConnectorAccess(new InMemoryConnectorCredentialStore())
    expect(await access.gitlabToken('wang')).toBeNull()
    expect(await access.erpnextAuthHeader('wang')).toBeNull()
  })

  // "Never set up" and "set up but unusable" both answer null above; a deployment-wide fallback may
  // only stand in for the first.
  it('hasStored tells a stored credential from none, usable or not', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'erpnext', { ...grant(-HOUR), needsReconnect: true }, NOW)
    const access = new ConnectorAccess(store)
    expect(await access.erpnextAuthHeader('wang')).toBeNull()
    expect(await access.hasStored('wang', 'erpnext')).toBe(true)
    expect(await access.hasStored('li', 'erpnext')).toBe(false)
  })

  it('answers null for a grant already marked needsReconnect, without refreshing', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', { ...grant(-HOUR), needsReconnect: true }, NOW)
    const refresh = jest.fn<ReturnType<ConnectorRefresh>, Parameters<ConnectorRefresh>>()
    const access = new ConnectorAccess(store, refresh)
    expect(await access.gitlabToken('wang')).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
  })

  // Spec addendum: an unset OAuth client makes its connector's grants needs-reconnect; manual tokens
  // keep working. Nothing is written: setting the client again makes the grant usable again.
  it('an OAuth grant whose client is unset is not used and reports needsReconnect', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('li', 'gitlab', grant(HOUR, 'AT-live'), NOW)
    await store.provide('wang', 'gitlab', { kind: 'manual', apiKey: 'glpat', apiSecret: '' }, NOW)
    const refresh = jest.fn<ReturnType<ConnectorRefresh>, Parameters<ConnectorRefresh>>()
    const access = new ConnectorAccess(store, refresh, undefined, () => false)
    expect(await access.gitlabToken('li')).toBeNull()
    expect(await access.gitlabToken('wang')).toEqual({ value: 'glpat', kind: 'private' })
    expect(refresh).not.toHaveBeenCalled()
    expect(await access.status('li', 'gitlab')).toMatchObject({
      kind: 'oauth',
      needsReconnect: true,
    })
    expect(await access.status('wang', 'gitlab')).toEqual({
      configured: true,
      kind: 'manual',
      updatedAt: NOW,
    })
    expect(await store.resolve('li', 'gitlab')).not.toHaveProperty('needsReconnect')
  })

  it('does not refresh a grant that is valid for longer than the margin', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(61_000), NOW)
    const refresh = jest.fn<ReturnType<ConnectorRefresh>, Parameters<ConnectorRefresh>>()
    const access = new ConnectorAccess(store, refresh)
    expect(await access.gitlabToken('wang')).toEqual({ value: 'AT-old', kind: 'bearer' })
    expect(refresh).not.toHaveBeenCalled()
  })

  // Review Focus 5.
  it('two concurrent calls near expiry trigger exactly one refresh and both get the new token', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(30_000), NOW)
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const refresh = jest.fn(async (): Promise<OAuthConnectorSecret> => {
      await gate
      return grant(HOUR, 'AT-new')
    })
    const access = new ConnectorAccess(store, refresh)
    const both = Promise.all([access.gitlabToken('wang'), access.gitlabToken('wang')])
    await new Promise((r) => setImmediate(r))
    release()
    expect(await both).toEqual([
      { value: 'AT-new', kind: 'bearer' },
      { value: 'AT-new', kind: 'bearer' },
    ])
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith(
      'wang',
      'gitlab',
      expect.objectContaining({ kind: 'oauth' }),
    )
    // The refreshed grant is what the next call reads, so it does not refresh again.
    expect(await store.resolve('wang', 'gitlab')).toMatchObject({ accessToken: 'AT-new' })
    expect(await access.gitlabToken('wang')).toEqual({ value: 'AT-new', kind: 'bearer' })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a request that read the grant before another refresh finished does not refresh it again', async () => {
    const store = new InMemoryConnectorCredentialStore()
    const old = grant(30_000)
    await store.provide('wang', 'gitlab', old, NOW)
    const refresh = jest.fn(async (): Promise<OAuthConnectorSecret> => grant(HOUR, 'AT-new'))
    const access = new ConnectorAccess(store, refresh)
    expect(await access.gitlabToken('wang')).toEqual({ value: 'AT-new', kind: 'bearer' })
    // The late request still holds the old, expiring grant from its first read.
    jest.spyOn(store, 'read').mockResolvedValueOnce({ secret: old, updatedAt: NOW })
    expect(await access.gitlabToken('wang')).toEqual({ value: 'AT-new', kind: 'bearer' })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a refused refresh marks needsReconnect and returns null', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'erpnext', grant(-1_000), NOW)
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const access = new ConnectorAccess(store, async () => {
      throw new GrantRefusedError()
    })
    expect(await access.erpnextAuthHeader('wang')).toBeNull()
    expect(await store.resolve('wang', 'erpnext')).toMatchObject({
      kind: 'oauth',
      needsReconnect: true,
    })
    const logged = JSON.stringify(warn.mock.calls)
    expect(logged).toContain('wang')
    expect(logged).toContain('erpnext')
    expect(logged).not.toMatch(/AT-old|RT-old/)
    warn.mockRestore()
  })

  // Ruling R8: a network blip must not force everyone through a reconnect.
  it('a transient refresh failure keeps the grant and answers null for an expired token', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(-1_000), NOW)
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const refresh = jest
      .fn<ReturnType<ConnectorRefresh>, Parameters<ConnectorRefresh>>()
      .mockRejectedValueOnce(new Error('token endpoint answered 503'))
      .mockResolvedValueOnce(grant(HOUR, 'AT-new'))
    const access = new ConnectorAccess(store, refresh)
    expect(await access.gitlabToken('wang')).toBeNull()
    const kept = await store.resolve('wang', 'gitlab')
    expect(kept).toMatchObject({ accessToken: 'AT-old' })
    expect((kept as OAuthConnectorSecret).needsReconnect).toBeUndefined()
    expect(await store.status('wang', 'gitlab')).toEqual({ configured: true, updatedAt: NOW })
    jest.advanceTimersByTime(30_001)
    expect(await access.gitlabToken('wang')).toEqual({ value: 'AT-new', kind: 'bearer' })
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/AT-old|RT-old/)
    warn.mockRestore()
    jest.useRealTimers()
  })

  // E11: during a token-endpoint outage a still-valid token keeps working, and the outage is not
  // hammered: no refresh inside the backoff window, which doubles up to five minutes.
  it('a transient failure returns the still-valid token and backs off', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(50_000), NOW)
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const refresh = jest
      .fn<ReturnType<ConnectorRefresh>, Parameters<ConnectorRefresh>>()
      .mockRejectedValue(new Error('token endpoint answered 503'))
    const access = new ConnectorAccess(store, refresh)
    const old = { value: 'AT-old', kind: 'bearer' }
    expect(await access.gitlabToken('wang')).toEqual(old)
    expect(refresh).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(10_000)
    expect(await access.gitlabToken('wang')).toEqual(old)
    expect(refresh).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(21_000)
    expect(await access.gitlabToken('wang')).toEqual(old)
    expect(refresh).toHaveBeenCalledTimes(2)
    // The window doubled to 60 s, and the token has expired meanwhile: null at once, no call.
    jest.advanceTimersByTime(30_000)
    expect(await access.gitlabToken('wang')).toBeNull()
    expect(refresh).toHaveBeenCalledTimes(2)
    jest.useRealTimers()
  })

  // E9: a rejected OAuth client is the Admin's problem, not the person's grant.
  it('a rejected client answers null and writes nothing', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(-1_000), NOW)
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const access = new ConnectorAccess(store, async () => {
      throw new ClientRejectedError()
    })
    const provide = jest.spyOn(store, 'provide')
    const replace = jest.spyOn(store, 'replaceIfUnchanged')
    expect(await access.gitlabToken('wang')).toBeNull()
    expect(provide).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
    expect((await store.resolve('wang', 'gitlab')) as OAuthConnectorSecret).not.toHaveProperty(
      'needsReconnect',
    )
  })

  // Ledger T9.
  it('two concurrent calls on a refused grant make one refresh call and both answer null', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(-1_000), NOW)
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const refresh = jest.fn(async (): Promise<OAuthConnectorSecret> => {
      await gate
      throw new GrantRefusedError()
    })
    const access = new ConnectorAccess(store, refresh)
    const both = Promise.all([access.gitlabToken('wang'), access.gitlabToken('wang')])
    await new Promise((r) => setImmediate(r))
    release()
    expect(await both).toEqual([null, null])
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(await store.resolve('wang', 'gitlab')).toMatchObject({ needsReconnect: true })
  })

  it('wired through DI without CONNECTOR_REFRESH, an expiring grant needs a reconnect', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(10_000), NOW)
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const bare = await Test.createTestingModule({
      providers: [ConnectorAccess, { provide: ConnectorCredentialStore, useValue: store }],
    }).compile()
    expect(await bare.get(ConnectorAccess).gitlabToken('wang')).toBeNull()
    expect(await store.resolve('wang', 'gitlab')).toMatchObject({ needsReconnect: true })
  })

  // Ruling R9: a Disconnect that lands while a refresh is in flight stays a Disconnect.
  it('a refresh that loses the race against a disconnect discards and revokes the new grant', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(-1_000), NOW)
    const revoke = jest.fn(async () => 'revoked' as const)
    const access = new ConnectorAccess(
      store,
      async () => {
        await store.revoke('wang', 'gitlab')
        return grant(HOUR, 'AT-new')
      },
      revoke,
    )
    expect(await access.gitlabToken('wang')).toBeNull()
    expect(await store.status('wang', 'gitlab')).toEqual({ configured: false })
    expect(revoke).toHaveBeenCalledWith(
      'gitlab',
      expect.objectContaining({ accessToken: 'AT-new' }),
    )
  })

  it('a refusal that loses the race against a reconnect does not mark the new grant', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'erpnext', grant(-1_000), NOW)
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const access = new ConnectorAccess(store, async () => {
      // The person reconnects in another tab while this refresh is being refused.
      await store.provide(
        'wang',
        'erpnext',
        grant(HOUR, 'AT-reconnected'),
        '2026-06-10T00:00:01.000Z',
      )
      throw new GrantRefusedError()
    })
    expect(await access.erpnextAuthHeader('wang')).toBeNull()
    const row = (await store.resolve('wang', 'erpnext')) as OAuthConnectorSecret
    expect(row.accessToken).toBe('AT-reconnected')
    expect(row.needsReconnect).toBeUndefined()
    warn.mockRestore()
  })

  // Ruling R10: the page must still show the row exists, so Clear stays possible.
  it('status answers configured without a kind when the row cannot be decrypted', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(HOUR), NOW)
    jest.spyOn(store, 'read').mockRejectedValueOnce(new Error('unable to authenticate data'))
    expect(await new ConnectorAccess(store).status('wang', 'gitlab')).toEqual({
      configured: true,
      updatedAt: NOW,
    })
  })

  // E12: status and secret come from one read, so a row deleted between two queries is "nothing
  // stored", never a 500 from a resolve that finds no row.
  it('a row that vanishes after a stale status is null, not a 500', async () => {
    const store = new InMemoryConnectorCredentialStore()
    jest.spyOn(store, 'status').mockResolvedValue({ configured: true, updatedAt: NOW })
    const access = new ConnectorAccess(store)
    expect(await access.gitlabToken('wang')).toBeNull()
    expect(await access.status('wang', 'gitlab')).toEqual({ configured: false })
    await expect(access.disconnect('wang', 'gitlab')).resolves.toBeUndefined()
  })

  // Until the OAuth service supplies the real refresh, a grant near expiry cannot be renewed.
  it('without an injected refresh, an expiring grant is marked needsReconnect', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(10_000), NOW)
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    expect(await new ConnectorAccess(store).gitlabToken('wang')).toBeNull()
    expect(await store.resolve('wang', 'gitlab')).toMatchObject({ needsReconnect: true })
    warn.mockRestore()
  })

  it('status never carries a token', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', { kind: 'manual', apiKey: 'PAT', apiSecret: 'SEC' }, NOW)
    await store.provide('li', 'gitlab', { ...grant(HOUR, 'tok-live'), needsReconnect: true }, NOW)
    const access = new ConnectorAccess(store)

    const manual = await access.status('wang', 'gitlab')
    const oauth = await access.status('li', 'gitlab')
    expect(manual).toEqual({ configured: true, kind: 'manual', updatedAt: NOW })
    expect(oauth).toEqual({
      configured: true,
      kind: 'oauth',
      accountEmail: 'wang@example.com',
      needsReconnect: true,
      reconnectReason: 'refused',
      updatedAt: NOW,
    })
    expect(JSON.stringify([manual, oauth])).not.toMatch(/PAT|SEC|tok-live|RT-old/)
    expect(await access.status('nobody', 'erpnext')).toEqual({ configured: false })
  })

  // The OAuth service plugs its refresh in through DI alone; consumers never see the difference.
  it('takes its refresh from CONNECTOR_REFRESH, and boots without one', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(0), NOW)
    const refresh = jest.fn(async (): Promise<OAuthConnectorSecret> => grant(HOUR, 'AT-new'))
    const wired = await Test.createTestingModule({
      providers: [
        ConnectorAccess,
        { provide: ConnectorCredentialStore, useValue: store },
        { provide: CONNECTOR_REFRESH, useValue: refresh },
        { provide: CONNECTOR_REVOKE, useValue: async () => 'revoked' },
      ],
    }).compile()
    expect(await wired.get(ConnectorAccess).gitlabToken('wang')).toEqual({
      value: 'AT-new',
      kind: 'bearer',
    })
    const bare = await Test.createTestingModule({
      providers: [ConnectorAccess, { provide: ConnectorCredentialStore, useValue: store }],
    }).compile()
    expect(bare.get(ConnectorAccess)).toBeInstanceOf(ConnectorAccess)
  })

  // E18: the grant lifecycle is visible in the log, by connector and owner, never by token.
  it('logs a Disconnect and, at debug, a refresh, without a token', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(-1_000, 'AT-old'), NOW)
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined)
    const access = new ConnectorAccess(store, async () => grant(HOUR, 'AT-new'))
    await access.gitlabToken('wang')
    await access.disconnect('wang', 'gitlab')
    expect(JSON.stringify(debug.mock.calls)).toContain('gitlab grant of wang refreshed')
    expect(JSON.stringify(log.mock.calls)).toContain('gitlab grant of wang disconnected')
    expect(JSON.stringify([log.mock.calls, debug.mock.calls])).not.toMatch(/AT-|RT-/)
  })

  // R2-3: "revoked" only when a revoke was sent and accepted; otherwise the line says why not.
  it.each([
    ['revoked', 'gitlab grant of wang disconnected and revoked'],
    ['other-host', 'gitlab grant of wang disconnected (not revoked: issued by another host)'],
    ['no-client', 'gitlab grant of wang disconnected (not revoked: no OAuth client configured)'],
    ['failed', 'gitlab grant of wang disconnected (not revoked: the revoke call failed)'],
  ] as const)('a Disconnect whose revoke answers %s logs %j', async (outcome, line) => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(HOUR, 'AT-live'), NOW)
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    const access = new ConnectorAccess(store, undefined, async () => outcome)
    await access.disconnect('wang', 'gitlab')
    expect(log.mock.calls.map((c) => c[0])).toEqual([line])
    expect(await store.status('wang', 'gitlab')).toEqual({ configured: false })
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/AT-|RT-/)
  })

  it('a Disconnect whose revoke rejects anyway is logged as not revoked, and still deletes', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', grant(HOUR), NOW)
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    const access = new ConnectorAccess(store, undefined, () => Promise.reject(new Error('x')))
    await access.disconnect('wang', 'gitlab')
    expect(log.mock.calls.map((c) => c[0])).toEqual([
      'gitlab grant of wang disconnected (not revoked: the revoke call failed)',
    ])
    expect(await store.status('wang', 'gitlab')).toEqual({ configured: false })
  })

  // E5: a credential is bound to the host it was issued for. After GITLAB_BASE_URL moves, neither
  // the token nor the refresh token nor the client secret is sent to the new host.
  describe('host binding', () => {
    const A = 'https://gitlab-a.example'
    const B = 'https://gitlab-b.example'

    it('an OAuth grant from host A is not used, not refreshed and reports host-changed on B', async () => {
      const store = new InMemoryConnectorCredentialStore()
      await store.provide('wang', 'gitlab', { ...grant(-1_000), origin: A }, NOW)
      const refresh = jest.fn<ReturnType<ConnectorRefresh>, Parameters<ConnectorRefresh>>()
      const access = new ConnectorAccess(store, refresh, undefined, undefined, () => B)
      expect(await access.gitlabToken('wang')).toBeNull()
      expect(refresh).not.toHaveBeenCalled()
      expect(await access.status('wang', 'gitlab')).toMatchObject({
        kind: 'oauth',
        needsReconnect: true,
        reconnectReason: 'host-changed',
      })
    })

    // Follow-up ruling: a host-changed credential is kept, never deleted, so an Admin who confirmed
    // a wrong base URL and reverts it finds every person's PAT and grant working again.
    it('a manual PAT from host A is not sent to B, is kept, and works again after a revert to A', async () => {
      const store = new InMemoryConnectorCredentialStore()
      await store.provide(
        'wang',
        'gitlab',
        { kind: 'manual', apiKey: 'glpat', apiSecret: '', origin: A },
        NOW,
      )
      let base = B
      const access = new ConnectorAccess(store, undefined, undefined, undefined, () => base)
      expect(await access.gitlabToken('wang')).toBeNull()
      expect(await access.status('wang', 'gitlab')).toEqual({
        configured: true,
        kind: 'manual',
        needsReconnect: true,
        reconnectReason: 'host-changed',
        updatedAt: NOW,
      })
      expect(await store.read('wang', 'gitlab')).not.toBeNull()
      base = A
      expect(await access.gitlabToken('wang')).toEqual({ value: 'glpat', kind: 'private' })
      expect(await access.status('wang', 'gitlab')).toEqual({
        configured: true,
        kind: 'manual',
        updatedAt: NOW,
      })
    })

    it('an OAuth grant from host A works again after a revert to A', async () => {
      const store = new InMemoryConnectorCredentialStore()
      await store.provide('wang', 'gitlab', { ...grant(HOUR, 'AT-A'), origin: A }, NOW)
      let base = B
      const access = new ConnectorAccess(store, undefined, undefined, undefined, () => base)
      expect(await access.gitlabToken('wang')).toBeNull()
      base = A
      expect(await access.gitlabToken('wang')).toEqual({ value: 'AT-A', kind: 'bearer' })
    })

    it('a legacy row without an origin is stamped once with the current one, keeping updatedAt', async () => {
      const store = new InMemoryConnectorCredentialStore()
      await store.provide('wang', 'gitlab', grant(HOUR, 'AT'), NOW)
      const access = new ConnectorAccess(store, undefined, undefined, undefined, () => A)
      expect(await access.gitlabToken('wang')).toEqual({ value: 'AT', kind: 'bearer' })
      expect(await store.read('wang', 'gitlab')).toEqual({
        secret: expect.objectContaining({ accessToken: 'AT', origin: A }),
        updatedAt: NOW,
      })
      const moved = new ConnectorAccess(store, undefined, undefined, undefined, () => B)
      expect(await moved.gitlabToken('wang')).toBeNull()
    })

    it('a refreshed grant stays bound to its host', async () => {
      const store = new InMemoryConnectorCredentialStore()
      await store.provide('wang', 'gitlab', { ...grant(-1_000), origin: A }, NOW)
      const refresh = jest.fn(
        async (_o: string, _c: string, s: OAuthConnectorSecret): Promise<OAuthConnectorSecret> => ({
          ...grant(HOUR, 'AT-new'),
          origin: s.origin,
        }),
      )
      const access = new ConnectorAccess(store, refresh, undefined, undefined, () => A)
      expect(await access.gitlabToken('wang')).toEqual({ value: 'AT-new', kind: 'bearer' })
      expect((await store.resolve('wang', 'gitlab')) as OAuthConnectorSecret).toMatchObject({
        origin: A,
      })
    })
  })

  // E13: needs-reconnect says why.
  it.each<[string, Partial<OAuthConnectorSecret>, boolean, string]>([
    ['refused', { needsReconnect: true }, true, 'refused'],
    ['client-unset', {}, false, 'client-unset'],
  ])('status names the reconnect reason %s', async (_, extra, client, reason) => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', { ...grant(HOUR), ...extra }, NOW)
    const access = new ConnectorAccess(store, undefined, undefined, () => client)
    expect(await access.status('wang', 'gitlab')).toMatchObject({
      needsReconnect: true,
      reconnectReason: reason,
    })
  })
})
