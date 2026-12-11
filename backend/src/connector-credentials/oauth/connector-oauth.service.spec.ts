import { createHash } from 'node:crypto'
import { Logger } from '@nestjs/common'
import { userRef } from '../../core/logging/user-ref'
import { AuditStore } from '../../core/audit/audit.store'
import { GovernanceService } from '../../core/governance/governance.service'
import type { Identity } from '../../core/governance/identity'
import { IntegrationSettings } from '../../core/settings/integration-settings'
import { ClientRejectedError, GrantRefusedError } from '../connector-access.service'
import {
  InMemoryConnectorCredentialStore,
  type ConnectorSecret,
  type OAuthConnectorSecret,
} from '../connector-credential'
import { ConnectorOAuthService, maskEmail } from './connector-oauth.service'
import { OAuthFlowStore } from './oauth-flow-store'
import { InMemoryOAuthStateStore } from './oauth-state.store'
import type { RateLimiter } from '../../core/connectors/rate-limiter'

const GL = 'https://gitlab.example'
const ERP = 'https://erp.example'
const F = '/api/method/frappe.integrations.oauth2'
const NOW = '2026-10-21T00:00:00.000Z'
const HOUR = 3_600_000

const ME: Identity = { username: 'Wang@de.example.com', role: 'CN Developer' }

const ENV = {
  GITLAB_BASE_URL: GL,
  GITLAB_OAUTH_CLIENT_ID: 'gl-id',
  GITLAB_OAUTH_CLIENT_SECRET: 'gl-client-secret',
  ERPNEXT_BASE_URL: ERP,
  ERPNEXT_OAUTH_CLIENT_ID: 'erp-id',
  ERPNEXT_OAUTH_CLIENT_SECRET: 'erp-client-secret',
}

type Handler = (init: RequestInit | undefined) => Response | Promise<Response>
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// Both systems, answering the way GitLab and Frappe do; any route can be replaced per test. An
// unknown URL is a network error, as an unreachable host is.
function systems(over: Record<string, Handler> = {}) {
  const routes: Record<string, Handler> = {
    [GL]: () => new Response('', { status: 302 }),
    [`${GL}/oauth/token`]: () =>
      json({ access_token: 'GL-AT', refresh_token: 'GL-RT', expires_in: 7200 }),
    [`${GL}/api/v4/user`]: () => json({ id: 7, email: 'wang@de.example.com' }),
    [`${GL}/api/v4/user/emails`]: () => json([]),
    [`${GL}/oauth/revoke`]: () => json({}),
    [ERP]: () => new Response('', { status: 200 }),
    [`${ERP}${F}.get_token`]: () =>
      json({ access_token: 'ERP-AT', refresh_token: 'ERP-RT', expires_in: 3600 }),
    [`${ERP}${F}.openid_profile`]: () => json({ sub: 'wang', email: 'wang@de.example.com' }),
    [`${ERP}${F}.revoke_token`]: () => json({}),
    ...over,
  }
  const calls: { url: string; init?: RequestInit }[] = []
  const fetchFn = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    const handler = routes[url]
    if (!handler) throw new TypeError('fetch failed')
    return handler(init)
  })
  return { fetchFn: fetchFn as unknown as typeof fetch, calls }
}

function make(
  opts: {
    env?: Record<string, string>
    over?: Record<string, Handler>
    oidcRedirect?: string
    state?: InMemoryOAuthStateStore
    limiterFor?: (baseUrl: string) => RateLimiter
  } = {},
) {
  const store = new InMemoryConnectorCredentialStore()
  const audit = new AuditStore()
  const gov = new GovernanceService(audit)
  gov.registerWrite('connector.oauth.connect')
  const settings = new IntegrationSettings([], opts.env ?? ENV)
  const state = opts.state ?? new InMemoryOAuthStateStore()
  const flows = new OAuthFlowStore(state)
  const net = systems(opts.over)
  const svc = new ConnectorOAuthService(
    store,
    settings,
    gov,
    flows,
    audit,
    net.fetchFn,
    { OIDC_REDIRECT_URI: opts.oidcRedirect ?? 'https://wb.example/api/auth/oidc/callback' },
    // E30: the probe's budget, short so an unreachable host costs the spec 20 ms.
    20,
    opts.limiterFor ?? (() => ({ acquire: async () => undefined })),
  )
  return { svc, store, audit, flows, settings, state, ...net }
}

const stateOf = (url: string) => new URL(url).searchParams.get('state') ?? ''

const formOf = (init: RequestInit | undefined) =>
  Object.fromEntries(new URLSearchParams(String(init?.body)))

// The code exchange of a callback, as opposed to the client probe on the same token endpoint.
const exchangeOf = (t: { calls: { url: string; init?: RequestInit }[] }, code = 'CODE') =>
  t.calls.find((c) => c.init?.method === 'POST' && formOf(c.init).code === code)

// Starts the chain and answers the first authorize redirect with a code, as the system would.
async function connectFirst(t: ReturnType<typeof make>, only?: 'gitlab' | 'erpnext') {
  const started = await t.svc.chain(ME, '/settings', only)
  if (!started.url || !started.flowId) throw new Error('chain offered nothing')
  const connector = new URL(started.url).origin === GL ? 'gitlab' : 'erpnext'
  return t.svc.callback(connector, started.flowId, { code: 'CODE', state: stateOf(started.url) })
}

const oauthGrant = (accessToken = 'AT'): OAuthConnectorSecret => ({
  kind: 'oauth',
  accessToken,
  refreshToken: 'RT',
  expiresAt: new Date(Date.now() + HOUR).toISOString(),
  accountEmail: 'wang@de.example.com',
  accountId: '7',
})

// A skipped connector and a failed revoke are logged at warn on purpose; silenced here so the
// output stays pristine (connector-access.service.spec.ts does the same).
beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined))
afterEach(() => jest.restoreAllMocks())

