import { vi } from 'vitest'

// Test helper for code that goes through `apiFetch`: stubs `fetch` with queued answers and records
// the calls. Usage:
//   const api = mockApiFetch()
//   api.reply(200, { ok: true })        // JSON answer
//   api.reply(409, { message: 'busy' }) // error answer
//   api.fail(new TypeError('offline'))  // network failure
//   ...
//   expect(api.calls[0].url).toBe('/api/x')
//   api.restore()

export interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  body: unknown
}

type Step = { kind: 'reply'; status: number; body: unknown } | { kind: 'fail'; error: unknown }

// The URL a fetch was called with; a URL object prints its href, as String() did.
function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

// The response text a queued body stands for: nothing, the string itself, or its JSON.
function textOf(body: unknown): string {
  if (body === undefined || body === null) return ''
  if (typeof body === 'string') return body
  return JSON.stringify(body)
}

export function mockApiFetch() {
  const queue: Step[] = []
  const calls: RecordedCall[] = []
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const step = queue.shift()
    if (!step) throw new Error('mockApiFetch: no answer queued for ' + urlOf(input))
    const raw = init?.body
    let body: unknown = raw ?? null
    if (typeof raw === 'string') {
      try {
        body = JSON.parse(raw)
      } catch {
        body = raw
      }
    }
    calls.push({
      url: urlOf(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body,
    })
    if (step.kind === 'fail') throw step.error
    const text = textOf(step.body)
    return new Response(step.status === 204 ? null : text, { status: step.status })
  })
  return {
    calls,
    reply(status: number, body?: unknown) {
      queue.push({ kind: 'reply', status, body })
    },
    fail(error: unknown) {
      queue.push({ kind: 'fail', error })
    },
    restore() {
      spy.mockRestore()
    },
  }
}
