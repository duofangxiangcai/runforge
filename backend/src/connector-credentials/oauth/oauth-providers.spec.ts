import { probeOAuthClient, type OAuthClient } from './oauth-providers'

const GL = 'https://gitlab.example'
const CLIENT: OAuthClient = { base: GL, clientId: 'gl-id', clientSecret: 'gl-client-secret' }
const REDIRECT = 'https://wb.example/api/connectors/oauth/gitlab/callback'

const answering = (res: () => Response | Promise<Response>) =>
  jest.fn(async () => res()) as unknown as typeof fetch

const json = (body: unknown, status: number) => Response.json(body, { status })

// E16: Test connection and the chain learn whether the OAuth client is accepted without anyone
// being sent to the system's error page.
describe('probeOAuthClient', () => {
  it.each<[string, () => Response | Promise<Response>, object]>([
    [
      'invalid_grant (the client is accepted)',
      () => json({ error: 'invalid_grant' }, 400),
      { ok: true },
    ],
    ['a Frappe 401 invalid_grant', () => json({ error: 'invalid_grant' }, 401), { ok: true }],
    [
      'invalid_client',
      () => json({ error: 'invalid_client' }, 401),
      { ok: false, reason: 'client-rejected' },
    ],
    [
      'unauthorized_client',
      () => json({ error: 'unauthorized_client' }, 400),
      { ok: false, reason: 'client-rejected' },
    ],
    [
      'a network error',
      () => Promise.reject(new TypeError('fetch failed')),
      { ok: false, reason: 'unreachable' },
    ],
    ['a 502', () => new Response('', { status: 502 }), { ok: false, reason: 'unreachable' }],
    [
      'a Frappe 403 PermissionError for an unknown client ID',
      () =>
        json(
          { exc_type: 'PermissionError', _error_message: 'No permission for OAuth Client' },
          403,
        ),
      { ok: false, reason: 'client-rejected' },
    ],
  ])('%s', async (_, res, expected) => {
    const fetchFn = answering(res)
    const result = await probeOAuthClient(CLIENT, 'gitlab', REDIRECT, fetchFn)
    expect(result).toEqual({ ...expected, redirectUri: REDIRECT })
    expect(JSON.stringify(result)).not.toContain('gl-client-secret')
    const [url, init] = (fetchFn as unknown as jest.Mock).mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${GL}/oauth/token`)
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toMatchObject({
      grant_type: 'authorization_code',
      client_id: 'gl-id',
      redirect_uri: REDIRECT,
    })
  })

  it('without a client or a redirect URI it is not configured and calls nothing', async () => {
    const fetchFn = answering(() => json({}, 200))
    expect(await probeOAuthClient(null, 'gitlab', REDIRECT, fetchFn)).toEqual({
      ok: false,
      reason: 'not-configured',
      redirectUri: REDIRECT,
    })
    expect(await probeOAuthClient(CLIENT, 'gitlab', null, fetchFn)).toEqual({
      ok: false,
      reason: 'not-configured',
    })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('a host that never answers is unreachable within the timeout', async () => {
    const fetchFn = jest.fn(
      (_: unknown, init?: RequestInit) =>
        new Promise<Response>((__, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
        ),
    ) as unknown as typeof fetch
    expect(await probeOAuthClient(CLIENT, 'gitlab', REDIRECT, fetchFn, 20)).toMatchObject({
      ok: false,
      reason: 'unreachable',
    })
  })
})
