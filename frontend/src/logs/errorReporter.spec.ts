import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { createApp } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { ApiError } from '@/api/ApiError'
import { useAuthStore } from '@/stores/auth'
import { mockApiFetch } from '@/api/testing'
import {
  defaultSend,
  installErrorReporter,
  splitIntoBatches,
  installReporterWhileEnabled,
  reportApiError,
  type ClientReport,
  type SendReports,
} from './errorReporter'

let sent: ClientReport[][]
let send: Mock<SendReports>
let uninstall: (() => void) | null
let app: ReturnType<typeof createApp>

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  sent = []
  send = vi.fn<SendReports>(async (b) => void sent.push(b.reports))
  app = createApp({ render: () => null })
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  uninstall = null
})
afterEach(() => {
  uninstall?.()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function install(s: typeof send = send) {
  uninstall = installErrorReporter(app, s)
}
const flush = () => vi.advanceTimersByTimeAsync(5000)

describe('installErrorReporter', () => {
  it('adds no listeners and no handler until installed', () => {
    const spy = vi.spyOn(window, 'addEventListener')
    expect(app.config.errorHandler).toBeUndefined()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('reports vue, window and unhandledrejection errors', async () => {
    install()
    app.config.errorHandler!(new Error('v'), null, 'info')
    window.dispatchEvent(new ErrorEvent('error', { error: new Error('w'), message: 'w' }))
    const ev = new Event('unhandledrejection') as PromiseRejectionEvent
    Object.assign(ev, { reason: new Error('r') })
    window.dispatchEvent(ev)
    await flush()
    expect(sent).toHaveLength(1)
    expect(sent[0].map((r) => r.kind)).toEqual(['vue-error', 'window-error', 'unhandledrejection'])
    expect(sent[0][0]).toMatchObject({ message: 'v', route: expect.any(String) })
  })

  it('sends two identical errors in a batch once', async () => {
    install()
    const e = new Error('same')
    app.config.errorHandler!(e, null, '')
    app.config.errorHandler!(e, null, '')
    await flush()
    expect(sent[0]).toHaveLength(1)
  })

  it('drops the 51st report', async () => {
    install()
    for (let i = 0; i < 51; i++) app.config.errorHandler!(new Error(`e${i}`), null, '')
    await flush()
    expect(sent.flat()).toHaveLength(50)
    expect(sent.map((b) => b.length)).toEqual([20, 20, 10])
  })

  it('sends the timed flush without keepalive', async () => {
    install()
    app.config.errorHandler!(new Error('t'), null, '')
    await flush()
    expect(send.mock.calls[0][1]).toEqual({ keepalive: false })
  })

  it('splits large reports into bodies of at most 60 000 bytes', async () => {
    install()
    // About 8 KB each: 20 of them would be 160 KB, past the 64 KiB keepalive budget.
    for (let i = 0; i < 20; i++) {
      const e = new Error(`big${i}`)
      e.stack = `λ${i}`.padEnd(8000, 'x')
      app.config.errorHandler!(e, null, '')
    }
    await flush()
    const bytes = sent.map(
      (reports) => new TextEncoder().encode(JSON.stringify({ reports })).length,
    )
    expect(sent.length).toBeGreaterThan(2)
    expect(Math.max(...bytes)).toBeLessThanOrEqual(60_000)
    expect(sent.flat().map((r) => r.message)).toEqual(
      Array.from({ length: 20 }, (_, i) => `big${i}`),
    )
  })

  it('drops a rejected send without retrying or reporting it', async () => {
    const failing = vi.fn(async () => Promise.reject(new Error('down')))
    install(failing)
    app.config.errorHandler!(new Error('x'), null, '')
    await flush()
    await flush()
    expect(failing).toHaveBeenCalledTimes(1)
  })

  it('flushes on pagehide and stops after uninstall', async () => {
    install()
    app.config.errorHandler!(new Error('p'), null, '')
    window.dispatchEvent(new Event('pagehide'))
    expect(sent).toHaveLength(1)
    expect(send.mock.calls[0][1]).toEqual({ keepalive: true })
    const remove = vi.spyOn(window, 'removeEventListener')
    uninstall!()
    uninstall = null
    expect(remove.mock.calls.map((c) => c[0]).sort()).toEqual([
      'error',
      'pagehide',
      'unhandledrejection',
    ])
    expect(app.config.errorHandler).toBeUndefined()
  })
})

describe('splitIntoBatches', () => {
  const report = (bytes: number): ClientReport => {
    const base: ClientReport = { kind: 'vue-error', message: '', route: '/', at: 't' }
    return { ...base, message: 'm'.repeat(bytes - JSON.stringify(base).length) }
  }

  it('fills a body up to exactly 60 000 bytes and no further', () => {
    // envelope 14 + 2 reports + 1 comma = 60 000
    const exact = [report(29_992), report(29_993)]
    expect(splitIntoBatches(exact)).toHaveLength(1)
    expect(new TextEncoder().encode(JSON.stringify({ reports: exact }))).toHaveLength(60_000)
    expect(splitIntoBatches([report(29_992), report(29_994)])).toHaveLength(2)
  })

  it('sends a single report above the budget on its own', () => {
    expect(splitIntoBatches([report(70_000), report(100)]).map((b) => b.length)).toEqual([1, 1])
  })
})

describe('defaultSend', () => {
  it('posts JSON with the bearer token and keepalive only when asked', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      useAuthStore().token = 'tok'
      const body = {
        reports: [{ kind: 'vue-error', message: 'm', route: '/', at: 't' }] as ClientReport[],
      }
      await defaultSend(body, { keepalive: true })
      await defaultSend(body, { keepalive: false })
      const calls = fetchMock.mock.calls as unknown as [string, RequestInit][]
      expect(calls[0][0]).toBe('/api/logs/client')
      expect(calls[0][1]).toMatchObject({
        method: 'POST',
        keepalive: true,
        headers: { Authorization: 'Bearer tok', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(calls[1][1].keepalive).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('is what the reporter uses by default: keepalive on pagehide, not on the timer', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      uninstall = installErrorReporter(app)
      app.config.errorHandler!(new Error('a'), null, '')
      await flush()
      app.config.errorHandler!(new Error('b'), null, '')
      window.dispatchEvent(new Event('pagehide'))
      const calls = fetchMock.mock.calls as unknown as [string, RequestInit][]
      expect(calls.map((c) => c[1].keepalive)).toEqual([false, true])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('reportApiError', () => {
  it('skips a 404 and reports a 503 and a network failure with the request id', async () => {
    install()
    const id = '11111111-1111-4111-8111-111111111111'
    reportApiError(new ApiError({ kind: 'http', status: 404, message: 'nf' }), id)
    reportApiError(new ApiError({ kind: 'http', status: 503, message: 'down' }), id)
    reportApiError(new ApiError({ kind: 'network', status: 0, message: 'offline' }), id)
    await flush()
    expect(sent[0]).toHaveLength(2)
    expect(sent[0][0]).toMatchObject({ kind: 'api-error', status: 503, requestId: id })
    expect(sent[0][1]).toMatchObject({ kind: 'api-error', status: 0, requestId: id })
  })

  it('is a no-op when no reporter is installed', () => {
    expect(() =>
      reportApiError(new ApiError({ kind: 'http', status: 500, message: 'x' }), 'id'),
    ).not.toThrow()
  })
})

describe('installReporterWhileEnabled', () => {
  it('installs after an enabled sign-in and removes the reporter on sign-out', async () => {
    const api = mockApiFetch()
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    const settle = async () => {
      await vi.advanceTimersByTimeAsync(0)
    }
    const stop = installReporterWhileEnabled(app, send)
    await settle()
    expect(api.calls).toHaveLength(0)
    expect(app.config.errorHandler).toBeUndefined()

    api.reply(200, { enabled: true })
    useAuthStore().token = 'tok'
    await settle()
    expect(api.calls).toHaveLength(1)
    expect(app.config.errorHandler).toBeDefined()
    expect(add.mock.calls.map((c) => c[0])).toContain('pagehide')

    useAuthStore().token = null
    await settle()
    expect(app.config.errorHandler).toBeUndefined()
    expect(remove.mock.calls.map((c) => c[0])).toContain('pagehide')
    stop()
    api.restore()
  })
})
