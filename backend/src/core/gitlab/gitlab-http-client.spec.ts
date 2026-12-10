import { GitLabHttpClient, GitLabHttpError, type GitLabFetch } from './gitlab-http-client'

interface Reply {
  status?: number
  body?: unknown
  headers?: Record<string, string>
}

// A fetch stub that answers from a queue and records each request.
function stub(replies: Reply[]) {
  const calls: { url: string; init?: RequestInit }[] = []
  const fetchFn: GitLabFetch = async (url, init) => {
    calls.push({ url, init })
    const r = replies[Math.min(calls.length - 1, replies.length - 1)]
    const text =
      r.body === undefined ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body)
    return new Response(r.status === 204 ? null : text, {
      status: r.status ?? 200,
      headers: r.headers,
    })
  }
  return { fetchFn, calls }
}

const client = (fetchFn: GitLabFetch, extra: { maxPages?: number; perPage?: number } = {}) =>
  new GitLabHttpClient({ baseUrl: 'https://gl.test/', token: 'secret-token', fetchFn, ...extra })

describe('GitLabHttpClient requests', () => {
  it('sends the token header, builds the v4 URL and parses JSON', async () => {
    const { fetchFn, calls } = stub([{ body: { id: 7 } }])
    const out = await client(fetchFn).get<{ id: number }>('/projects/7', {
      a: 'x y',
      skip: undefined,
    })
    expect(out).toEqual({ id: 7 })
    expect(calls[0].url).toBe('https://gl.test/api/v4/projects/7?a=x+y')
    expect((calls[0].init?.headers as Record<string, string>)['PRIVATE-TOKEN']).toBe('secret-token')
  })

  it('GitLabHttpClient sends Authorization: Bearer for tokenKind bearer and PRIVATE-TOKEN otherwise', async () => {
    const { fetchFn, calls } = stub([{ body: {} }])
    const opts = { baseUrl: 'https://gl.test/', token: 'tok', fetchFn }
    await new GitLabHttpClient({ ...opts, tokenKind: 'bearer' }).get('/user')
    await new GitLabHttpClient({ ...opts, tokenKind: 'private' }).get('/user')
    await new GitLabHttpClient(opts).get('/user')
    const headers = calls.map((c) => c.init?.headers as Record<string, string>)
    expect(headers[0]).toEqual({ Authorization: 'Bearer tok' })
    expect(headers[1]).toEqual({ 'PRIVATE-TOKEN': 'tok' })
    expect(headers[2]).toEqual({ 'PRIVATE-TOKEN': 'tok' })
  })

  it('sends a JSON body on POST and returns null for an empty response', async () => {
    const { fetchFn, calls } = stub([{ status: 204 }])
    expect(await client(fetchFn).post('/x', { a: 1 })).toBeNull()
    expect(calls[0].init?.method).toBe('POST')
    expect(calls[0].init?.body).toBe('{"a":1}')
    expect((calls[0].init?.headers as Record<string, string>)['Content-Type']).toBe(
      'application/json',
    )
  })

  it('maps a failure to GitLabHttpError carrying the reason but never the token', async () => {
    const { fetchFn } = stub([{ status: 405, body: { message: 'Method Not Allowed' } }])
    const err = await client(fetchFn)
      .put('/merge_requests/1/merge')
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GitLabHttpError)
    expect((err as GitLabHttpError).status).toBe(405)
    expect((err as Error).message).toBe(
      'GitLab PUT /merge_requests/1/merge -> 405: Method Not Allowed',
    )
    expect((err as Error).message).not.toContain('secret-token')
  })

  it('falls back to the raw text for a non-JSON error body', async () => {
    const { fetchFn } = stub([{ status: 502, body: '<html>bad gateway</html>' }])
    await expect(client(fetchFn).get('/x')).rejects.toThrow('502: <html>bad gateway</html>')
  })

  it('rejects a missing base URL', () => {
    expect(() => new GitLabHttpClient({ baseUrl: ' / ', token: 't' })).toThrow('base URL')
  })
})

