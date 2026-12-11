import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { InMemoryConnectorCredentialStore } from '../connector-credentials/connector-credential'
import { GitLabMrClient, GitLabMrClientFactory } from './gitlab-mr-client'

const PAT = (value: string) => ({ value, kind: 'private' as const })

function fetchStub(routes: Record<string, unknown>): typeof fetch {
  return (async (url: string) => {
    const path = url.replace(/^.*\/api\/v4/, '')
    const body = routes[path] ?? routes[path.split('?')[0]]
    return { ok: true, text: async () => JSON.stringify(body ?? null) } as Response
  }) as unknown as typeof fetch
}

const mrJson = {
  iid: 42,
  project_id: 7,
  title: 't',
  author: { username: 'wang' },
  state: 'opened',
  web_url: 'u',
  references: { full: 'workbench-demo/billing!42' },
  labels: [],
  head_pipeline: null,
}

it('listMine maps created_by_me open MRs', async () => {
  const c = new GitLabMrClient(
    'https://gl',
    PAT('glpat'),
    fetchStub({
      '/merge_requests': [mrJson],
    }),
  )
  const out = await c.listMine()
  expect(out).toHaveLength(1)
  expect(out[0].iid).toBe('42')
})

it('listMine unions created, assigned, and review-requested open MRs (deduped by project!iid)', async () => {
  const mk = (iid: number, pid: number) => ({ ...mrJson, iid, project_id: pid })
  const c = new GitLabMrClient(
    'https://gl',
    PAT('glpat'),
    fetchStub({
      '/user': { id: 7 },
      '/merge_requests?scope=created_by_me&state=opened&per_page=100&page=1': [mk(1, 10)],
      '/merge_requests?scope=assigned_to_me&state=opened&per_page=100&page=1': [
        mk(2, 10),
        mk(1, 10),
      ],
      '/merge_requests?reviewer_id=7&state=opened&per_page=100&page=1': [mk(3, 11)],
    }),
  )
  const out = await c.listMine()
  expect(out.map((m) => m.iid).sort()).toEqual(['1', '2', '3'])
})

it('factory returns null when no base url', async () => {
  const f = new GitLabMrClientFactory(
    new ConnectorAccess(new InMemoryConnectorCredentialStore()),
    () => '',
  )
  expect(await f.forIdentity({ username: 'u', role: 'Dev' })).toBeNull()
})

it('factory returns null when the user has no gitlab credential', async () => {
  const f = new GitLabMrClientFactory(
    new ConnectorAccess(new InMemoryConnectorCredentialStore()),
    () => 'https://gl',
  )
  expect(await f.forIdentity({ username: 'u', role: 'Dev' })).toBeNull()
})

it('factory builds a client from the stored PAT', async () => {
  const store = new InMemoryConnectorCredentialStore()
  await store.provide(
    'u',
    'gitlab',
    { kind: 'manual', apiKey: 'glpat', apiSecret: '' },
    '2026-06-22T00:00:00Z',
  )
  const f = new GitLabMrClientFactory(
    new ConnectorAccess(store),
    () => 'https://gl',
    fetchStub({ '/merge_requests': [] }),
  )
  const c = await f.forIdentity({ username: 'u', role: 'Dev' })
  expect(c).not.toBeNull()
  expect(await c!.listMine()).toEqual([])
})

it('factory builds a bearer client from a stored OAuth grant', async () => {
  const store = new InMemoryConnectorCredentialStore()
  await store.provide(
    'u',
    'gitlab',
    {
      kind: 'oauth',
      accessToken: 'oauth-at',
      refreshToken: 'oauth-rt',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      accountEmail: 'u@example.com',
      accountId: '1',
    },
    '2026-06-22T00:00:00Z',
  )
  const headers: unknown[] = []
  const stub = fetchStub({ '/merge_requests': [] })
  const f = new GitLabMrClientFactory(new ConnectorAccess(store), () => 'https://gl', ((
    url: string,
    init?: RequestInit,
  ) => {
    headers.push(init?.headers)
    return stub(url, init)
  }) as typeof fetch)
  await (await f.forIdentity({ username: 'u', role: 'Dev' }))!.listMine()
  expect(headers[0]).toEqual({ Authorization: 'Bearer oauth-at' })
})

