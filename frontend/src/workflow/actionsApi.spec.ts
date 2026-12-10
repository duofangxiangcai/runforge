import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { postAction } from './actionsApi'

// POST /api/actions: an Idempotency-Key goes with every request, a blank reason never leaves the
// page, and a refusal (409/403/422 with a refusal body) is an answer, not a thrown error.

const target = { run: 'r', entryKey: 'e' }

beforeEach(() => setActivePinia(createPinia()))
afterEach(() => vi.unstubAllGlobals())

describe('postAction', () => {
  it('sends the Idempotency-Key it is given', async () => {
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ result: 'recorded', actionRecordId: 'a' })),
    )
    vi.stubGlobal('fetch', fetch)
    await postAction({ action: 'comment', target, reason: 'x' }, 'key-12345678')
    const init = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('key-12345678')
  })

  it('returns a refusal body instead of throwing', async () => {
    const body = { result: 'refused', refusalRecordId: 'f', kind: 'staleEntryKey', text: 'moved' }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(body), { status: 409 })),
    )
    expect(await postAction({ action: 'kill', target, reason: 'x' })).toEqual(body)
  })

  it('refuses a blank reason before sending', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await expect(postAction({ action: 'kill', target, reason: '  ' })).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
  })
})
