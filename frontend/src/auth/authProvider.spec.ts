import { describe, it, expect, vi, afterEach } from 'vitest'
import { authProvider } from '@/auth/authProvider'

// The provider now POSTs to the real backend (`/api/auth/login`); stub global fetch to drive it.
function mockFetch(impl: () => Partial<Response>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => impl() as Response),
  )
}

afterEach(() => vi.unstubAllGlobals())

describe('authProvider (real backend)', () => {
  it('POSTs the credentials to /api/auth/login and returns the user on 200', async () => {
    const user = { username: 'alice', name: 'A. Example', side: 'CN', role: 'CN Developer' }
    mockFetch(() => ({ ok: true, json: () => Promise.resolve({ ok: true, user, token: 'tok-1' }) }))

    const result = await authProvider.authenticate({ username: 'alice', password: 'demo' })
    expect(result).toEqual({ ok: true, user, token: 'tok-1' })
    expect(fetch).toHaveBeenCalledWith(
      '/api/auth/login',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ username: 'alice', password: 'demo' }),
      }),
    )
  })

  it('maps a 401 to invalid_credentials', async () => {
    mockFetch(() => ({ ok: false, status: 401, json: () => Promise.resolve({}) }))
    const result = await authProvider.authenticate({ username: 'alice', password: 'nope' })
    expect(result).toEqual({ ok: false, code: 'invalid_credentials' })
  })

  it('maps a 429 to rate_limited with the Retry-After seconds', async () => {
    mockFetch(() => ({
      ok: false,
      status: 429,
      headers: new Headers({ 'Retry-After': '900' }),
      json: () => Promise.resolve({}),
    }))
    const result = await authProvider.authenticate({ username: 'alice', password: 'x' })
    expect(result).toEqual({ ok: false, code: 'rate_limited', retryAfterSeconds: 900 })
  })

  it('maps a 429 without a readable Retry-After to rate_limited without a wait', async () => {
    mockFetch(() => ({ ok: false, status: 429, json: () => Promise.resolve({}) }))
    const result = await authProvider.authenticate({ username: 'alice', password: 'x' })
    expect(result).toEqual({ ok: false, code: 'rate_limited', retryAfterSeconds: undefined })
  })

  it('maps a 5xx to unavailable', async () => {
    mockFetch(() => ({ ok: false, status: 503, json: () => Promise.resolve({}) }))
    const result = await authProvider.authenticate({ username: 'alice', password: 'x' })
    expect(result).toEqual({ ok: false, code: 'unavailable' })
  })

  it('maps a failed SSO redeem the same way', async () => {
    mockFetch(() => ({ ok: false, status: 502, json: () => Promise.resolve({}) }))
    expect(await authProvider.completeSso()).toEqual({ ok: false, code: 'unavailable' })
    mockFetch(() => ({ ok: false, status: 401, json: () => Promise.resolve({}) }))
    expect(await authProvider.completeSso()).toEqual({ ok: false, code: 'invalid_credentials' })
  })

  it('maps an unreachable backend (fetch throws) to unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('network down'))),
    )
    const result = await authProvider.authenticate({ username: 'alice', password: 'demo' })
    expect(result).toEqual({ ok: false, code: 'unavailable' })
  })
})

describe('authProvider.loginMethods()', () => {
  it('reads both flags from the backend', async () => {
    mockFetch(() => ({
      ok: true,
      json: () => Promise.resolve({ enabled: true, localLogin: false }),
    }))
    expect(await authProvider.loginMethods()).toEqual({ sso: true, local: false })
  })

  it('reads a missing localLogin (an older backend) as password sign-in on', async () => {
    mockFetch(() => ({ ok: true, json: () => Promise.resolve({ enabled: false }) }))
    expect(await authProvider.loginMethods()).toEqual({ sso: false, local: true })
  })

  it('falls back to the password form only on a non-2xx response', async () => {
    mockFetch(() => ({ ok: false, status: 500 }))
    expect(await authProvider.loginMethods()).toEqual({ sso: false, local: true })
  })

  it('falls back to the password form only when fetch throws (network error)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('offline'))),
    )
    expect(await authProvider.loginMethods()).toEqual({ sso: false, local: true })
  })
})

// `authenticate` and `completeSso` share the same "2xx does not mean a valid LoginResponse" seam —
// pinned through one `describe.each` so a fix that lands in one and not the other cannot pass.
const LOGIN_CALLS = [
  { what: 'authenticate', call: () => authProvider.authenticate({ username: 'w', password: 'p' }) },
  { what: 'completeSso', call: () => authProvider.completeSso() },
] as const

describe.each(LOGIN_CALLS)('$what — malformed success response', ({ call }) => {
  it('maps a non-JSON 2xx body to invalid_credentials instead of throwing a raw SyntaxError', async () => {
    mockFetch(() => ({
      ok: true,
      json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
    }))
    const result = await call()
    expect(result).toEqual({ ok: false, code: 'invalid_credentials' })
  })

  // The session token is the only bearer the SPA can have: a sign-in that returns a user and no
  // token would leave every later call unauthenticated, so it is a failed sign-in.
  it('maps a 2xx body with a user but no token to invalid_credentials', async () => {
    const user = { username: 'alice', name: 'A. Example', side: 'CN', role: 'CN Developer' }
    mockFetch(() => ({ ok: true, json: () => Promise.resolve({ ok: true, user }) }))
    const result = await authProvider.authenticate({ username: 'alice', password: 'demo' })
    expect(result).toEqual({ ok: false, code: 'invalid_credentials' })
  })

  it('maps a 2xx body with an empty token to invalid_credentials', async () => {
    const user = { username: 'alice', name: 'A. Example', side: 'CN', role: 'CN Developer' }
    mockFetch(() => ({ ok: true, json: () => Promise.resolve({ ok: true, user, token: '' }) }))
    const result = await authProvider.completeSso()
    expect(result).toEqual({ ok: false, code: 'invalid_credentials' })
  })

  it('maps a 2xx body with no user to invalid_credentials', async () => {
    mockFetch(() => ({ ok: true, json: () => Promise.resolve({ ok: true }) }))
    const result = await call()
    expect(result).toEqual({ ok: false, code: 'invalid_credentials' })
  })

  it('maps a 2xx body whose user is missing a required field to invalid_credentials', async () => {
    mockFetch(() => ({
      ok: true,
      json: () =>
        Promise.resolve({
          ok: true,
          user: { username: 'w', name: 'W', role: 'Dev' /* no side */ },
        }),
    }))
    const result = await call()
    expect(result).toEqual({ ok: false, code: 'invalid_credentials' })
  })
})

describe('authProvider.completeSso()', () => {
  it('POSTs with credentials:include and returns the user on 200', async () => {
    const user = { username: 'anna', name: 'A. Müller', side: 'DE', role: 'DE Developer' }
    mockFetch(() => ({ ok: true, json: () => Promise.resolve({ ok: true, user, token: 'tok-2' }) }))

    const result = await authProvider.completeSso()
    expect(result).toEqual({ ok: true, user, token: 'tok-2' })
    expect(fetch).toHaveBeenCalledWith(
      '/api/auth/oidc/complete',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    )
  })

  it('maps a 401 (no/invalid ticket) to invalid_credentials without throwing', async () => {
    mockFetch(() => ({ ok: false, status: 401 }))
    const result = await authProvider.completeSso()
    expect(result).toEqual({ ok: false, code: 'invalid_credentials' })
  })

  it('maps a network error to unavailable without throwing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('offline'))),
    )
    const result = await authProvider.completeSso()
    expect(result).toEqual({ ok: false, code: 'unavailable' })
  })
})