describe('GitLabHttpClient.paginate', () => {
  it('follows X-Next-Page across every page and stops at the last one', async () => {
    const { fetchFn, calls } = stub([
      { body: [1, 2], headers: { 'X-Next-Page': '2' } },
      { body: [3, 4], headers: { 'X-Next-Page': '3' } },
      { body: [5], headers: { 'X-Next-Page': '' } },
    ])
    const items = await client(fetchFn).paginate<number>('/projects', { state: 'opened' })
    expect(items).toEqual([1, 2, 3, 4, 5])
    expect(calls).toHaveLength(3)
    expect(calls.map((c) => new URL(c.url).searchParams.get('page'))).toEqual(['1', '2', '3'])
    expect(new URL(calls[0].url).searchParams.get('per_page')).toBe('100')
    expect(new URL(calls[0].url).searchParams.get('state')).toBe('opened')
  })

  it('falls back to Link rel=next when X-Next-Page is absent, without following its host', async () => {
    const link = (p: number) =>
      `<https://elsewhere.test/api/v4/projects?page=${p}&per_page=100>; rel="next", <https://x/y?page=9>; rel="last"`
    const { fetchFn, calls } = stub([
      { body: ['a'], headers: { Link: link(2) } },
      { body: ['b'], headers: { Link: '<https://x/y?page=1>; rel="prev"' } },
    ])
    expect(await client(fetchFn).paginate('/projects')).toEqual(['a', 'b'])
    expect(calls).toHaveLength(2)
    expect(calls[1].url.startsWith('https://gl.test/api/v4/projects?')).toBe(true)
  })

  it('stops at the page cap and reports the list as truncated', async () => {
    const { fetchFn, calls } = stub([{ body: [1], headers: { 'X-Next-Page': '99' } }])
    const c = client(
      async (u, i) => {
        const r = await fetchFn(u, i)
        return new Response(await r.text(), {
          headers: { 'X-Next-Page': String(calls.length + 1) },
        })
      },
      { maxPages: 3 },
    )
    const res = await c.paginateResult<number>('/projects')
    expect(calls).toHaveLength(3)
    expect(res).toEqual({ items: [1, 1, 1], truncated: true })
  })

  // A caller's cancel takes effect on the page in flight, and no later page is asked for.
  it('passes the caller signal to every page and stops when it aborts', async () => {
    const ctrl = new AbortController()
    const calls: string[] = []
    const fetchFn: GitLabFetch = async (url, init) => {
      calls.push(url)
      if (calls.length === 1) {
        return new Response('[1]', { headers: { 'X-Next-Page': '2' } })
      }
      ctrl.abort()
      return new Promise<Response>((_resolve, reject) => {
        const s = init?.signal
        if (s?.aborted) reject(s.reason)
        else s?.addEventListener('abort', () => reject(s.reason), { once: true })
      })
    }
    await expect(
      client(fetchFn).paginateResult<number>('/projects', undefined, { signal: ctrl.signal }),
    ).rejects.toBeDefined()
    expect(calls).toHaveLength(2)
  })

  it('does not loop when GitLab names a next page that does not advance', async () => {
    const { fetchFn, calls } = stub([{ body: [1], headers: { 'X-Next-Page': '1' } }])
    expect(await client(fetchFn).paginate('/projects')).toEqual([1])
    expect(calls).toHaveLength(1)
  })

  it('honours a caller per_page and starting page', async () => {
    const { fetchFn, calls } = stub([{ body: [] }])
    await client(fetchFn, { perPage: 20 }).paginate('/p', { page: 4 })
    const q = new URL(calls[0].url).searchParams
    expect([q.get('page'), q.get('per_page')]).toEqual(['4', '20'])
  })

  it('propagates an error from a later page', async () => {
    const { fetchFn } = stub([
      { body: [1], headers: { 'X-Next-Page': '2' } },
      { status: 500, body: { message: 'boom' } },
    ])
    await expect(client(fetchFn).paginate('/projects')).rejects.toBeInstanceOf(GitLabHttpError)
  })
})

