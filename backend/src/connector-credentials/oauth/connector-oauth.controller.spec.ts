import { BadRequestException, Logger, UnauthorizedException } from '@nestjs/common'
import type { Request, Response } from 'express'
import { AuditStore } from '../../core/audit/audit.store'
import { AuthService } from '../../core/governance/auth.service'
import { GovernanceService } from '../../core/governance/governance.service'
import { PUBLIC_KIND_KEY } from '../../core/governance/public.decorator'
import { IntegrationSettings } from '../../core/settings/integration-settings'
import { InMemoryConnectorCredentialStore } from '../connector-credential'
import { ConnectorOAuthController } from './connector-oauth.controller'
import { ConnectorOAuthService } from './connector-oauth.service'
import { OAuthFlowStore } from './oauth-flow-store'

const GL = 'https://gitlab.example'
const BEARER = 'Bearer demo-wang'

function make() {
  const auth = new AuthService()
  auth.register('demo-wang', { username: 'wang@de.example.com', role: 'CN Developer', side: 'CN' })
  const audit = new AuditStore()
  const gov = new GovernanceService(audit)
  gov.registerWrite('connector.oauth.connect')
  const settings = new IntegrationSettings([], {
    GITLAB_BASE_URL: GL,
    GITLAB_OAUTH_CLIENT_ID: 'gl-id',
    GITLAB_OAUTH_CLIENT_SECRET: 'gl-client-secret',
  })
  const fetchFn = jest.fn(async (input: string | URL | Request) => {
    const url = String(input)
    if (url === GL) return new Response('', { status: 302 })
    if (url === `${GL}/oauth/token`) {
      return Response.json({ access_token: 'GL-AT', refresh_token: 'GL-RT', expires_in: 7200 })
    }
    if (url === `${GL}/api/v4/user`) return Response.json({ id: 7, email: 'wang@de.example.com' })
    if (url === `${GL}/api/v4/user/emails`) return Response.json([])
    throw new TypeError('fetch failed')
  })
  const store = new InMemoryConnectorCredentialStore()
  const svc = new ConnectorOAuthService(
    store,
    settings,
    gov,
    new OAuthFlowStore(),
    audit,
    fetchFn as unknown as typeof fetch,
    { OIDC_REDIRECT_URI: 'https://wb.example/api/auth/oidc/callback' },
  )
  return { ctrl: new ConnectorOAuthController(auth, svc), store }
}

function fakeRes() {
  const cookies: Record<string, { value: string; opts: Record<string, unknown> }> = {}
  const cleared: string[] = []
  let redirected = ''
  const res = {
    cookie: (name: string, value: string, opts: Record<string, unknown>) => {
      cookies[name] = { value, opts }
    },
    clearCookie: (name: string) => {
      cleared.push(name)
      delete cookies[name]
    },
    redirect: (url: string) => {
      redirected = url
    },
  }
  return { res: res as unknown as Response, cookies, cleared, redirect: () => redirected }
}

const reqWith = (cookies: Record<string, string>, host = 'evil.example') =>
  ({ cookies, headers: { host }, url: '/' }) as unknown as Request

// A skipped connector and a failed revoke are logged at warn on purpose; silenced here so the
// output stays pristine (connector-access.service.spec.ts does the same).
beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined))
afterEach(() => jest.restoreAllMocks())

