// oidc.controller.ts pulls in oidc.service.ts, which imports the real (ESM-only) 'openid-client'
// package — Jest's CJS transform can't load it. This suite fakes OidcService entirely, so a stub is
// enough to keep the module graph requireable; see oidc.service.spec.ts for the behavioral mock.
jest.mock('openid-client', () => ({}))

import { Logger } from '@nestjs/common'
import { OidcController } from './oidc.controller'

function fakeRes() {
  return {
    cookies: {} as Record<string, unknown>,
    cookieOpts: {} as Record<string, { secure?: boolean }>,
    cleared: [] as string[],
    redirected: '' as string,
    cookie(name: string, value: unknown, opts: { secure?: boolean } = {}) {
      this.cookies[name] = value
      this.cookieOpts[name] = opts
    },
    clearCookie(name: string) {
      this.cleared.push(name)
    },
    redirect(url: string) {
      this.redirected = url
    },
  }
}

const profile = { username: 'p@de.example.com', name: 'P', role: 'Viewer', side: 'DE' as const }

function controller(overrides: Partial<Record<string, unknown>> = {}) {
  const svc = {
    enabled: () => true,
    config: () => ({
      enabled: true,
      domainSides: { 'de.example.com': 'DE' },
      groupSides: { '/workbench-demo/side-cn': 'CN', '/workbench-demo/side-de': 'DE' },
      redirectUri: 'http://localhost:5173/api/auth/oidc/callback',
    }),
    startUrl: jest.fn(async () => ({ url: 'https://login/authorize', flowId: 'F1' })),
    handleCallback: jest.fn(async (_flowId: string | undefined, _url: URL) => ({
      email: 'p@de.example.com',
      name: 'P',
      groups: ['/workbench-demo/ai-workbench-admins'],
    })),
    issueTicket: jest.fn(() => 'TICKET'),
    redeemTicket: jest.fn(() => profile),
    ...overrides,
  }
  const store = {
    upsertSsoAccount: jest.fn(async () => profile),
    openSession: jest.fn(() => 'SESSION-TOKEN'),
    isMemberArchived: jest.fn(async () => false),
  }
  const groupRoles = {
    mapping: jest.fn(async () => ({ '/workbench-demo/ai-workbench-admins': 'Admin' })),
  }
  const users = (overrides.users as Record<string, unknown> | undefined) ?? {
    ensureFromSso: jest.fn(async () => undefined),
  }
  return {
    ctrl: new OidcController(svc as never, store as never, groupRoles as never, users as never),
    svc,
    store,
    groupRoles,
    users,
  }
}