describe('GitLabHttpClient hardening', () => {
  it('does not follow a redirect and sends the token nowhere else', async () => {
    const { fetchFn, calls } = stub([
      { status: 302, headers: { location: 'https://evil.test/steal' } },
      { body: { id: 1 } },
    ])
    await expect(client(fetchFn).get('/projects/1')).rejects.toThrow(/302/)
    expect(calls).toHaveLength(1)
    expect(calls[0].init?.redirect).toBe('manual')
    expect(calls[0].url.startsWith('https://gl.test/')).toBe(true)
  })

  it('keeps a next URL that contains a comma', async () => {
    const link =
      '<https://gl.test/api/v4/x?labels=a,b&page=2>; rel="next", <https://gl.test/api/v4/x?page=1>; rel="first"'
    const { fetchFn, calls } = stub([{ body: [1], headers: { link } }, { body: [2] }])
    expect(await client(fetchFn).paginate('/x')).toEqual([1, 2])
    expect(calls).toHaveLength(2)
  })

  it('does not take rel="nextfoo" for a next page', async () => {
    const { fetchFn, calls } = stub([
      { body: [1], headers: { link: '<https://gl.test/api/v4/x?page=2>; rel="nextfoo"' } },
    ])
    expect(await client(fetchFn).paginate('/x')).toEqual([1])
    expect(calls).toHaveLength(1)
  })

  it('throws on a non-array body in paginate instead of reading it as empty', async () => {
    const { fetchFn } = stub([{ body: { message: 'proxy page' } }])
    await expect(client(fetchFn).paginate('/x')).rejects.toBeInstanceOf(GitLabHttpError)
  })

  it('strips a trailing /api/v4 from the base URL', async () => {
    const { fetchFn, calls } = stub([{ body: {} }])
    await new GitLabHttpClient({ baseUrl: 'https://gl.test/api/v4/', token: 't', fetchFn }).get(
      '/a',
    )
    expect(calls[0].url).toBe('https://gl.test/api/v4/a')
  })
})

describe('GitLabHttpClient timeout and retry', () => {
  const fast = (fetchFn: GitLabFetch, extra: { timeoutMs?: number } = {}) =>
    new GitLabHttpClient({
      baseUrl: 'https://gl.test/',
      token: 't',
      fetchFn,
      retryBaseMs: 1,
      ...extra,
    })

  it('aborts a stalled fetch at the timeout', async () => {
    const fetchFn: GitLabFetch = (_url, init) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
      )
    await expect(fast(fetchFn, { timeoutMs: 20 }).get('/x')).rejects.toMatchObject({
      name: 'TimeoutError',
    })
  })

  it('retries a 429 with Retry-After and then succeeds', async () => {
    const { fetchFn, calls } = stub([
      { status: 429, headers: { 'retry-after': '0' } },
      { body: { ok: true } },
    ])
    expect(await fast(fetchFn).get('/x')).toEqual({ ok: true })
    expect(calls).toHaveLength(2)
  })

  it('gives up after three tries on a persistent 503', async () => {
    const { fetchFn, calls } = stub([{ status: 503 }])
    await expect(fast(fetchFn).get('/x')).rejects.toMatchObject({ status: 503 })
    expect(calls).toHaveLength(3)
  })

  it('never retries a non-GET', async () => {
    const { fetchFn, calls } = stub([{ status: 503 }, { body: {} }])
    await expect(fast(fetchFn).post('/x', {})).rejects.toMatchObject({ status: 503 })
    expect(calls).toHaveLength(1)
  })

  it('does not retry when the caller aborted before the retry wait', async () => {
    const ac = new AbortController()
    let n = 0
    const fetchFn: GitLabFetch = async () => {
      n++
      ac.abort(new Error('caller gone'))
      return new Response(null, { status: 503, headers: { 'retry-after': '30' } })
    }
    await expect(fast(fetchFn).request('GET', '/x', { signal: ac.signal })).rejects.toThrow(
      'caller gone',
    )
    expect(n).toBe(1)
  })
})

