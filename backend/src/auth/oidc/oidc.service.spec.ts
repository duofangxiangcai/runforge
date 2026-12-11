const discovery = jest.fn(async (..._a: unknown[]) => ({ fake: 'config' }) as never)
const buildAuthorizationUrl = jest.fn(
  (_c: unknown, p: Record<string, string>) =>
    new URL(`https://kc/auth?${new URLSearchParams(p).toString()}`),
)
const authorizationCodeGrant = jest.fn(async (..._a: unknown[]) => ({
  claims: () => ({
    preferred_username: 'admin1@de.example.com',
    name: 'Anna Admin',
    groups: ['/workbench-demo/ai-workbench-admins'],
  }),
}))
// Captured (not inlined) so a test can assert the exact reference the service passes through in
// the `execute: [...]` array — inlining a fresh `jest.fn()` in the factory would make that
// unobservable from outside.
const allowInsecureRequests = jest.fn()

jest.mock('openid-client', () => ({
  discovery: (...a: unknown[]) => discovery(...(a as [])),
  buildAuthorizationUrl: (...a: unknown[]) =>
    buildAuthorizationUrl(...(a as [unknown, Record<string, string>])),
  authorizationCodeGrant: (...a: unknown[]) => authorizationCodeGrant(...(a as [])),
  randomState: () => 'STATE',
  randomNonce: () => 'NONCE',
  randomPKCECodeVerifier: () => 'VERIFIER',
  calculatePKCECodeChallenge: async () => 'CHALLENGE',
  allowInsecureRequests,
}))

import { OidcService } from './oidc.service'

const ENV = {
  OIDC_ENABLED: 'true',
  OIDC_ISSUER_URL: 'http://kc/realms/example',
  OIDC_CLIENT_ID: 'ai-workbench',
  OIDC_CLIENT_SECRET: 'secret',
  OIDC_REDIRECT_URI: 'http://localhost:5173/api/auth/oidc/callback',
  OIDC_IDP_HINT: 'entra',
  OIDC_ALLOW_INSECURE_HTTP: 'true',
  OIDC_ALLOWED_DOMAINS: 'de.example.com:DE, cn.example.com:CN',
}