describe('ConnectorOAuthService', () => {
  afterEach(() => jest.useRealTimers())

  // The OAuth calls are ERPNext requests like any other, so they count against the site's limit;
  // GitLab's do not.
  it('sends every ERPNext call through the site limiter, and no GitLab call', async () => {
    const limited: string[] = []
    const t = make({
      limiterFor: (base) => ({ acquire: async () => void limited.push(base) }),
    })
    await connectFirst(t, 'erpnext')
    const erpCalls = t.calls.filter((c) => c.url.startsWith(ERP)).length
    expect(erpCalls).toBeGreaterThan(0)
    expect(limited).toHaveLength(erpCalls)
    expect(limited.every((url) => url.startsWith(ERP))).toBe(true)

    limited.length = 0
    await connectFirst(t, 'gitlab')
    expect(limited).toEqual([])
  })

  it('chain returns null when no connector has an OAuth client configured', async () => {
    const t = make({ env: { GITLAB_BASE_URL: GL, ERPNEXT_BASE_URL: ERP } })
    expect(await t.svc.chain(ME, '/')).toEqual({ url: null, reason: 'not-configured' })
    expect(t.calls).toEqual([])
  })

  it('chain answers null when OIDC_REDIRECT_URI is not configured', async () => {
    const t = make({ oidcRedirect: '' })
    expect(await t.svc.chain(ME, '/')).toEqual({ url: null, reason: 'not-configured' })
  })

  it('builds a PKCE S256 authorize URL with the scope and the configured redirect URI', async () => {
    const t = make()
    const { url, flowId } = await t.svc.chain(ME, '/settings')
    const u = new URL(url!)
    expect(`${u.origin}${u.pathname}`).toBe(`${GL}/oauth/authorize`)
    const q = Object.fromEntries(u.searchParams)
    expect(q).toMatchObject({
      client_id: 'gl-id',
      response_type: 'code',
      scope: 'api',
      code_challenge_method: 'S256',
      redirect_uri: 'https://wb.example/api/connectors/oauth/gitlab/callback',
    })
    expect(q.state.length).toBeGreaterThanOrEqual(32)
    expect(url).not.toContain('gl-client-secret')
    // The verifier stays server-side; only its S256 challenge travels.
    const flow = t.flows.take(q.state, flowId)!
    expect(q.code_challenge).toBe(
      createHash('sha256').update(flow.codeVerifier).digest('base64url'),
    )
    expect(url).not.toContain(flow.codeVerifier)
  })

  it('chain skips a connector with a usable grant but not one with only a manual token', async () => {
    const t = make()
    await t.store.provide('Wang@de.example.com', 'gitlab', oauthGrant(), NOW)
    await t.store.provide(
      'Wang@de.example.com',
      'erpnext',
      { kind: 'manual', apiKey: 'k', apiSecret: 's' },
      NOW,
    )
    const { url } = await t.svc.chain(ME, '/')
    expect(url).toContain(`${ERP}${F}.authorize?`)
    expect(new URL(url!).searchParams.get('scope')).toBe('all openid')
  })

  it('a grant marked needsReconnect is offered again', async () => {
    const t = make()
    await t.store.provide(
      'Wang@de.example.com',
      'gitlab',
      { ...oauthGrant(), needsReconnect: true },
      NOW,
    )
    expect((await t.svc.chain(ME, '/')).url).toContain(`${GL}/oauth/authorize`)
  })

  // N1: after GITLAB_BASE_URL moves, a grant or a PAT of the old host is no usable credential: the
  // automatic chain offers the connector at the current host. The old row is kept (a revert of the
  // base URL makes it usable again) until the new credential overwrites it.
  it.each<[string, ConnectorSecret]>([
    ['grant', { ...oauthGrant(), origin: 'https://old.example' }],
    ['PAT', { kind: 'manual', apiKey: 'glpat', apiSecret: '', origin: 'https://old.example' }],
  ])('the automatic chain offers a connector whose %s was issued by another host', async (_, s) => {
    const t = make()
    await t.store.provide('Wang@de.example.com', 'gitlab', s, NOW)
    expect((await t.svc.chain(ME, '/')).url).toContain(`${GL}/oauth/authorize`)
    expect((await t.store.read('Wang@de.example.com', 'gitlab'))?.secret).toEqual(s)
  })

  it('a grant of the current host still counts as usable', async () => {
    const t = make()
    await t.store.provide('Wang@de.example.com', 'gitlab', { ...oauthGrant(), origin: GL }, NOW)
    expect((await t.svc.chain(ME, '/')).url).toContain(`${ERP}${F}.authorize?`)
  })

  // The replaced grant belongs to the old host: its tokens are not sent to the current host's revoke
  // endpoint (the runbook has the Admin revoke the OAuth application on the old host).
  it('a Connect over a grant of another host overwrites it without revoking it at the current host', async () => {
    const t = make()
    await t.store.provide(
      'Wang@de.example.com',
      'gitlab',
      { ...oauthGrant('OLD-AT'), origin: 'https://old.example' },
      NOW,
    )
    await connectFirst(t, 'gitlab')
    expect(await t.store.read('Wang@de.example.com', 'gitlab')).toMatchObject({
      secret: { accessToken: 'GL-AT', origin: GL },
    })
    const revokes = t.calls.filter((c) => c.url.includes('/oauth/revoke'))
    expect(revokes).toEqual([])
    const bodies = t.calls.map((c) => String(c.init?.body))
    expect(bodies.some((b) => b.includes('OLD-AT') || /(^|&)refresh_token=RT(&|$)/.test(b))).toBe(
      false,
    )
  })

  it('an unreachable system is skipped with reason unreachable within the probe timeout', async () => {
    const t = make({
      // The host never answers: only the probe's own timeout ends the request.
      over: {
        [`${GL}/oauth/token`]: (init) =>
          new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
          ),
      },
    })
    const { url } = await t.svc.chain(ME, '/')
    expect(url).toContain(`${ERP}${F}.authorize?`)
    expect((await t.svc.outcomes('Wang@de.example.com')).gitlab).toMatchObject({
      result: 'skipped',
      reason: 'unreachable',
    })
    expect(await t.svc.chain(ME, '/', 'gitlab')).toEqual({ url: null, reason: 'unreachable' })
  })

  it('callback with a mismatched state stores nothing and keeps the flow for its own callback', async () => {
    const t = make()
    const { url, flowId } = await t.svc.chain(ME, '/settings', 'gitlab')
    const out = await t.svc.callback('gitlab', flowId, { code: 'CODE', state: 'forged' })
    expect(out).toEqual({ redirect: '/settings', keepCookie: true })
    expect((await t.store.status('Wang@de.example.com', 'gitlab')).configured).toBe(false)
    expect(exchangeOf(t)).toBeUndefined()
    expect((await t.svc.outcomes('Wang@de.example.com')).gitlab).toMatchObject({
      reason: 'state-mismatch',
    })
    // A stray callback cannot spend the flow: its own answer still connects, exactly once.
    const real = await t.svc.callback('gitlab', flowId, { code: 'CODE', state: stateOf(url!) })
    expect(real).toEqual({ redirect: '/settings' })
    expect((await t.store.status('Wang@de.example.com', 'gitlab')).configured).toBe(true)
    const replay = await t.svc.callback('gitlab', flowId, { code: 'CODE', state: stateOf(url!) })
    expect(replay).toEqual({ redirect: '/' })
  })

  it('a callback with the right state but another flow cookie takes nothing', async () => {
    const t = make()
    const { url } = await t.svc.chain(ME, '/settings', 'gitlab')
    const out = await t.svc.callback('gitlab', 'someone-elses-flow', {
      code: 'CODE',
      state: stateOf(url!),
    })
    expect(out).toEqual({ redirect: '/' })
    expect((await t.store.status('Wang@de.example.com', 'gitlab')).configured).toBe(false)
  })

  it('a callback for a different connector than the flow is a state mismatch', async () => {
    const t = make()
    const { url, flowId } = await t.svc.chain(ME, '/', 'gitlab')
    await t.svc.callback('erpnext', flowId, { code: 'CODE', state: stateOf(url!) })
    expect((await t.store.status('Wang@de.example.com', 'erpnext')).configured).toBe(false)
    expect((await t.svc.outcomes('Wang@de.example.com')).gitlab).toMatchObject({
      reason: 'state-mismatch',
    })
  })

  it('an error= on the callback is recorded as denied', async () => {
    const t = make()
    const { url, flowId } = await t.svc.chain(ME, '/', 'gitlab')
    await t.svc.callback('gitlab', flowId, { error: 'access_denied', state: stateOf(url!) })
    expect((await t.svc.outcomes('Wang@de.example.com')).gitlab).toMatchObject({ reason: 'denied' })
  })

  it('exchanges the code with PKCE as a form post and stores the grant, replacing a manual row', async () => {
    const t = make()
    await t.store.provide(
      'Wang@de.example.com',
      'gitlab',
      { kind: 'manual', apiKey: 'PAT', apiSecret: '' },
      NOW,
    )
    const out = await connectFirst(t, 'gitlab')
    expect(out.redirect).toBe('/settings')

    const token = exchangeOf(t)!
    expect(token.url).toBe(`${GL}/oauth/token`)
    const form = formOf(token.init)
    expect(form).toMatchObject({
      grant_type: 'authorization_code',
      code: 'CODE',
      client_id: 'gl-id',
      client_secret: 'gl-client-secret',
      redirect_uri: 'https://wb.example/api/connectors/oauth/gitlab/callback',
    })
    expect(form.code_verifier).toBeTruthy()

    const stored = await t.store.resolve('Wang@de.example.com', 'gitlab')
    expect(stored).toMatchObject({
      kind: 'oauth',
      accessToken: 'GL-AT',
      refreshToken: 'GL-RT',
      accountEmail: 'wang@de.example.com',
      accountId: '7',
      origin: GL,
    })
    const expiresIn = Date.parse((stored as OAuthConnectorSecret).expiresAt) - Date.now()
    expect(expiresIn).toBeGreaterThan(7_100_000)
    expect((await t.svc.outcomes('Wang@de.example.com')).gitlab).toMatchObject({
      result: 'connected',
    })
    const rows = t.audit.list({})
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'connector.oauth.connect',
          target: 'gitlab',
          outcome: 'ok',
        }),
      ]),
    )
    expect(JSON.stringify(rows)).not.toMatch(/GL-AT|GL-RT|CODE|gl-client-secret/)
  })

  it('a token answer without a refresh token is a failed exchange', async () => {
    const t = make({
      over: { [`${GL}/oauth/token`]: () => json({ access_token: 'GL-AT', expires_in: 7200 }) },
    })
    await connectFirst(t, 'gitlab')
    expect((await t.store.status('Wang@de.example.com', 'gitlab')).configured).toBe(false)
    expect((await t.svc.outcomes('Wang@de.example.com')).gitlab).toMatchObject({
      reason: 'no-refresh-token',
    })
  })

  it('a failed identity lookup is its own reason, and the grant is revoked', async () => {
    const t = make({ over: { [`${GL}/api/v4/user`]: () => json({}, 500) } })
    await connectFirst(t, 'gitlab')
    expect((await t.store.status('Wang@de.example.com', 'gitlab')).configured).toBe(false)
    expect((await t.svc.outcomes('Wang@de.example.com')).gitlab).toMatchObject({
      reason: 'identity-lookup-failed',
    })
    expect(t.calls.map((c) => c.url)).toContain(`${GL}/oauth/revoke`)
  })

  it('a refused code exchange stores nothing and records exchange-failed', async () => {
    const t = make({ over: { [`${GL}/oauth/token`]: () => json({ error: 'invalid_grant' }, 400) } })
    await connectFirst(t, 'gitlab')
    expect((await t.store.status('Wang@de.example.com', 'gitlab')).configured).toBe(false)
    expect((await t.svc.outcomes('Wang@de.example.com')).gitlab).toMatchObject({
      reason: 'exchange-failed',
    })
  })

  // Review Focus 2: a shared browser still signed in to GitLab as a colleague.
  // Ruling: the other person's email is masked (first character, '***@', domain) before it reaches
  // the state store or the outcomes answer.
  it('identity mismatch revokes, stores nothing, records otherAccount masked', async () => {
    const state = new InMemoryOAuthStateStore()
    const record = jest.spyOn(state, 'recordOutcome')
    const t = make({
      state,
      over: { [`${GL}/api/v4/user`]: () => json({ id: 9, email: 'li@de.example.com' }) },
    })
    const out = await connectFirst(t, 'gitlab')
    expect(out.redirect).toBe('/settings')
    expect((await t.store.status('Wang@de.example.com', 'gitlab')).configured).toBe(false)
    const revoked = t.calls
      .filter((c) => c.url === `${GL}/oauth/revoke`)
      .map((c) => Object.fromEntries(new URLSearchParams(String(c.init?.body))))
    expect(revoked).toEqual(
      expect.arrayContaining([expect.objectContaining({ token: 'GL-AT', client_id: 'gl-id' })]),
    )
    expect((await t.svc.outcomes('Wang@de.example.com')).gitlab).toMatchObject({
      result: 'skipped',
      reason: 'identity-mismatch',
      otherAccount: 'l***@de.example.com',
    })
    expect(record).toHaveBeenCalledWith(
      'Wang@de.example.com',
      'gitlab',
      expect.objectContaining({ otherAccount: 'l***@de.example.com' }),
    )
    expect(JSON.stringify(record.mock.calls)).not.toContain('li@de.example.com')
    expect(JSON.stringify(await t.svc.outcomes('Wang@de.example.com'))).not.toContain(
      'li@de.example.com',
    )
    expect(
      t.audit.list({}).some((r) => r.action === 'connector.oauth.connect' && r.outcome === 'ok'),
    ).toBe(false)
  })

  it('a Frappe profile with a different email is a mismatch too', async () => {
    const t = make({
      over: {
        [`${ERP}${F}.openid_profile`]: () => json({ sub: 'Administrator', email: 'admin@x' }),
      },
    })
    await connectFirst(t, 'erpnext')
    expect((await t.store.status('Wang@de.example.com', 'erpnext')).configured).toBe(false)
    expect(t.calls.map((c) => c.url)).toContain(`${ERP}${F}.revoke_token`)
    expect((await t.svc.outcomes('Wang@de.example.com')).erpnext).toMatchObject({
      reason: 'identity-mismatch',
      otherAccount: 'a***@x',
    })
  })

  it('a verified secondary GitLab email matches', async () => {
    const t = make({
      over: {
        [`${GL}/api/v4/user`]: () => json({ id: 7, email: 'w.private@example.org' }),
        [`${GL}/api/v4/user/emails`]: () =>
          json([
            { id: 1, email: 'other@de.example.com', confirmed_at: null },
            { id: 2, email: 'WANG@de.example.com', confirmed_at: '2026-01-01T00:00:00Z' },
          ]),
      },
    })
    await connectFirst(t, 'gitlab')
    expect(await t.store.resolve('Wang@de.example.com', 'gitlab')).toMatchObject({
      accessToken: 'GL-AT',
    })
  })

  it('an unconfirmed secondary GitLab email does not match', async () => {
    const t = make({
      over: {
        [`${GL}/api/v4/user`]: () => json({ id: 7, email: 'w.private@example.org' }),
        [`${GL}/api/v4/user/emails`]: () =>
          json([{ id: 2, email: 'wang@de.example.com', confirmed_at: null }]),
      },
    })
    await connectFirst(t, 'gitlab')
    expect((await t.store.status('Wang@de.example.com', 'gitlab')).configured).toBe(false)
  })

  // Review Focus 4.
  it.each(['//evil.example', 'https://evil.example', '/\\evil', '/\t/evil.example'])(
    'returnTo %j redirects to "/"',
    async (returnTo) => {
      const t = make()
      const { flowId, url } = await t.svc.chain(ME, returnTo, 'gitlab')
      const out = await t.svc.callback('gitlab', flowId, { code: 'CODE', state: stateOf(url!) })
      expect(out.redirect).toBe('/')
    },
  )

  it("after gitlab connects, the callback redirects to erpnext's authorize URL when erpnext is pending", async () => {
    const t = make()
    const out = await connectFirst(t)
    expect(out.redirect).toContain(`${ERP}${F}.authorize?`)
    expect(out.next).toEqual({ flowId: expect.any(String), connector: 'erpnext' })
    expect(new URL(out.redirect).searchParams.get('redirect_uri')).toBe(
      'https://wb.example/api/connectors/oauth/erpnext/callback',
    )
    const done = await t.svc.callback('erpnext', out.next?.flowId, {
      code: 'CODE2',
      state: stateOf(out.redirect),
    })
    expect(done).toEqual({ redirect: '/settings' })
    expect(await t.store.resolve('Wang@de.example.com', 'erpnext')).toMatchObject({
      accessToken: 'ERP-AT',
    })
  })

  it('a skipped connector does not stop the chain', async () => {
    // The probe is answered as a system answers an unknown code; the real exchange fails.
    const t = make({
      over: {
        [`${GL}/oauth/token`]: (init) =>
          formOf(init).code === 'CODE' ? json({}, 500) : json({ error: 'invalid_grant' }, 400),
      },
    })
    const out = await connectFirst(t)
    expect(out.redirect).toContain(`${ERP}${F}.authorize?`)
  })

  it('an interrupted connector is not offered again by the automatic chain for 12 h, but is with only', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] })
    const t = make({ env: { ...ENV, ERPNEXT_OAUTH_CLIENT_ID: '' } })
    // The person reaches GitLab's sign-in page and closes the tab: no callback ever arrives.
    expect((await t.svc.chain(ME, '/')).url).toContain(`${GL}/oauth/authorize`)
    expect((await t.svc.outcomes('Wang@de.example.com')).gitlab).toMatchObject({
      reason: 'interrupted',
    })

    expect(await t.svc.chain(ME, '/')).toEqual({ url: null, reason: 'in-cooldown' })
    expect((await t.svc.chain(ME, '/', 'gitlab')).url).toContain(`${GL}/oauth/authorize`)

    jest.setSystemTime(Date.now() + 12 * HOUR + 1_000)
    expect((await t.svc.chain(ME, '/')).url).toContain(`${GL}/oauth/authorize`)
  })

  // Spec addendum: Disconnect stops the automatic reconnect until the person presses Connect.
  it('a disconnected connector is skipped by the automatic chain until Connect names it', async () => {
    const t = make()
    await t.flows.markDisconnected('Wang@de.example.com', 'gitlab')
    expect((await t.svc.chain(ME, '/')).url).toContain(`${ERP}${F}.authorize?`)
    expect(await t.flows.isDisconnected('Wang@de.example.com', 'gitlab')).toBe(true)
    expect((await t.svc.chain(ME, '/', 'gitlab')).url).toContain(`${GL}/oauth/authorize`)
    expect(await t.flows.isDisconnected('Wang@de.example.com', 'gitlab')).toBe(false)
  })

  // E2: a deploy restarts the process; the person's Disconnect and the cooldown must survive it.
  it('a Disconnect and a cooldown survive a restart on the same state store', async () => {
    const state = new InMemoryOAuthStateStore()
    const first = make({ state })
    await first.flows.markDisconnected('Wang@de.example.com', 'gitlab')
    expect((await first.svc.chain(ME, '/')).url).toContain(`${ERP}${F}.authorize?`)
    // The person closes the ERPNext tab: erpnext is now interrupted, gitlab disconnected.
    const restarted = make({ state })
    expect(await restarted.svc.chain(ME, '/')).toEqual({ url: null, reason: 'in-cooldown' })
    expect((await restarted.svc.outcomes('Wang@de.example.com')).erpnext).toMatchObject({
      reason: 'interrupted',
    })
  })

  // E25: one pending flow per person and connector; two tabs on two connectors do not collide.
  it('two interleaved chains: each callback finds its own flow', async () => {
    const t = make()
    const gl = await t.svc.chain(ME, '/a', 'gitlab')
    const erp = await t.svc.chain(ME, '/b', 'erpnext')
    const erpDone = await t.svc.callback('erpnext', erp.flowId, {
      code: 'C2',
      state: stateOf(erp.url!),
    })
    const glDone = await t.svc.callback('gitlab', gl.flowId, {
      code: 'C1',
      state: stateOf(gl.url!),
    })
    expect([glDone.redirect, erpDone.redirect]).toEqual(['/a', '/b'])
    expect((await t.store.status('Wang@de.example.com', 'gitlab')).configured).toBe(true)
    expect((await t.store.status('Wang@de.example.com', 'erpnext')).configured).toBe(true)
  })

  it('a second Connect of the same connector replaces the first pending flow', async () => {
    const t = make()
    const first = await t.svc.chain(ME, '/', 'gitlab')
    const second = await t.svc.chain(ME, '/', 'gitlab')
    expect(t.flows.held(first.flowId)).toBeUndefined()
    expect(t.flows.held(second.flowId)).toBeDefined()
    const stale = await t.svc.callback('gitlab', first.flowId, {
      code: 'C',
      state: stateOf(first.url!),
    })
    expect(stale).toEqual({ redirect: '/' })
  })

  // E13: a null url says why, and a store that cannot seal sends nobody to the system.
  it('a null url carries the reason', async () => {
    const t = make({ env: { ...ENV, GITLAB_OAUTH_CLIENT_SECRET: '' } })
    expect(await t.svc.chain(ME, '/', 'gitlab')).toEqual({ url: null, reason: 'not-configured' })
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] })
    await t.svc.chain(ME, '/')
    expect(await t.svc.chain(ME, '/')).toEqual({ url: null, reason: 'in-cooldown' })
  })

  it('a store without a master key is skipped with storage-unavailable before any redirect', async () => {
    const t = make()
    jest.spyOn(t.store, 'writable').mockReturnValue(false)
    expect(await t.svc.chain(ME, '/')).toEqual({ url: null, reason: 'storage-unavailable' })
    expect(await t.svc.chain(ME, '/', 'gitlab')).toEqual({
      url: null,
      reason: 'storage-unavailable',
    })
    expect(t.calls).toEqual([])
    expect(await t.svc.outcomes('Wang@de.example.com')).toEqual({})
  })

  it('a store failure while saving the grant is storage-unavailable, and the grant is revoked', async () => {
    const t = make()
    jest.spyOn(t.store, 'provide').mockRejectedValue(new Error('connection terminated'))
    await connectFirst(t, 'gitlab')
    expect((await t.svc.outcomes('Wang@de.example.com')).gitlab).toMatchObject({
      reason: 'storage-unavailable',
    })
    expect(t.calls.map((c) => c.url)).toContain(`${GL}/oauth/revoke`)
  })

  // E16: a rejected client is found by the probe, before anyone is sent to the system.
  it('the chain does not redirect to a system that rejects the client', async () => {
    const t = make({
      over: { [`${GL}/oauth/token`]: () => json({ error: 'invalid_client' }, 401) },
    })
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    expect(await t.svc.chain(ME, '/', 'gitlab')).toEqual({ url: null, reason: 'client-rejected' })
    expect((await t.svc.chain(ME, '/')).url).toContain(`${ERP}${F}.authorize?`)
    expect(await t.svc.clientRejected('gitlab')).toBe(true)
    const probe = formOf(t.calls.find((c) => c.url === `${GL}/oauth/token`)?.init)
    expect(probe).toMatchObject({
      grant_type: 'authorization_code',
      client_id: 'gl-id',
      redirect_uri: 'https://wb.example/api/connectors/oauth/gitlab/callback',
    })
  })

  // E25: a burst of logins costs one probe per connector; a settings change probes again.
  it('reuses a probe result for 30 s under the same settings version', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] })
    const t = make()
    const probes = () => t.calls.filter((c) => c.url === `${GL}/oauth/token`).length
    await t.svc.chain(ME, '/', 'gitlab')
    await t.svc.chain(ME, '/', 'gitlab')
    expect(probes()).toBe(1)
    t.settings.apply({
      key: 'GITLAB_OAUTH_CLIENT_ID',
      value: 'gl-id-2',
      updatedAt: NOW,
      updatedBy: 'admin',
    })
    await t.svc.chain(ME, '/', 'gitlab')
    expect(probes()).toBe(2)
    jest.setSystemTime(Date.now() + 30_001)
    await t.svc.chain(ME, '/', 'gitlab')
    expect(probes()).toBe(3)
  })

  // N5: the rejected-client flag is shared state (connector_oauth_state under a sentinel owner), so
  // the page of every process shows the same, a restart keeps it, and every green answer clears it.
  describe('the rejected-client flag', () => {
    const rejecting = { [`${GL}/oauth/token`]: () => json({ error: 'invalid_client' }, 401) }
    beforeEach(() => jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined))

    it('a rejection seen by one process is seen by another on its first read, and after a restart', async () => {
      const state = new InMemoryOAuthStateStore()
      const worker = make({ state, over: rejecting })
      const api = make({ state })
      await worker.svc.refresh('a@de.example.com', 'gitlab', oauthGrant()).catch(() => undefined)
      expect(await api.svc.clientRejected('gitlab')).toBe(true)
      expect(await api.svc.clientRejected('erpnext')).toBe(false)
      expect(await make({ state }).svc.clientRejected('gitlab')).toBe(true)
    })

    it('noteClientProbe raises the flag on a rejection and clears it in every process on ok', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] })
      const state = new InMemoryOAuthStateStore()
      const a = make({ state })
      const b = make({ state })
      await a.svc.noteClientProbe('gitlab', false)
      expect(await a.svc.clientRejected('gitlab')).toBe(true)
      expect(await b.svc.clientRejected('gitlab')).toBe(true)
      await b.svc.noteClientProbe('gitlab', true)
      expect(await b.svc.clientRejected('gitlab')).toBe(false)
      // `a` answers from its own copy while it is younger than 10 s, and reads the shared state after.
      expect(await a.svc.clientRejected('gitlab')).toBe(true)
      jest.setSystemTime(Date.now() + 10_001)
      expect(await a.svc.clientRejected('gitlab')).toBe(false)
    })

    it('an ok chain probe clears it', async () => {
      const t = make()
      await t.svc.noteClientProbe('gitlab', false)
      expect((await t.svc.chain(ME, '/', 'gitlab')).url).toContain(`${GL}/oauth/authorize`)
      expect(await make({ state: t.state }).svc.clientRejected('gitlab')).toBe(false)
    })

    it('an ok token answer clears it', async () => {
      const t = make()
      await t.svc.noteClientProbe('gitlab', false)
      await t.svc.refresh('a@de.example.com', 'gitlab', oauthGrant())
      expect(await t.svc.clientRejected('gitlab')).toBe(false)
      expect(await make({ state: t.state }).svc.clientRejected('gitlab')).toBe(false)
    })

    it("a save of the connector's client keys clears it, even with the same value; other keys do not", async () => {
      const t = make()
      await t.svc.noteClientProbe('gitlab', false)
      const save = (key: 'ERPNEXT_OAUTH_CLIENT_ID' | 'GITLAB_BASE_URL', value: string) =>
        t.settings.apply({ key, value, updatedAt: NOW, updatedBy: 'admin' })
      save('ERPNEXT_OAUTH_CLIENT_ID', 'erp-id-2')
      expect(await t.svc.clientRejected('gitlab')).toBe(true)
      save('GITLAB_BASE_URL', GL)
      expect(await t.svc.clientRejected('gitlab')).toBe(false)
    })

    it('a state store that cannot be written does not change what a refresh answers', async () => {
      const state = new InMemoryOAuthStateStore()
      jest.spyOn(state, 'setClientRejection').mockRejectedValue(new Error('connection terminated'))
      const t = make({ state, over: rejecting })
      await expect(
        t.svc.refresh('a@de.example.com', 'gitlab', oauthGrant()),
      ).rejects.toBeInstanceOf(ClientRejectedError)
    })
  })

  // E17: the anti-goal's own scenario is findable in the activity view.
  it('every skipped callback leaves a denied audit row with the reason only', async () => {
    const t = make({
      over: { [`${GL}/api/v4/user`]: () => json({ id: 9, email: 'li@de.example.com' }) },
    })
    await connectFirst(t, 'gitlab')
    const { url, flowId } = await t.svc.chain(ME, '/', 'erpnext')
    await t.svc.callback('erpnext', flowId, { error: 'access_denied', state: stateOf(url!) })
    const denied = t.audit.list({}).filter((r) => r.outcome === 'denied')
    expect(denied).toEqual([
      expect.objectContaining({
        actor: 'Wang@de.example.com',
        action: 'connector.oauth.connect',
        target: 'gitlab',
        detail: { reason: 'identity-mismatch' },
      }),
      expect.objectContaining({ target: 'erpnext', detail: { reason: 'denied' } }),
    ])
    expect(JSON.stringify(denied)).not.toMatch(/li@example\.de|GL-AT|GL-RT|CODE/)
  })

  it('a Connect is audited as connector.oauth.start; the automatic chain is not', async () => {
    const t = make()
    await t.svc.chain(ME, '/')
    await t.svc.chain(ME, '/', 'erpnext')
    const starts = t.audit.list({}).filter((r) => r.action === 'connector.oauth.start')
    expect(starts).toEqual([expect.objectContaining({ target: 'erpnext', outcome: 'ok' })])
  })

  it('a successful connect is logged by connector and owner pseudonym, without a token', async () => {
    const t = make()
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    await connectFirst(t, 'gitlab')
    const logged = JSON.stringify(log.mock.calls)
    expect(logged).toContain('connector connected')
    expect(logged).toContain('gitlab')
    expect(logged).toContain(userRef('Wang@de.example.com'))
    expect(logged).not.toContain('Wang@de.example.com')
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/GL-AT|GL-RT|CODE/)
  })

  it('clientConfigured answers whether the connector has an OAuth client right now', () => {
    const t = make({ env: { ...ENV, ERPNEXT_OAUTH_CLIENT_SECRET: '' } })
    expect(t.svc.clientConfigured('gitlab')).toBe(true)
    expect(t.svc.clientConfigured('erpnext')).toBe(false)
  })

  it('only offers a connector that already holds a manual token or a grant', async () => {
    const t = make()
    await t.store.provide('Wang@de.example.com', 'gitlab', oauthGrant(), NOW)
    expect((await t.svc.chain(ME, '/', 'gitlab')).url).toContain(`${GL}/oauth/authorize`)
  })

  it('outcomes never carry a token, a code or a client secret', async () => {
    const t = make()
    await connectFirst(t)
    expect(JSON.stringify(await t.svc.outcomes('Wang@de.example.com'))).not.toMatch(
      /GL-AT|GL-RT|CODE|gl-client-secret/,
    )
  })

  describe('refresh', () => {
    it('posts the refresh token and returns the renewed grant', async () => {
      const t = make({
        over: {
          [`${GL}/oauth/token`]: () =>
            json({ access_token: 'AT-2', refresh_token: 'RT-2', expires_in: 7200 }),
        },
      })
      const renewed = await t.svc.refresh('Wang@de.example.com', 'gitlab', oauthGrant('AT-1'))
      expect(renewed).toMatchObject({
        kind: 'oauth',
        accessToken: 'AT-2',
        refreshToken: 'RT-2',
        accountEmail: 'wang@de.example.com',
        accountId: '7',
      })
      expect(renewed.needsReconnect).toBeUndefined()
      const form = Object.fromEntries(new URLSearchParams(String(t.calls[0].init?.body)))
      expect(form).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'RT' })
    })

    it('keeps the grant bound to its host', async () => {
      const t = make()
      expect(
        await t.svc.refresh('Wang@de.example.com', 'gitlab', { ...oauthGrant(), origin: GL }),
      ).toMatchObject({ origin: GL })
    })

    // E5: the refresh token and the client secret never go to a host the grant was not issued by.
    it('refuses to send a grant of another host to the token endpoint', async () => {
      const t = make()
      const err = await t.svc
        .refresh('Wang@de.example.com', 'gitlab', {
          ...oauthGrant(),
          origin: 'https://old.example',
        })
        .catch((e) => e)
      expect(err).toBeInstanceOf(Error)
      expect(t.calls).toEqual([])
    })

    it('keeps the old refresh token when the answer carries none', async () => {
      const t = make({
        over: { [`${ERP}${F}.get_token`]: () => json({ access_token: 'AT-2', expires_in: 60 }) },
      })
      expect(await t.svc.refresh('Wang@de.example.com', 'erpnext', oauthGrant())).toMatchObject({
        accessToken: 'AT-2',
        refreshToken: 'RT',
      })
    })

    it.each([400, 401])('a %d answer is a refused grant', async (status) => {
      const t = make({
        over: { [`${GL}/oauth/token`]: () => json({ error: 'invalid_grant' }, status) },
      })
      await expect(
        t.svc.refresh('Wang@de.example.com', 'gitlab', oauthGrant()),
      ).rejects.toBeInstanceOf(GrantRefusedError)
    })

    // E9: a wrong or rotated client secret is not the person's grant being refused.
    it.each<[string, Handler]>([
      ['a 401 invalid_client', () => json({ error: 'invalid_client' }, 401)],
      ['a 400 unauthorized_client', () => json({ error: 'unauthorized_client' }, 400)],
      ['a 401 without a readable body', () => new Response('nope', { status: 401 })],
    ])('%s is a rejected client, not a refused grant', async (_, handler) => {
      const t = make({ over: { [`${GL}/oauth/token`]: handler } })
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      await expect(
        t.svc.refresh('Wang@de.example.com', 'gitlab', oauthGrant()),
      ).rejects.toBeInstanceOf(ClientRejectedError)
      expect(await t.svc.clientRejected('gitlab')).toBe(true)
      expect(await t.svc.clientRejected('erpnext')).toBe(false)
    })

    it.each<[string, Handler]>([
      ['a Frappe 401 invalid_grant', () => json({ error: 'invalid_grant' }, 401)],
      ['a 400 without a readable body', () => new Response('', { status: 400 })],
    ])('%s is a refused grant', async (_, handler) => {
      const t = make({ over: { [`${ERP}${F}.get_token`]: handler } })
      await expect(
        t.svc.refresh('Wang@de.example.com', 'erpnext', oauthGrant()),
      ).rejects.toBeInstanceOf(GrantRefusedError)
    })

    it('a rejected client is logged at error once per connector and settings version', async () => {
      const t = make({
        over: { [`${GL}/oauth/token`]: () => json({ error: 'invalid_client' }, 401) },
      })
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      await t.svc.refresh('a@de.example.com', 'gitlab', oauthGrant()).catch(() => undefined)
      await t.svc.refresh('b@de.example.com', 'gitlab', oauthGrant()).catch(() => undefined)
      expect(error).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(error.mock.calls)).toContain('gitlab')
      expect(JSON.stringify(error.mock.calls)).not.toMatch(/gl-client-secret|RT/)
      t.settings.apply({
        key: 'GITLAB_OAUTH_CLIENT_SECRET',
        value: 'gl-client-secret-2',
        updatedAt: NOW,
        updatedBy: 'admin',
      })
      expect(await t.svc.clientRejected('gitlab')).toBe(false)
      await t.svc.refresh('a@de.example.com', 'gitlab', oauthGrant()).catch(() => undefined)
      expect(error).toHaveBeenCalledTimes(2)
    })

    // E17: a refused or rejected refresh is findable in the activity view.
    it('a refused and a rejected refresh each leave an error audit row without a token', async () => {
      const t = make({
        over: {
          [`${GL}/oauth/token`]: () => json({ error: 'invalid_grant' }, 400),
          [`${ERP}${F}.get_token`]: () => json({ error: 'invalid_client' }, 401),
        },
      })
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      await t.svc
        .refresh('Wang@de.example.com', 'gitlab', oauthGrant('AT-1'))
        .catch(() => undefined)
      await t.svc
        .refresh('Wang@de.example.com', 'erpnext', oauthGrant('AT-1'))
        .catch(() => undefined)
      const rows = t.audit.list({}).filter((r) => r.action === 'connector.oauth.refresh')
      expect(rows).toEqual([
        expect.objectContaining({
          actor: 'Wang@de.example.com',
          target: 'gitlab',
          outcome: 'error',
          detail: { reason: 'refused' },
        }),
        expect.objectContaining({
          target: 'erpnext',
          outcome: 'error',
          detail: { reason: 'client-rejected' },
        }),
      ])
      expect(JSON.stringify(rows)).not.toMatch(/AT-1|"RT"|client-secret/)
    })

    it.each<[string, Handler]>([
      ['a 503', () => json({}, 503)],
      ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
    ])('%s is transient, not a refusal, and names no token', async (_, handler) => {
      const t = make({ over: { [`${GL}/oauth/token`]: handler } })
      const err = await t.svc
        .refresh('Wang@de.example.com', 'gitlab', oauthGrant('AT-1'))
        .catch((e) => e)
      expect(err).toBeInstanceOf(Error)
      expect(err).not.toBeInstanceOf(GrantRefusedError)
      expect(String(err)).not.toMatch(/AT-1|RT|gl-client-secret/)
    })
  })

  // E10: RFC 7009 lets a system keep the refresh token when only the access token is revoked, and
  // GitLab refresh tokens do not expire. Every revoke revokes both, refresh token first.
  const revokes = (t: ReturnType<typeof make>, url = `${GL}/oauth/revoke`) =>
    t.calls
      .filter((c) => c.url === url)
      .map((c) => Object.fromEntries(new URLSearchParams(String(c.init?.body))))
      .map(({ token, token_type_hint }) => ({ token, token_type_hint }))

  it('revokeGrant revokes the refresh token and then the access token', async () => {
    const t = make()
    expect(await t.svc.revokeGrant('gitlab', oauthGrant('AT-1'))).toBe('revoked')
    expect(revokes(t)).toEqual([
      { token: 'RT', token_type_hint: 'refresh_token' },
      { token: 'AT-1', token_type_hint: 'access_token' },
    ])
  })

  it('a revoke the system answers with 400 is logged at warn with connector and status', async () => {
    const t = make({
      over: { [`${GL}/oauth/revoke`]: () => json({ error: 'invalid_request' }, 400) },
    })
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    expect(await t.svc.revokeGrant('gitlab', oauthGrant('AT-1'))).toBe('failed')
    const logged = JSON.stringify(warn.mock.calls)
    expect(logged).toContain('gitlab')
    expect(logged).toContain('400')
    expect(logged).not.toMatch(/AT-1|"RT"|gl-client-secret/)
  })

  it('a discarded grant has both its tokens revoked', async () => {
    const t = make({
      over: { [`${GL}/api/v4/user`]: () => json({ id: 9, email: 'li@de.example.com' }) },
    })
    await connectFirst(t, 'gitlab')
    expect(revokes(t)).toEqual([
      { token: 'GL-RT', token_type_hint: 'refresh_token' },
      { token: 'GL-AT', token_type_hint: 'access_token' },
    ])
  })

  it('a Connect over an existing grant revokes the replaced grant after storing the new one', async () => {
    const t = make()
    await t.store.provide(
      'Wang@de.example.com',
      'gitlab',
      { ...oauthGrant('AT-OLD'), origin: GL },
      NOW,
    )
    await connectFirst(t, 'gitlab')
    expect(await t.store.resolve('Wang@de.example.com', 'gitlab')).toMatchObject({
      accessToken: 'GL-AT',
    })
    expect(revokes(t)).toEqual([
      { token: 'RT', token_type_hint: 'refresh_token' },
      { token: 'AT-OLD', token_type_hint: 'access_token' },
    ])
  })

  it('revokeGrant never sends a grant of another host to the current one', async () => {
    const t = make()
    expect(
      await t.svc.revokeGrant('gitlab', { ...oauthGrant(), origin: 'https://old.example' }),
    ).toBe('other-host')
    expect(t.calls).toEqual([])
  })

  it('revokeGrant without an OAuth client sends nothing and says so', async () => {
    const t = make({ env: { GITLAB_BASE_URL: GL } })
    expect(await t.svc.revokeGrant('gitlab', oauthGrant())).toBe('no-client')
    expect(t.calls).toEqual([])
  })

  it('revokeGrant is best effort: an unreachable system does not throw', async () => {
    const t = make({ over: { [`${GL}/oauth/revoke`]: () => Promise.reject(new TypeError('x')) } })
    await expect(t.svc.revokeGrant('gitlab', oauthGrant())).resolves.toBe('failed')
  })
})

describe('maskEmail', () => {
  it('keeps the first character and the domain only', () => {
    expect(maskEmail('jane.doe@example.com')).toBe('j***@example.com')
    expect(maskEmail('a@b@x.de')).toBe('a***@x.de')
    expect(maskEmail('@x.de')).toBe('***')
    expect(maskEmail('no-at-sign')).toBe('***')
  })
})
