import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { apiAt, apiFetch } from './apiFetch'
import { ApiError } from './ApiError'
import { installUnauthorizedHook } from '@/auth/unauthorizedHook'
import { mockApiFetch } from './testing'

let api: ReturnType<typeof mockApiFetch>

beforeEach(() => {
  setActivePinia(createPinia())
  api = mockApiFetch()
})
afterEach(() => api.restore())

async function failure(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError)
    return e as ApiError
  }
  throw new Error('expected apiFetch to reject')
}

describe('apiFetch success', () => {
  it('returns the parsed JSON body and sends the store token', async () => {
    useAuthStore().token = 'tok-1'
    api.reply(200, { a: 1 })
    await expect(apiFetch<{ a: number }>('/api/x')).resolves.toEqual({ a: 1 })
    expect(api.calls[0].headers.Authorization).toBe('Bearer tok-1')
  })

  it('sends no Authorization header without a token', async () => {
    api.reply(200, {})
    await apiFetch('/api/x')
    expect(api.calls[0].headers.Authorization).toBeUndefined()
  })

  it('serialises an object body as JSON and appends the query', async () => {
    api.reply(200, {})
    await apiFetch('/api/x', { method: 'POST', body: { n: 1 }, query: { a: 'b', c: undefined } })
    expect(api.calls[0]).toMatchObject({ url: '/api/x?a=b', method: 'POST', body: { n: 1 } })
    expect(api.calls[0].headers['Content-Type']).toBe('application/json')
  })

  it('gives null for an empty 204 answer and uses an explicit token accessor', async () => {
    api.reply(204)
    await expect(apiFetch('/api/x', { token: () => 'explicit' })).resolves.toBeNull()
    expect(api.calls[0].headers.Authorization).toBe('Bearer explicit')
  })
})

describe('apiFetch HTTP error mapping', () => {
  it('maps a Nest message to message, status and code', async () => {
    api.reply(409, { statusCode: 409, message: 'run is busy', code: 'busy' })
    const e = await failure(apiFetch('/api/x'))
    expect(e).toMatchObject({ kind: 'http', status: 409, message: 'run is busy', code: 'busy' })
    expect(e.isConflict).toBe(true)
  })

  it('keeps a reason list and joins it for the message', async () => {
    api.reply(400, { message: ['a is required', 'b is wrong'] })
    const e = await failure(apiFetch('/api/x'))
    expect(e.messages).toEqual(['a is required', 'b is wrong'])
    expect(e.message).toBe('a is required; b is wrong')
  })

  it('falls back to the status line for a non-JSON body', async () => {
    api.reply(502, '<html>bad gateway</html>')
    const e = await failure(apiFetch('/api/x'))
    expect(e.status).toBe(502)
    expect(e.message).toBe('502')
    expect(e.body).toBe('<html>bad gateway</html>')
  })

  it('maps a network failure to status 0', async () => {
    api.fail(new TypeError('offline'))
    const e = await failure(apiFetch('/api/x'))
    expect(e).toMatchObject({ kind: 'network', status: 0, message: 'offline' })
    expect(e.isNetwork).toBe(true)
  })

  it('maps a 2xx non-JSON body to a parse error', async () => {
    api.reply(200, 'not json')
    const e = await failure(apiFetch('/api/x'))
    expect(e.kind).toBe('parse')
  })
})

describe('apiFetch auth failure', () => {
  it('maps 401 to an auth error carrying the session code', async () => {
    api.reply(401, { message: 'session expired', code: 'session-invalid' })
    const e = await failure(apiFetch('/api/x'))
    expect(e).toMatchObject({ kind: 'auth', status: 401, code: 'session-invalid' })
    expect(e.isAuth).toBe(true)
  })

  it('treats 403 as an ordinary http error that reports isForbidden', async () => {
    api.reply(403, { message: 'no' })
    const e = await failure(apiFetch('/api/x'))
    expect(e.kind).toBe('http')
    expect(e.isForbidden).toBe(true)
  })
})