it('never leaks the token in a failed-request error', async () => {
  const failing = (async () => ({
    ok: false,
    status: 401,
    text: async () => 'unauthorized',
  })) as unknown as typeof fetch
  const c = new GitLabMrClient('https://gl', PAT('glpat-secret'), failing)
  await expect(c.listMine()).rejects.toThrow(/401/)
  await c.listMine().catch((e: Error) => expect(e.message).not.toContain('glpat-secret'))
})

// `UC-S4-9`/`UC-S4-10`'s stopgap: the ONE place this codebase performs a real GitLab merge.
describe('merge', () => {
  it('always squashes and passes the caller-supplied commit message through unchanged', async () => {
    const calls: { method: string; path: string; body: unknown }[] = []
    const f = (async (url: string, init?: RequestInit) => {
      const path = url.replace(/^.*\/api\/v4/, '')
      calls.push({
        method: init?.method ?? 'GET',
        path,
        body: init?.body ? JSON.parse(init.body as string) : undefined,
      })
      if (init?.method === 'PUT') return { ok: true, text: async () => '' } as Response
      const [route] = path.split('?')
      if (route.endsWith('/changes'))
        return { ok: true, text: async () => '{"changes":[]}' } as Response
      if (route.endsWith('/notes')) return { ok: true, text: async () => '[]' } as Response
      return { ok: true, text: async () => JSON.stringify(mrJson) } as Response
    }) as unknown as typeof fetch
    const c = new GitLabMrClient('https://gl', PAT('glpat'), f)

    const detail = await c.merge(
      'workbench-demo/billing',
      '42',
      'feat(x): y\n\nAI-Contribution: ai-reviewed',
    )

    expect(detail.iid).toBe('42')
    const put = calls.find((call) => call.method === 'PUT')
    expect(put?.path).toBe('/projects/workbench-demo%2Fbilling/merge_requests/42/merge')
    expect(put?.body).toEqual({
      squash: true,
      squash_commit_message: 'feat(x): y\n\nAI-Contribution: ai-reviewed',
    })
  })

  it('surfaces GitLab’s own refusal reason rather than a bare status code', async () => {
    const f = (async () => ({
      ok: false,
      status: 405,
      text: async () => JSON.stringify({ message: '405 Method Not Allowed' }),
    })) as unknown as typeof fetch
    const c = new GitLabMrClient('https://gl', PAT('glpat'), f)

    await expect(c.merge('workbench-demo/billing', '42', 'msg')).rejects.toThrow(
      /Method Not Allowed/,
    )
  })
})

it('listMine and detail read past the first page', async () => {
  const mk = (iid: number) => ({ ...mrJson, iid, project_id: 10 })
  const note = (n: number) => ({ id: n, body: `n${n}`, author: { username: 'a' }, created_at: 'x' })
  const urls: string[] = []
  const f = (async (url: string) => {
    urls.push(url)
    const u = new URL(url)
    const path = u.pathname.replace('/api/v4', '')
    const page = Number(u.searchParams.get('page') ?? '1')
    let body: unknown = null
    let hasNext = false
    if (path === '/user') body = {}
    else if (path === '/merge_requests') {
      body = page === 1 ? [mk(1), mk(2)] : [mk(3)]
      hasNext = page === 1 && u.searchParams.get('scope') === 'created_by_me'
      if (u.searchParams.get('scope') !== 'created_by_me') body = []
    } else if (path.endsWith('/changes')) body = { changes: [] }
    else if (path.endsWith('/notes')) {
      body = page === 1 ? [note(1)] : [note(2)]
      hasNext = page === 1
    } else body = mk(1)
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'x-next-page': hasNext ? String(page + 1) : '' },
    })
  }) as unknown as typeof fetch
  const c = new GitLabMrClient('https://gl', PAT('glpat'), f)
  expect((await c.listMine()).map((m) => m.iid).sort()).toEqual(['1', '2', '3'])
  await c.detail('workbench-demo/billing', '1')
  expect(urls.some((u) => u.includes('/notes') && u.includes('page=2'))).toBe(true)
})