describe('OidcController', () => {
  it('GET enabled reflects the service flag and the password sign-in switch', () => {
    expect(controller().ctrl.enabled()).toEqual({ enabled: true, localLogin: true })
  })

  it('start sets the flow cookie and redirects to the authorize URL', async () => {
    const { ctrl } = controller()
    const res = fakeRes()
    await ctrl.start(res as never)
    expect(res.cookies['oidc_flow']).toBe('F1')
    expect(res.redirected).toBe('https://login/authorize')
  })

  it('start sets the flow cookie without Secure in production behind an http callback', async () => {
    const env = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      const { ctrl } = controller()
      const res = fakeRes()
      await ctrl.start(res as never)
      expect(res.cookieOpts['oidc_flow'].secure).toBe(false)
    } finally {
      process.env.NODE_ENV = env
    }
  })

  it('callback provisions an allowed user, sets a ticket cookie, redirects to the landing', async () => {
    const { ctrl, store } = controller()
    const res = fakeRes()
    const req = { cookies: { oidc_flow: 'F1' }, url: '/api/auth/oidc/callback?code=C&state=S' }
    await ctrl.callback(req as never, res as never)
    expect(store.upsertSsoAccount).toHaveBeenCalledWith({
      username: 'p@de.example.com',
      name: 'P',
      side: 'DE',
      role: 'Admin',
      groups: ['/workbench-demo/ai-workbench-admins'],
    })
    expect(res.cookies['oidc_ticket']).toBe('TICKET')
    expect(res.cleared).toContain('oidc_flow')
    expect(res.redirected).toBe('/auth/callback')
  })

  it('provisions the account with the role its groups map to', async () => {
    const { ctrl, store } = controller()
    const req = { cookies: { oidc_flow: 'F1' }, url: '/api/auth/oidc/callback?code=C&state=S' }
    const res = fakeRes()
    await ctrl.callback(req as never, res as never)
    expect(store.upsertSsoAccount).toHaveBeenCalledWith({
      username: 'p@de.example.com',
      name: 'P',
      side: 'DE',
      role: 'Admin',
      groups: ['/workbench-demo/ai-workbench-admins'],
    })
    expect(res.redirected).toBe('/auth/callback')
  })

  it('provisions Viewer when the groups map to nothing', async () => {
    const { ctrl, store } = controller({
      handleCallback: jest.fn(async () => ({ email: 'p@de.example.com', name: 'P', groups: [] })),
    })
    const req = { cookies: { oidc_flow: 'F1' }, url: '/api/auth/oidc/callback?code=C&state=S' }
    await ctrl.callback(req as never, fakeRes() as never)
    expect(store.upsertSsoAccount).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'Viewer', groups: [] }),
    )
  })

  // The tracked China-side people sign in as `*.extern@de.example.com`: the domain admits them, the side
  // group puts them on CN.
  it('takes the side from a side group over the email domain', async () => {
    const { ctrl, store } = controller({
      handleCallback: jest.fn(async () => ({
        email: 'lorin.luo.extern@de.example.com',
        name: 'Lorin Luo',
        groups: ['/workbench-demo/ai-workbench-admins', '/workbench-demo/side-cn'],
      })),
    })
    await ctrl.callback(
      { cookies: { oidc_flow: 'F1' }, url: '/api/auth/oidc/callback?code=C&state=S' } as never,
      fakeRes() as never,
    )
    expect(store.upsertSsoAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        username: 'lorin.luo.extern@de.example.com',
        side: 'CN',
        role: 'Admin',
      }),
    )
  })

  it('denies a login whose groups name both sides', async () => {
    const { ctrl, store } = controller({
      handleCallback: jest.fn(async () => ({
        email: 'p@de.example.com',
        name: 'P',
        groups: ['/workbench-demo/side-cn', '/workbench-demo/side-de'],
      })),
    })
    const res = fakeRes()
    await ctrl.callback(
      { cookies: { oidc_flow: 'F1' }, url: '/api/auth/oidc/callback?code=C&state=S' } as never,
      res as never,
    )
    expect(store.upsertSsoAccount).not.toHaveBeenCalled()
    expect(res.redirected).toBe('/login?sso=denied')
  })

  it('denies an archived member before touching the account row', async () => {
    const { ctrl, store } = controller()
    store.isMemberArchived.mockResolvedValueOnce(true)
    const res = fakeRes()
    await ctrl.callback(
      { cookies: { oidc_flow: 'F1' }, url: '/api/auth/oidc/callback?code=C&state=S' } as never,
      res as never,
    )
    expect(store.isMemberArchived).toHaveBeenCalledWith({ username: 'p@de.example.com' })
    expect(store.upsertSsoAccount).not.toHaveBeenCalled()
    expect(res.redirected).toBe('/login?sso=denied')
  })

  // A side group never admits on its own: admission stays with the domain allow-list.
  it('denies an unmapped domain even when a side group names a side', async () => {
    const { ctrl, store } = controller({
      handleCallback: jest.fn(async () => ({
        email: 'p@example.com',
        name: 'P',
        groups: ['/workbench-demo/side-cn'],
      })),
    })
    const res = fakeRes()
    await ctrl.callback(
      { cookies: { oidc_flow: 'F1' }, url: '/api/auth/oidc/callback?code=C&state=S' } as never,
      res as never,
    )
    expect(store.upsertSsoAccount).not.toHaveBeenCalled()
    expect(res.redirected).toBe('/login?sso=denied')
  })

  it('denies a login whose email domain is not mapped', async () => {
    const { ctrl, store } = controller({
      handleCallback: jest.fn(async () => ({ email: 'p@example.com', name: 'P', groups: [] })),
    })
    const res = fakeRes()
    const req = { cookies: { oidc_flow: 'F1' }, url: '/api/auth/oidc/callback?code=C&state=S' }
    await ctrl.callback(req as never, res as never)
    expect(store.upsertSsoAccount).not.toHaveBeenCalled()
    expect(res.redirected).toBe('/login?sso=denied')
  })

  it('hands the callback query through to the service as a full URL', async () => {
    const { ctrl, svc } = controller()
    const req = { cookies: { oidc_flow: 'F1' }, url: '/api/auth/oidc/callback?code=C&state=S' }
    await ctrl.callback(req as never, fakeRes() as never)
    const url = svc.handleCallback.mock.calls[0][1] as URL
    expect(url.searchParams.get('code')).toBe('C')
    expect(url.searchParams.get('state')).toBe('S')
  })

  it('builds the callback URL from the configured redirect URI, never the Host header', async () => {
    const { ctrl, svc } = controller({
      config: () => ({
        domainSides: { 'de.example.com': 'DE' },
        redirectUri: 'https://wb.saas.example.com/api/auth/oidc/callback',
      }),
    })
    const req = {
      cookies: { oidc_flow: 'F1' },
      headers: { host: 'evil.example.com' },
      url: 'http://evil.example.com/api/auth/oidc/callback?code=C&state=S',
    }
    await ctrl.callback(req as never, fakeRes() as never)
    const url = svc.handleCallback.mock.calls[0][1] as URL
    expect(url.origin).toBe('https://wb.saas.example.com')
    expect(url.href).not.toContain('evil.example.com')
    expect(url.searchParams.get('code')).toBe('C')
    expect(url.searchParams.get('state')).toBe('S')
  })

  it('adds a first-time SSO user to the member directory', async () => {
    const { ctrl, users } = controller()
    const req = { cookies: { oidc_flow: 'F1' }, url: '/api/auth/oidc/callback?code=C&state=S' }
    await ctrl.callback(req as never, fakeRes() as never)
    expect(users.ensureFromSso).toHaveBeenCalledWith('p@de.example.com', 'P', 'Admin')
  })

  // The directory is a side concern: when it goes down it must not lock people out of the sign-in —
  // but the failure must not be silent either.
  it('still completes the sign-in and logs a warning when the directory write fails', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    try {
      const { ctrl } = controller({
        users: {
          ensureFromSso: jest.fn(async () => {
            throw new Error('db down')
          }),
        },
      })
      const res = fakeRes()
      const req = { cookies: { oidc_flow: 'F1' }, url: '/api/auth/oidc/callback?code=C&state=S' }
      await ctrl.callback(req as never, res as never)
      expect(res.redirected).toBe('/auth/callback')
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  // Every failure ends in the same generic redirect, so the log is the only place an operator can
  // tell an unreachable realm, a bad flow or an account collision from a deliberate denial.
  describe('failure logging', () => {
    let warn: jest.SpyInstance
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    })
    afterEach(() => warn.mockRestore())

    const req = { cookies: { oidc_flow: 'F1' }, url: '/api/auth/oidc/callback?code=C&state=S' }

    it('logs why start failed', async () => {
      const { ctrl } = controller({
        startUrl: jest.fn(async () => {
          throw new Error('keycloak realm unreachable')
        }),
      })
      await ctrl.start(fakeRes() as never)
      expect(warn).toHaveBeenCalledWith('oidc start failed: keycloak realm unreachable')
    })

    it('logs why the callback failed before the claims were known', async () => {
      const { ctrl } = controller({
        handleCallback: jest.fn(async () => {
          throw new Error('oidc: unknown flow')
        }),
      })
      const res = fakeRes()
      await ctrl.callback(req as never, res as never)
      expect(res.redirected).toBe('/login?sso=denied')
      expect(warn).toHaveBeenCalledWith({}, 'oidc callback failed: oidc: unknown flow')
    })

    it('logs a later failure by pseudonym, with the address scrubbed from the message', async () => {
      const { ctrl, store } = controller()
      store.upsertSsoAccount.mockRejectedValue(
        new Error('sso upsert refused: p@de.example.com is a local account'),
      )
      const res = fakeRes()
      await ctrl.callback(req as never, res as never)
      expect(res.redirected).toBe('/login?sso=denied')
      expect(warn).toHaveBeenCalledWith(
        { userRef: expect.any(String) },
        'oidc callback failed: sso upsert refused: <user> is a local account',
      )
      expect(JSON.stringify(warn.mock.calls)).not.toContain('p@de.example.com')
    })

    it('logs a domain refusal by pseudonym', async () => {
      const { ctrl } = controller({
        handleCallback: jest.fn(async () => ({ email: 'x@evil.example', name: 'X', groups: [] })),
      })
      await ctrl.callback(req as never, fakeRes() as never)
      expect(warn).toHaveBeenCalledWith(
        { userRef: expect.any(String) },
        'oidc sign-in refused: email domain not allowed',
      )
      expect(JSON.stringify(warn.mock.calls)).not.toContain('evil.example')
    })
  })

  it('callback denies on any flow error (generic redirect, no leak)', async () => {
    const { ctrl } = controller({
      handleCallback: jest.fn(async () => {
        throw new Error('boom')
      }),
    })
    const res = fakeRes()
    const req = { cookies: { oidc_flow: 'bad' }, url: '/api/auth/oidc/callback?code=C&state=S' }
    await ctrl.callback(req as never, res as never)
    expect(res.redirected).toBe('/login?sso=denied')
  })

  it('complete redeems the ticket cookie and clears it', () => {
    const { ctrl } = controller()
    const res = fakeRes()
    const req = { cookies: { oidc_ticket: 'TICKET' } }
    const body = ctrl.complete(req as never, res as never)
    expect(body).toEqual({ ok: true, user: profile, token: 'SESSION-TOKEN' })
    expect(res.cleared).toContain('oidc_ticket')
  })

  // The SSO path has to hand out a session exactly like the password login does, or an SSO user
  // has no bearer at all once the derivable one is gone.
  it('complete opens a session for the redeemed profile and returns its token', () => {
    const { ctrl, store } = controller()
    const res = fakeRes()
    ctrl.complete({ cookies: { oidc_ticket: 'TICKET' } } as never, res as never)
    expect(store.openSession).toHaveBeenCalledWith(profile)
  })

  it('complete with no/invalid ticket 401s', () => {
    const { ctrl, store } = controller({ redeemTicket: jest.fn(() => null) })
    const res = fakeRes()
    expect(() => ctrl.complete({ cookies: {} } as never, res as never)).toThrow()
    expect(store.openSession).not.toHaveBeenCalled()
  })

  it('start redirects to the generic denied target when startUrl throws', async () => {
    const { ctrl } = controller({
      startUrl: jest.fn(async () => {
        throw new Error('keycloak realm unreachable')
      }),
    })
    const res = fakeRes()
    await ctrl.start(res as never)
    expect(res.redirected).toBe('/login?sso=denied')
    expect(res.cookies['oidc_flow']).toBeUndefined()
  })

  // OIDC_ENABLED must actually gate the routes, not just hide the SPA's sign-in button — a disabled
  // instance has to be indistinguishable from a failed one, with no leak.
  it('start refuses and redirects to the generic denied target when the flag is disabled', async () => {
    const { ctrl, svc } = controller({ enabled: () => false })
    const res = fakeRes()
    await ctrl.start(res as never)
    expect(res.redirected).toBe('/login?sso=denied')
    expect(svc.startUrl).not.toHaveBeenCalled()
  })

  it('callback refuses and redirects to the generic denied target when the flag is disabled', async () => {
    const { ctrl, svc, store } = controller({ enabled: () => false })
    const res = fakeRes()
    const req = { cookies: { oidc_flow: 'F1' }, url: '/api/auth/oidc/callback?code=C&state=S' }
    await ctrl.callback(req as never, res as never)
    expect(res.redirected).toBe('/login?sso=denied')
    expect(svc.handleCallback).not.toHaveBeenCalled()
    expect(store.upsertSsoAccount).not.toHaveBeenCalled()
  })

  it('complete refuses when the flag is disabled', () => {
    const { ctrl, store } = controller({ enabled: () => false })
    const res = fakeRes()
    const req = { cookies: { oidc_ticket: 'TICKET' } }
    expect(() => ctrl.complete(req as never, res as never)).toThrow()
    expect(store.openSession).not.toHaveBeenCalled()
  })
})