// GitLab's GraphQL endpoint sits beside REST, not under `/api/v4`, and takes the same token. The
// read of a pipeline's error messages once posted to it on its own with `Authorization: Bearer`
// while every REST read sent `PRIVATE-TOKEN`, and GitLab answered it anonymously.
describe('GitLabHttpClient.graphql', () => {
  const QUERY = 'query { currentUser { username } }'

  it('posts the query to /api/graphql with the REST auth header and returns the body', async () => {
    const { fetchFn, calls } = stub([{ body: { data: { currentUser: { username: 'svc' } } } }])
    const out = await client(fetchFn).graphql<{ currentUser: { username: string } }>(QUERY, {
      fullPath: 'grp/proj',
    })

    expect(out).toEqual({ data: { currentUser: { username: 'svc' } } })
    expect(calls[0].url).toBe('https://gl.test/api/graphql')
    const init = calls[0].init
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('manual')
    expect(init?.headers).toMatchObject({
      'PRIVATE-TOKEN': 'secret-token',
      'Content-Type': 'application/json',
    })
    expect(JSON.parse(String(init?.body))).toEqual({
      query: QUERY,
      variables: { fullPath: 'grp/proj' },
    })
  })

  it('sends Authorization: Bearer for an OAuth token, as REST does', async () => {
    const { fetchFn, calls } = stub([{ body: { data: null } }])
    await new GitLabHttpClient({
      baseUrl: 'https://gl.test',
      token: 'oauth',
      tokenKind: 'bearer',
      fetchFn,
    }).graphql(QUERY)
    const headers = calls[0].init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer oauth')
    expect(headers['PRIVATE-TOKEN']).toBeUndefined()
  })

  it('returns GraphQL errors in the body rather than throwing on them', async () => {
    const { fetchFn } = stub([{ body: { errors: [{ message: 'Field x does not exist' }] } }])
    expect(await client(fetchFn).graphql(QUERY)).toEqual({
      errors: [{ message: 'Field x does not exist' }],
    })
  })

  it('throws a GitLabHttpError for a non-2xx answer, without the token', async () => {
    const { fetchFn, calls } = stub([{ status: 503, body: { message: 'down' } }])
    const err = await client(fetchFn)
      .graphql(QUERY)
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GitLabHttpError)
    expect(err).toMatchObject({ status: 503, method: 'POST', path: '/api/graphql', detail: 'down' })
    expect(String((err as Error).message)).not.toContain('secret-token')
    expect(calls).toHaveLength(1)
  })

  it('does not follow a redirect', async () => {
    const { fetchFn, calls } = stub([{ status: 302, headers: { location: 'https://evil.test/' } }])
    await expect(client(fetchFn).graphql(QUERY)).rejects.toMatchObject({ status: 302 })
    expect(calls).toHaveLength(1)
  })

  it('throws a GitLabHttpError for a 2xx body that is not JSON', async () => {
    const { fetchFn } = stub([{ body: '<html>proxy</html>' }])
    await expect(client(fetchFn).graphql(QUERY)).rejects.toMatchObject({
      name: 'GitLabHttpError',
      status: 200,
      detail: 'response body is not JSON',
    })
  })

  it('aborts at the timeout', async () => {
    const fetchFn: GitLabFetch = (_url, init) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
      )
    await expect(
      new GitLabHttpClient({
        baseUrl: 'https://gl.test',
        token: 't',
        fetchFn,
        timeoutMs: 20,
      }).graphql(QUERY),
    ).rejects.toMatchObject({ name: 'TimeoutError' })
  })
})
