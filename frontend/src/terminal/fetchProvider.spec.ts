import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFetchTerminalService } from './fetchProvider'

const { openWsSession } = vi.hoisted(() => ({
  openWsSession: vi.fn(async (_url: string) => ({ kind: 'stream' })),
}))
vi.mock('./wsSession', () => ({ openWsSession }))

function mockFetch(init: { status?: number; text?: string }) {
  const status = init.status ?? 200
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? 'OK' : status === 204 ? 'No Content' : 'Error',
      json: () => (init.text ? Promise.resolve(JSON.parse(init.text)) : Promise.resolve({})),
      text: () => Promise.resolve(init.text ?? ''),
    }),
  )
}

afterEach(() => vi.unstubAllGlobals())

describe('createFetchTerminalService — response parsing', () => {
  // No route on this BFF answers 204/205 today (removeProfile answers 200 with `{ ok: true }`), but
  // the branch is defensive for a route that starts to.
  it('does not throw a JSON SyntaxError on a 204 No Content', async () => {
    mockFetch({ status: 204, text: '' })
    const service = createFetchTerminalService(() => 'tok')
    await expect(service.deleteProfile('p1')).resolves.toBeUndefined()
  })

  // What removeProfile actually answers today: 200 with a real JSON body (deleteProfile's own
  // return type is Promise<void>, so the body is parsed and discarded, not surfaced).
  it('resolves normally when deleteProfile answers 200 with a body', async () => {
    mockFetch({ status: 200, text: JSON.stringify({ ok: true }) })
    const service = createFetchTerminalService(() => 'tok')
    await expect(service.deleteProfile('p1')).resolves.toBeUndefined()
  })

  it('resolves normally on a well-formed 200 body', async () => {
    mockFetch({ status: 200, text: JSON.stringify([{ id: 'p1', name: 'box' }]) })
    const service = createFetchTerminalService(() => 'tok')
    await expect(service.listProfiles()).resolves.toEqual([{ id: 'p1', name: 'box' }])
  })

  it('turns a malformed 2xx body into a handled Error, not a raw JSON SyntaxError', async () => {
    mockFetch({ status: 200, text: '<html>gateway</html>' })
    const service = createFetchTerminalService(() => 'tok')
    const err = await service.listProfiles().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(SyntaxError)
    expect((err as Error).message).toContain('malformed response body')
  })

  // A 200 with an empty body on a normally-populated endpoint is not "no content" — the caller
  // declares a non-optional `Promise<ConnectionProfile[]>`, so this must fail the same way a
  // malformed body does, not silently resolve `undefined`.
  it('turns an empty 200 body into a handled Error on an endpoint that always has content', async () => {
    mockFetch({ status: 200, text: '' })
    const service = createFetchTerminalService(() => 'tok')
    const err = await service.listProfiles().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(SyntaxError)
    expect((err as Error).message).toContain('malformed response body')
  })
})

// The WebSocket URL is logged by proxies and kept in history, so it carries a one-time stream
// ticket fetched with the session bearer in a header, never the bearer itself.
describe('createFetchTerminalService: opening a session', () => {
  it('connects with a fresh terminal ticket each time, never the session token', async () => {
    let tickets = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ticket: `ticket-${++tickets}`, expiresInMs: 60_000 }),
      })),
    )
    const service = createFetchTerminalService(() => 'session-wang')
    await service.openSession('prof-1')
    await service.openSession('prof-1')

    expect(fetch).toHaveBeenCalledWith(
      '/api/auth/stream-ticket',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer session-wang' }),
        body: JSON.stringify({ kind: 'terminal' }),
      }),
    )
    const urls = openWsSession.mock.calls.map((c) => c[0] as string)
    expect(urls.map((u) => new URL(u).searchParams.get('ticket'))).toEqual(['ticket-1', 'ticket-2'])
    expect(urls.every((u) => !u.includes('session-wang') && !u.includes('token='))).toBe(true)
    expect(new URL(urls[0]).searchParams.get('profileId')).toBe('prof-1')
  })
})