describe('OidcService', () => {
  beforeEach(() => jest.clearAllMocks())

  // An enabled but misconfigured instance refuses to start, naming what is wrong; a disabled one
  // starts regardless, since nothing reads the configuration then.
  it('refuses to start when enabled with an invalid configuration', () => {
    expect(() => new OidcService({ ...ENV, OIDC_CLIENT_ID: '' })).toThrow(
      'OIDC_ENABLED is true but the configuration is invalid: OIDC_CLIENT_ID is not set',
    )
  })

  it('starts when disabled, whatever the rest of the configuration says', () => {
    expect(() => new OidcService({ OIDC_ENABLED: 'false' })).not.toThrow()
  })

  it('builds an authorization URL carrying PKCE S256, state, nonce and the idp hint', async () => {
    const { url } = await new OidcService(ENV).startUrl()
    const p = new URL(url).searchParams
    expect(p.get('code_challenge_method')).toBe('S256')
    expect(p.get('code_challenge')).toBe('CHALLENGE')
    expect(p.get('state')).toBe('STATE')
    expect(p.get('nonce')).toBe('NONCE')
    expect(p.get('kc_idp_hint')).toBe('entra')
    expect(p.get('scope')).toBe('openid profile email')
  })

  it('omits kc_idp_hint when no hint is configured', async () => {
    const { url } = await new OidcService({ ...ENV, OIDC_IDP_HINT: undefined }).startUrl()
    expect(new URL(url).searchParams.has('kc_idp_hint')).toBe(false)
  })

  it('returns email, name and groups from the id_token claims', async () => {
    const svc = new OidcService(ENV)
    const { flowId } = await svc.startUrl()
    const claims = await svc.handleCallback(flowId, new URL('http://cb/?code=C&state=STATE'))
    expect(claims).toEqual({
      email: 'admin1@de.example.com',
      name: 'Anna Admin',
      groups: ['/workbench-demo/ai-workbench-admins'],
    })
  })

  // preferred_username is Keycloak's mutable `username` field (settable by a realm admin,
  // self-registration, or a federated-IdP username mapper) — it must never win over the verified
  // `email` claim when both are present, or admission collapses to trusting an unverified string.
  it('prefers the email claim over preferred_username when both are present', async () => {
    authorizationCodeGrant.mockResolvedValueOnce({
      claims: () => ({
        preferred_username: 'anything@de.example.com',
        email: 'real.person@de.example.com',
        name: 'Real Person',
      }),
    } as never)
    const svc = new OidcService(ENV)
    const { flowId } = await svc.startUrl()
    const claims = await svc.handleCallback(flowId, new URL('http://cb/?code=C&state=STATE'))
    expect(claims.email).toBe('real.person@de.example.com')
  })

  // A realm/client that omits `email` entirely must keep working — fall back to preferred_username.
  it('falls back to preferred_username when the email claim is absent', async () => {
    authorizationCodeGrant.mockResolvedValueOnce({
      claims: () => ({ preferred_username: 'dev2@cn.example.com', name: 'Li Dev' }),
    } as never)
    const svc = new OidcService(ENV)
    const { flowId } = await svc.startUrl()
    const claims = await svc.handleCallback(flowId, new URL('http://cb/?code=C&state=STATE'))
    expect(claims.email).toBe('dev2@cn.example.com')
  })

  // The compensating control: an id_token that explicitly marks the email unverified must not admit.
  it('rejects a callback whose email_verified claim is explicitly false', async () => {
    authorizationCodeGrant.mockResolvedValueOnce({
      claims: () => ({
        email: 'unverified@de.example.com',
        email_verified: false,
        name: 'Unverified',
      }),
    } as never)
    const svc = new OidcService(ENV)
    const { flowId } = await svc.startUrl()
    await expect(
      svc.handleCallback(flowId, new URL('http://cb/?code=C&state=STATE')),
    ).rejects.toThrow('oidc: email not verified')
  })

  // Conservative: only an EXPLICIT false rejects. A realm that omits email_verified entirely (or sends
  // it true) must keep working — do not require the claim to be present.
  it('accepts a callback whose email_verified claim is entirely absent', async () => {
    authorizationCodeGrant.mockResolvedValueOnce({
      claims: () => ({ email: 'no.claim@de.example.com', name: 'No Claim' }),
    } as never)
    const svc = new OidcService(ENV)
    const { flowId } = await svc.startUrl()
    const claims = await svc.handleCallback(flowId, new URL('http://cb/?code=C&state=STATE'))
    expect(claims.email).toBe('no.claim@de.example.com')
  })

  // For a user without groups the groups claim is missing entirely — it must degrade to an empty
  // array and must not throw.
  it('degrades an absent groups claim to an empty array', async () => {
    authorizationCodeGrant.mockResolvedValueOnce({
      claims: () => ({ preferred_username: 'dev2@cn.example.com', name: 'Li Dev' }),
    } as never)
    const svc = new OidcService(ENV)
    const { flowId } = await svc.startUrl()
    const claims = await svc.handleCallback(flowId, new URL('http://cb/?code=C&state=STATE'))
    expect(claims.groups).toEqual([])
  })

  it('passes the stored verifier, state and nonce to the code grant', async () => {
    const svc = new OidcService(ENV)
    const { flowId } = await svc.startUrl()
    await svc.handleCallback(flowId, new URL('http://cb/?code=C&state=STATE'))
    expect(authorizationCodeGrant.mock.calls[0][2]).toEqual({
      pkceCodeVerifier: 'VERIFIER',
      expectedState: 'STATE',
      expectedNonce: 'NONCE',
    })
  })

  it('rejects a callback whose flow id is unknown (replayed or forged)', async () => {
    await expect(
      new OidcService(ENV).handleCallback('nope', new URL('http://cb/?code=C&state=STATE')),
    ).rejects.toThrow('oidc: unknown flow')
  })

  it('consumes the flow so the same callback cannot be replayed', async () => {
    const svc = new OidcService(ENV)
    const { flowId } = await svc.startUrl()
    await svc.handleCallback(flowId, new URL('http://cb/?code=C&state=STATE'))
    await expect(
      svc.handleCallback(flowId, new URL('http://cb/?code=C&state=STATE')),
    ).rejects.toThrow('oidc: unknown flow')
  })

  it('throws when the id_token carries no usable email', async () => {
    authorizationCodeGrant.mockResolvedValueOnce({ claims: () => ({ name: 'X' }) } as never)
    const svc = new OidcService(ENV)
    const { flowId } = await svc.startUrl()
    await expect(
      svc.handleCallback(flowId, new URL('http://cb/?code=C&state=STATE')),
    ).rejects.toThrow('oidc: missing email claim')
  })

  it('discovers once and reuses the configuration', async () => {
    const svc = new OidcService(ENV)
    await svc.startUrl()
    await svc.startUrl()
    expect(discovery).toHaveBeenCalledTimes(1)
  })

  // A discovery failure (Keycloak restarting, a DNS blip) must not wedge the process forever: the
  // rejected promise must not stay cached, or every later sign-in fails until restart.
  it('recovers after a discovery failure instead of caching the rejection', async () => {
    discovery.mockRejectedValueOnce(new Error('kc unreachable'))
    const svc = new OidcService(ENV)
    await expect(svc.startUrl()).rejects.toThrow('kc unreachable')
    const { url } = await svc.startUrl()
    expect(new URL(url).searchParams.get('state')).toBe('STATE')
    expect(discovery).toHaveBeenCalledTimes(2)
  })

  it('passes the insecure-http escape hatch to discovery when opted in', async () => {
    await new OidcService(ENV).startUrl()
    expect(discovery.mock.calls[0][4]).toEqual({ execute: [allowInsecureRequests] })
  })

  it('omits the insecure-http escape hatch when not opted in', async () => {
    await new OidcService({ ...ENV, OIDC_ALLOW_INSECURE_HTTP: undefined }).startUrl()
    expect(discovery.mock.calls[0][4]).toBeUndefined()
  })

  // `/start` and the ticket are reachable without authentication, so both maps must be bounded in
  // time and in size: an abandoned flow or an unredeemed ticket may not live forever, and a flood of
  // `/start` requests may not grow the process without limit.
  describe('bounded pending flows and tickets', () => {
    const TEN_MIN = 10 * 60 * 1000
    const profile = {
      username: 'a@de.example.com',
      name: 'A',
      role: 'Developer',
      side: 'DE' as const,
    }

    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
      jest.setSystemTime(new Date('2026-09-25T10:00:00Z'))
    })
    afterEach(() => jest.useRealTimers())

    it('expires a pending flow after 10 minutes', async () => {
      const svc = new OidcService(ENV)
      const { flowId } = await svc.startUrl()
      jest.setSystemTime(Date.now() + TEN_MIN + 1)
      await expect(
        svc.handleCallback(flowId, new URL('http://cb/?code=C&state=STATE')),
      ).rejects.toThrow('oidc: unknown flow')
    })

    it('still accepts a pending flow just inside the 10 minutes', async () => {
      const svc = new OidcService(ENV)
      const { flowId } = await svc.startUrl()
      jest.setSystemTime(Date.now() + TEN_MIN - 1)
      await expect(
        svc.handleCallback(flowId, new URL('http://cb/?code=C&state=STATE')),
      ).resolves.toMatchObject({ email: 'admin1@de.example.com' })
    })

    it('evicts the oldest pending flow first once the cap is reached', async () => {
      const svc = new OidcService(ENV, { maxEntries: 2 })
      const first = await svc.startUrl()
      const second = await svc.startUrl()
      const third = await svc.startUrl()
      await expect(
        svc.handleCallback(first.flowId, new URL('http://cb/?code=C&state=STATE')),
      ).rejects.toThrow('oidc: unknown flow')
      await expect(
        svc.handleCallback(second.flowId, new URL('http://cb/?code=C&state=STATE')),
      ).resolves.toMatchObject({ email: 'admin1@de.example.com' })
      await expect(
        svc.handleCallback(third.flowId, new URL('http://cb/?code=C&state=STATE')),
      ).resolves.toMatchObject({ email: 'admin1@de.example.com' })
    })

    it('expires an unredeemed ticket after 10 minutes', () => {
      const svc = new OidcService(ENV)
      const ticket = svc.issueTicket(profile)
      jest.setSystemTime(Date.now() + TEN_MIN + 1)
      expect(svc.redeemTicket(ticket)).toBeNull()
    })

    it('redeems a ticket just inside the 10 minutes, once', () => {
      const svc = new OidcService(ENV)
      const ticket = svc.issueTicket(profile)
      jest.setSystemTime(Date.now() + TEN_MIN - 1)
      expect(svc.redeemTicket(ticket)).toEqual(profile)
      expect(svc.redeemTicket(ticket)).toBeNull()
    })

    it('evicts the oldest ticket first once the cap is reached', () => {
      const svc = new OidcService(ENV, { maxEntries: 2 })
      const first = svc.issueTicket(profile)
      const second = svc.issueTicket({ ...profile, username: 'b@de.example.com' })
      const third = svc.issueTicket({ ...profile, username: 'c@de.example.com' })
      expect(svc.redeemTicket(first)).toBeNull()
      expect(svc.redeemTicket(second)?.username).toBe('b@de.example.com')
      expect(svc.redeemTicket(third)?.username).toBe('c@de.example.com')
    })
  })
})