describe('ConnectorOAuthController', () => {
  it('chain authenticates by bearer, sets an httpOnly Lax flow cookie and returns only the url', async () => {
    const { ctrl } = make()
    const r = fakeRes()
    const out = await ctrl.chain({ returnTo: '/settings' }, r.res, BEARER)
    expect(Object.keys(out)).toEqual(['url'])
    expect(out.url).toContain(`${GL}/oauth/authorize?`)
    const [cookie] = Object.values(r.cookies)
    expect(cookie.opts).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/' })
    expect(cookie.value).not.toBe('')
  })

  it('chain sets the flow cookie without Secure in production behind an http callback', async () => {
    const saved = { env: process.env.NODE_ENV, uri: process.env.OIDC_REDIRECT_URI }
    process.env.NODE_ENV = 'production'
    process.env.OIDC_REDIRECT_URI = 'http://gitlab.example.com:8080/api/auth/oidc/callback'
    try {
      const { ctrl } = make()
      const r = fakeRes()
      await ctrl.chain({ returnTo: '/settings' }, r.res, BEARER)
      expect(Object.values(r.cookies)[0].opts.secure).toBe(false)
    } finally {
      process.env.NODE_ENV = saved.env
      if (saved.uri === undefined) delete process.env.OIDC_REDIRECT_URI
      else process.env.OIDC_REDIRECT_URI = saved.uri
    }
  })

  it('chain refuses an unauthenticated caller before it looks at the body', async () => {
    const { ctrl } = make()
    await expect(ctrl.chain(null, fakeRes().res, undefined)).rejects.toBeInstanceOf(
      UnauthorizedException,
    )
  })

  it('chain parses its body', async () => {
    const { ctrl } = make()
    await expect(
      ctrl.chain({ returnTo: '/', only: 'jira' }, fakeRes().res, BEARER),
    ).rejects.toBeInstanceOf(BadRequestException)
  })

  it('chain sets no cookie when nothing is to be connected', async () => {
    const { ctrl, store } = make()
    await store.provide(
      'wang@de.example.com',
      'gitlab',
      {
        kind: 'oauth',
        accessToken: 'a',
        refreshToken: 'r',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        accountEmail: 'wang@de.example.com',
        accountId: '7',
      },
      '2026-10-21T00:00:00.000Z',
    )
    const r = fakeRes()
    expect(await ctrl.chain({ returnTo: '/' }, r.res, BEARER)).toEqual({
      url: null,
      reason: 'not-configured',
    })
    expect(r.cookies).toEqual({})
  })

  it('the redirect_uri uses the origin of OIDC_REDIRECT_URI, not the Host header', async () => {
    const { ctrl } = make()
    const r = fakeRes()
    const { url } = await ctrl.chain({ returnTo: '/', only: 'gitlab' }, r.res, BEARER)
    expect(new URL(url!).searchParams.get('redirect_uri')).toBe(
      'https://wb.example/api/connectors/oauth/gitlab/callback',
    )
    const [name] = Object.keys(r.cookies)
    const cb = fakeRes()
    const state = new URL(url!).searchParams.get('state')
    await ctrl.callback(
      'gitlab',
      { code: 'CODE', state },
      reqWith({ [name]: r.cookies[name].value }),
      cb.res,
    )
    expect(cb.redirect()).toBe('/')
    expect(cb.redirect()).not.toContain('evil.example')
  })

  it('callback is public and authenticates by the flow cookie alone', async () => {
    expect(Reflect.getMetadata(PUBLIC_KIND_KEY, ConnectorOAuthController.prototype.callback)).toBe(
      'login',
    )
    const { ctrl, store } = make()
    const r = fakeRes()
    const { url } = await ctrl.chain({ returnTo: '/settings', only: 'gitlab' }, r.res, BEARER)
    const state = new URL(url!).searchParams.get('state')
    // Without the cookie the state alone proves nothing.
    const bare = fakeRes()
    await ctrl.callback('gitlab', { code: 'CODE', state }, reqWith({}), bare.res)
    expect(bare.redirect()).toBe('/')
    expect((await store.status('wang@de.example.com', 'gitlab')).configured).toBe(false)
  })

  it('callback connects, clears the flow cookie and redirects to returnTo', async () => {
    const { ctrl, store } = make()
    const r = fakeRes()
    const { url } = await ctrl.chain({ returnTo: '/settings', only: 'gitlab' }, r.res, BEARER)
    const [name] = Object.keys(r.cookies)
    const cb = fakeRes()
    await ctrl.callback(
      'gitlab',
      { code: 'CODE', state: new URL(url!).searchParams.get('state') },
      reqWith({ [name]: r.cookies[name].value }),
      cb.res,
    )
    expect(cb.redirect()).toBe('/settings')
    expect(cb.cleared).toContain(name)
    expect((await store.status('wang@de.example.com', 'gitlab')).configured).toBe(true)
  })

  it('a malformed callback query is a state mismatch, never a dead end', async () => {
    const { ctrl } = make()
    const r = fakeRes()
    await ctrl.chain({ returnTo: '/settings', only: 'gitlab' }, r.res, BEARER)
    const [name] = Object.keys(r.cookies)
    const cb = fakeRes()
    await ctrl.callback(
      'gitlab',
      { code: ['a', 'b'], state: ['x'] },
      reqWith({ [name]: r.cookies[name].value }),
      cb.res,
    )
    expect(cb.redirect()).toBe('/settings')
    expect((await ctrl.outcomes(BEARER)).gitlab).toMatchObject({ reason: 'state-mismatch' })
  })

  // E25: one cookie per connector, and a callback that is not the flow's answer leaves the cookie.
  it('names the flow cookie per connector and keeps it on a stray callback', async () => {
    const { ctrl } = make()
    const r = fakeRes()
    const { url } = await ctrl.chain({ returnTo: '/settings', only: 'gitlab' }, r.res, BEARER)
    expect(Object.keys(r.cookies)).toEqual(['connector_oauth_flow_gitlab'])
    const req = reqWith({
      connector_oauth_flow_gitlab: r.cookies.connector_oauth_flow_gitlab.value,
    })
    const stray = fakeRes()
    await ctrl.callback('gitlab', { code: 'CODE', state: 'forged' }, req, stray.res)
    expect(stray.cleared).toEqual([])
    const real = fakeRes()
    await ctrl.callback(
      'gitlab',
      { code: 'CODE', state: new URL(url!).searchParams.get('state') },
      req,
      real.res,
    )
    expect(real.cleared).toEqual(['connector_oauth_flow_gitlab'])
    expect(real.redirect()).toBe('/settings')
  })

  it("outcomes answers the caller's own last outcome per connector", async () => {
    const { ctrl } = make()
    await ctrl.chain({ returnTo: '/' }, fakeRes().res, BEARER)
    expect(await ctrl.outcomes(BEARER)).toEqual({
      gitlab: expect.objectContaining({ result: 'skipped', reason: 'interrupted' }),
    })
    expect(() => ctrl.outcomes(undefined)).toThrow(UnauthorizedException)
  })
})
