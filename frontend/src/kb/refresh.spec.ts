import { afterEach, describe, expect, it, vi } from 'vitest'
import { triggerRefresh } from './refresh'

afterEach(() => vi.unstubAllGlobals())

describe('kb refresh client', () => {
  // The store shows `err.message` to the reader; "500 Internal Server Error" tells them nothing the
  // backend's own sentence would.
  it('rejects with the message the backend wrote, not the status line', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ statusCode: 503, message: 'No GitLab credential configured' }),
            { status: 503, statusText: 'Service Unavailable' },
          ),
      ),
    )
    await expect(triggerRefresh(() => 'tok')).rejects.toMatchObject({
      status: 503,
      message: 'No GitLab credential configured',
    })
  })

  it('reads the token when the request is made', async () => {
    let init: RequestInit | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, i: RequestInit) => {
        init = i
        return new Response(JSON.stringify({ state: 'idle' }), { status: 200 })
      }),
    )
    const token = vi.fn(() => 'tok')
    await triggerRefresh(token)
    expect(token).toHaveBeenCalled()
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer tok')
  })
})
