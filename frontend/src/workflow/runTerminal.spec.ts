import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

const openWsSession = vi.fn()
vi.mock('@/terminal/wsSession', () => ({ openWsSession }))

// The WebSocket URL is logged by proxies and kept in history, so it carries a one-time stream
// ticket fetched with the session bearer in a header, never the bearer itself.
describe('openDebugTerminalSession', () => {
  let tickets: number
  beforeEach(() => {
    openWsSession.mockReset()
    tickets = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ticket: `ticket-${++tickets}`, expiresInMs: 60_000 }),
      })),
    )
  })
  afterEach(() => vi.unstubAllGlobals())

  it('asks for a debug-terminal ticket with the session bearer in the header', async () => {
    openWsSession.mockResolvedValue({ kind: 'stream' })
    const { openDebugTerminalSession } = await import('./runTerminal')

    await openDebugTerminalSession('s-9', 'session-wang')

    expect(fetch).toHaveBeenCalledWith(
      '/api/auth/stream-ticket',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer session-wang' }),
        body: JSON.stringify({ kind: 'debug-terminal' }),
      }),
    )
  })

  it('builds the HAC stream URL from streamId and the ticket, and never the session token', async () => {
    openWsSession.mockResolvedValue({ kind: 'stream' })
    const { openDebugTerminalSession } = await import('./runTerminal')

    await openDebugTerminalSession('s-9', 'session-wang')

    const raw = openWsSession.mock.calls[0][0] as string
    const url = new URL(raw)
    expect(url.pathname).toBe('/api/hac/terminal/stream')
    expect(url.searchParams.get('streamId')).toBe('s-9')
    expect(openWsSession.mock.calls[0][1]).toEqual({ readyOnOpen: true })
    expect(url.searchParams.get('ticket')).toBe('ticket-1')
    expect(url.searchParams.get('token')).toBeNull()
    expect(raw).not.toContain('session-wang')
    // ws on http, wss on https — mixed content gets blocked outright by the browser.
    expect(url.protocol).toBe(location.protocol === 'https:' ? 'wss:' : 'ws:')
  })

  it('fetches a fresh ticket for every (re)connect', async () => {
    openWsSession.mockResolvedValue({ kind: 'stream' })
    const { openDebugTerminalSession } = await import('./runTerminal')

    await openDebugTerminalSession('s-9', 'session-wang')
    await openDebugTerminalSession('s-9', 'session-wang')

    const ticketOf = (i: number) =>
      new URL(openWsSession.mock.calls[i][0] as string).searchParams.get('ticket')
    expect(ticketOf(0)).toBe('ticket-1')
    expect(ticketOf(1)).toBe('ticket-2')
  })

  it('rejects without connecting when no ticket is issued', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) })),
    )
    const { openDebugTerminalSession } = await import('./runTerminal')
    await expect(openDebugTerminalSession('s-9', 'session-wang')).rejects.toThrow()
    expect(openWsSession).not.toHaveBeenCalled()
  })

  it('rejects without sending when there is no token — an empty token hitting a 4401 would only show "connection failed"', async () => {
    const { openDebugTerminalSession } = await import('./runTerminal')
    await expect(openDebugTerminalSession('s-9', null)).rejects.toThrow(/sign in/i)
    expect(openWsSession).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })
})
