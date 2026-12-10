import { HttpException, ServiceUnavailableException } from '@nestjs/common'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { ConnectionTester } from './connection-tester'

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const settings = (env: NodeJS.ProcessEnv) => new IntegrationSettings([], env)

describe('ConnectionTester', () => {
  it('a 401 reports ok:false without the token in the error', async () => {
    const token = 'glpat-SECRET-123'
    const fetchFn = jest.fn(async () => reply(401, { message: `401 Unauthorized ${token}` }))
    const t = new ConnectionTester(
      settings({ GITLAB_BASE_URL: 'https://gl.example', GITLAB_TOKEN: token }),
      fetchFn,
    )
    const { results } = await t.test('gitlab')
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ key: 'GITLAB_TOKEN', ok: false })
    expect(results[0].error).toContain('401')
    expect(JSON.stringify(results)).not.toContain(token)
  })

  it('a good GitLab token reports the account and scopes', async () => {
    const fetchFn = jest.fn(async (url: string) =>
      url.endsWith('/user') ? reply(200, { username: 'bot' }) : reply(200, { scopes: ['api'] }),
    )
    const t = new ConnectionTester(
      settings({ GITLAB_BASE_URL: 'https://gl.example', GITLAB_REVIEW_TOKEN: 'x' }),
      fetchFn,
    )
    expect(await t.test('gitlab')).toEqual({
      results: [
        {
          key: 'GITLAB_REVIEW_TOKEN',
          label: 'GitLab review token',
          ok: true,
          account: 'bot',
          scopes: ['api'],
        },
      ],
    })
  })

  // Test connection presents each token only where its consumers send it.
  it('each token is tested at its own host: the wiki tokens at KB_WIKI_BASE_URL', async () => {
    const fetchFn = jest.fn(async (url: string) =>
      url.endsWith('/user') ? reply(200, { username: 'bot' }) : reply(404, {}),
    )
    const t = new ConnectionTester(
      settings({
        GITLAB_BASE_URL: 'https://gl.example',
        GITLAB_TOKEN: 'a',
        KB_WIKI_BASE_URL: 'https://wiki.example/gitlab',
        KB_WIKI_WRITE_TOKEN: 'b',
        LADDER_GITLAB_TOKEN: 'c',
      }),
      fetchFn,
    )
    const { results } = await t.test('gitlab')
    const hosts = fetchFn.mock.calls.map(([u]) => String(u)).filter((u) => u.endsWith('/user'))
    expect(hosts.sort()).toEqual([
      'https://gl.example/api/v4/user',
      'https://gl.example/api/v4/user',
      'https://wiki.example/gitlab/api/v4/user',
    ])
    expect(results.every((r) => r.ok)).toBe(true)
  })

  it('a token whose own host is unset fails naming that key, and is sent nowhere', async () => {
    const fetchFn = jest.fn(async () => reply(200, { username: 'bot' }))
    const t = new ConnectionTester(
      settings({ GITLAB_BASE_URL: 'https://gl.example', KB_WIKI_READ_TOKEN: 'b' }),
      fetchFn,
    )
    expect((await t.test('gitlab')).results).toEqual([
      expect.objectContaining({
        key: 'KB_WIKI_READ_TOKEN',
        ok: false,
        error: 'KB_WIKI_BASE_URL is not set',
      }),
    ])
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('ERPNext sends the key:secret pair and never echoes it', async () => {
    const fetchFn = jest.fn(async (_u: string, _i?: RequestInit) =>
      reply(403, { exc_type: 'PermissionError' }),
    )
    const t = new ConnectionTester(
      settings({
        ERPNEXT_BASE_URL: 'https://erp.example/',
        KB_ERPNEXT_API_KEY: 'k1',
        KB_ERPNEXT_API_SECRET: 's1',
      }),
      fetchFn,
    )
    const {
      results: [r],
    } = await t.test('erpnext')
    expect(fetchFn.mock.calls[0][0]).toBe(
      'https://erp.example/api/method/frappe.auth.get_logged_user',
    )
    expect(new Headers(fetchFn.mock.calls[0][1]?.headers).get('authorization')).toBe('token k1:s1')
    expect(r).toMatchObject({ key: 'KB_ERPNEXT_API_KEY', ok: false, error: '403: PermissionError' })
  })

  it('ERPNext also checks the global key against ERPNEXT_BASE_URL once it is set', async () => {
    const fetchFn = jest.fn(async (_u: string, _i?: RequestInit) =>
      reply(200, { message: 'svc@erp.example' }),
    )
    const t = new ConnectionTester(
      settings({
        ERPNEXT_BASE_URL: 'https://erp.example/',
        ERPNEXT_API_KEY: 'gk',
        ERPNEXT_API_SECRET: 'gs',
      }),
      fetchFn,
    )
    const { results } = await t.test('erpnext')
    const global = results.find((r) => r.key === 'ERPNEXT_API_KEY')
    expect(global).toMatchObject({ ok: true, account: 'svc@erp.example' })
    const call = fetchFn.mock.calls.find(
      ([, init]) => new Headers(init?.headers).get('authorization') === 'token gk:gs',
    )
    expect(call?.[0]).toBe('https://erp.example/api/method/frappe.auth.get_logged_user')
  })

  // The KB row checks what the KB reader would actually read with, and says when that is the global
  // key, rather than reporting red for a source that works.
  it('ERPNext checks the KB source with the global key when that is what it reads with', async () => {
    const fetchFn = jest.fn(async (_u: string, _i?: RequestInit) => reply(200, { message: 'svc' }))
    const t = new ConnectionTester(
      settings({
        ERPNEXT_BASE_URL: 'https://erp.example',
        KB_ERPNEXT_BASE_URL: 'https://erp.example',
        ERPNEXT_API_KEY: 'gk',
        ERPNEXT_API_SECRET: 'gs',
      }),
      fetchFn,
    )
    const { results } = await t.test('erpnext')
    expect(results.find((r) => r.key === 'KB_ERPNEXT_API_KEY')).toEqual({
      key: 'KB_ERPNEXT_API_KEY',
      label: 'KB ERPNext API key (using the global ERPNext key)',
      ok: true,
      account: 'svc',
    })
  })

  it('ERPNext names what is missing for the KB source', async () => {
    const t = new ConnectionTester(settings({ ERPNEXT_BASE_URL: 'https://erp.example' }), jest.fn())
    const { results } = await t.test('erpnext')
    expect(results[0]).toMatchObject({ key: 'KB_ERPNEXT_API_KEY', ok: false })
    expect(results[0].error).toMatch(/KB_ERPNEXT_API_KEY/)
  })

  it('ERPNext leaves the global key out while it is unset', async () => {
    const t = new ConnectionTester(settings({ ERPNEXT_BASE_URL: 'https://erp.example' }), jest.fn())
    const { results } = await t.test('erpnext')
    expect(results.map((r) => r.key)).toEqual(['KB_ERPNEXT_API_KEY'])
  })

  // A probe is a request like any other, so it counts against Frappe's per-site limit.
  it('ERPNext probes wait for the rate limit of the host they call', async () => {
    const hosts: string[] = []
    const limiterFor = (base: string) => ({
      acquire: () => (hosts.push(base), Promise.resolve()),
    })
    const t = new ConnectionTester(
      settings({
        ERPNEXT_BASE_URL: 'https://erp.example/',
        KB_ERPNEXT_API_KEY: 'k1',
        KB_ERPNEXT_API_SECRET: 's1',
        ERPNEXT_API_KEY: 'gk',
        ERPNEXT_API_SECRET: 'gs',
      }),
      jest.fn(async () => reply(200, { message: 'x' })),
      undefined,
      undefined,
      limiterFor,
    )
    await t.test('erpnext')
    expect(hosts).toEqual(['https://erp.example', 'https://erp.example'])
  })

  it('lookup answers 503 without GITLAB_TOKEN and lists groups by full_path with it', async () => {
    const none = new ConnectionTester(settings({ GITLAB_BASE_URL: 'https://gl.example' }))
    await expect(none.lookup('groups', '')).rejects.toBeInstanceOf(ServiceUnavailableException)

    const fetchFn = jest.fn(async (_u: string) => reply(200, [{ full_path: 'a/b', name: 'B' }]))
    const t = new ConnectionTester(
      settings({ GITLAB_BASE_URL: 'https://gl.example', GITLAB_TOKEN: 't' }),
      fetchFn,
    )
    expect(await t.lookup('groups', 'b')).toEqual([{ path: 'a/b', name: 'B' }])
    expect(fetchFn.mock.calls[0][0]).toContain('/api/v4/groups?search=b&min_access_level=10')
  })

  it('a GitLab refusal during lookup is a 502 with status and message, never the token', async () => {
    const token = 'glpat-SECRET-123'
    const fetchFn = jest.fn(async () => reply(401, { message: `401 Unauthorized ${token}` }))
    const t = new ConnectionTester(
      settings({ GITLAB_BASE_URL: 'https://gl.example', GITLAB_TOKEN: token }),
      fetchFn,
    )
    const err = (await t.lookup('projects', 'x').catch((e) => e)) as HttpException
    expect(err).toBeInstanceOf(HttpException)
    expect(err.getStatus()).toBe(502)
    expect(err.message).toContain('401')
    expect(JSON.stringify(err.getResponse()) + err.message).not.toContain(token)
  })

  it('lookup asks for up to 100 entries, and branches of the given project by search', async () => {
    const fetchFn = jest.fn(async (u: string) =>
      u.includes('/branches') ? reply(200, [{ name: 'main' }]) : reply(200, []),
    )
    const t = new ConnectionTester(
      settings({ GITLAB_BASE_URL: 'https://gl.example', GITLAB_TOKEN: 't' }),
      fetchFn,
    )
    await t.lookup('projects', 'x')
    expect(fetchFn.mock.calls[0][0]).toContain('per_page=100')
    expect(await t.lookup('branches', 'ma', 'grp/sub/repo')).toEqual([
      { path: 'main', name: 'main' },
    ])
    expect(fetchFn.mock.calls[1][0]).toBe(
      'https://gl.example/api/v4/projects/grp%2Fsub%2Frepo/repository/branches?search=ma&per_page=100',
    )
  })

  describe('OAuth client', () => {
    const env = { GITLAB_OAUTH_CLIENT_ID: 'cid', GITLAB_OAUTH_CLIENT_SECRET: 'csecret' }
    const uri = 'https://wb.example/api/connectors/oauth/gitlab/callback'
    const tester = (
      probe: () => Promise<{ ok: boolean; reason?: 'client-rejected' }>,
      e: NodeJS.ProcessEnv = env,
    ) => new ConnectionTester(settings(e), jest.fn(), probe, () => uri)

    it('reports the probe once per connector with the redirect URI to register', async () => {
      expect((await tester(async () => ({ ok: true })).test('gitlab')).oauth).toEqual({
        ok: true,
        redirectUri: uri,
      })
      expect(
        (await tester(async () => ({ ok: false, reason: 'client-rejected' })).test('gitlab')).oauth,
      ).toEqual({ ok: false, reason: 'client-rejected', redirectUri: uri })
    })

    it('a probe that throws is unreachable, and its message is not passed on', async () => {
      const out = await tester(async () => {
        throw new Error('csecret leaked')
      }).test('gitlab')
      expect(out.oauth).toEqual({ ok: false, reason: 'unreachable', redirectUri: uri })
      expect(JSON.stringify(out)).not.toContain('csecret')
    })

    it('no client id: not-configured, without probing; no probe wired: no OAuth result', async () => {
      const probe = jest.fn(async () => ({ ok: true }))
      expect((await tester(probe, {}).test('gitlab')).oauth).toEqual({
        ok: false,
        reason: 'not-configured',
        redirectUri: uri,
      })
      expect(probe).not.toHaveBeenCalled()
      expect(await new ConnectionTester(settings(env), jest.fn()).test('gitlab')).toEqual({
        results: [],
      })
    })
  })
})