describe('apiFetch next to the unauthorized hook', () => {
  it('still lets the hook sign out on a session-invalid 401', async () => {
    const auth = useAuthStore()
    auth.token = 'tok-1'
    const signOut = vi.spyOn(auth, 'handleUnauthorized').mockResolvedValue(undefined as never)
    const uninstall = installUnauthorizedHook()
    try {
      api.reply(401, { message: 'session expired', code: 'session-invalid' })
      const e = await failure(apiFetch('/api/x'))
      expect(e.isAuth).toBe(true)
      await vi.waitFor(() => expect(signOut).toHaveBeenCalledTimes(1))
    } finally {
      uninstall()
    }
  })
})

describe('apiFetch abort and parse modes', () => {
  it('reports an aborted request as aborted, not as a network failure', async () => {
    api.fail(new DOMException('The operation was aborted.', 'AbortError'))
    const e = await failure(apiFetch('/api/x'))
    expect(e.kind).toBe('aborted')
    expect(e.isAborted).toBe(true)
    expect(e.isNetwork).toBe(false)
  })

  it("returns the raw text with parse: 'text'", async () => {
    api.reply(200, 'plain words')
    await expect(apiFetch<string>('/api/x', { parse: 'text' })).resolves.toBe('plain words')
  })

  it("returns the Response with parse: 'response'", async () => {
    api.reply(200, 'streamed')
    const res = await apiFetch<Response>('/api/x', { parse: 'response' })
    expect(res).toBeInstanceOf(Response)
    expect(await res.text()).toBe('streamed')
  })

  it("keeps the status line as the message with errorText: 'status'", async () => {
    api.reply(409, { message: 'busy now' })
    const e = await failure(apiFetch('/api/x', { errorText: 'status' }))
    expect(e.message.startsWith('409')).toBe(true)
    expect(e.messages).toEqual(['busy now'])
  })
})

describe('apiFetch timeout and caller signal', () => {
  it('sends no signal by default, and a timeout signal when timeoutMs is set', async () => {
    api.reply(200, {})
    api.reply(200, {})
    await apiFetch('/api/x')
    await apiFetch('/api/x', { timeoutMs: 30_000 })
    const calls = vi.mocked(fetch).mock.calls
    expect(calls[0][1]?.signal).toBeUndefined()
    expect(calls[1][1]?.signal).toBeInstanceOf(AbortSignal)
  })

  it('aborts after an explicit timeoutMs and still honours the caller signal', async () => {
    api.reply(200, {})
    const caller = new AbortController()
    await apiFetch('/api/x', { timeoutMs: 5, signal: caller.signal })
    const sig = vi.mocked(fetch).mock.calls.at(-1)![1]!.signal!
    expect(sig.aborted).toBe(false)
    caller.abort()
    expect(sig.aborted).toBe(true)
    api.reply(200, {})
    await apiFetch('/api/x', { timeoutMs: 5 })
    const t = vi.mocked(fetch).mock.calls.at(-1)![1]!.signal!
    await new Promise((r) => setTimeout(r, 30))
    expect(t.aborted).toBe(true)
  })

  it('aborts the request when the caller aborts', async () => {
    const caller = new AbortController()
    api.fail(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    const p = failure(apiFetch('/api/x', { signal: caller.signal }))
    caller.abort()
    expect((await p).kind).toBe('aborted')
    expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true)
  })
})

describe('apiAt', () => {
  it('prefixes the base path and applies the default token', async () => {
    api.reply(200, { ok: true })
    await apiAt('/api/x', { token: () => 't' })('/y', { method: 'POST' })
    expect(api.calls[0]).toMatchObject({ url: '/api/x/y', method: 'POST' })
    expect(api.calls[0].headers.Authorization).toBe('Bearer t')
  })

  it('lets init.token override the default', async () => {
    api.reply(200, {})
    await apiAt('/api/x', { token: () => 't' })('', { token: () => 'u' })
    expect(api.calls[0].url).toBe('/api/x')
    expect(api.calls[0].headers.Authorization).toBe('Bearer u')
  })
})

describe('apiFetch request id', () => {
  it('sends a fresh UUID x-request-id on every call', async () => {
    api.reply(200, {})
    api.reply(200, {})
    await apiFetch('/api/x')
    await apiFetch('/api/x')
    const [a, b] = api.calls.map((c) => c.headers['x-request-id'])
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(b).not.toBe(a)
  })
})
