import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createFetchNotificationProvider,
  STREAM_MAX_FAILURES,
  STREAM_RECONNECT_BASE_MS,
  STREAM_RECONNECT_MAX_MS,
} from './provider'

// A fake EventSource: records the URLs it was opened with and lets a test fire `open`, `changed` or
// an error the way a dropped (or refused) connection would.
class FakeEventSource {
  static instances: FakeEventSource[] = []
  readonly url: string
  closed = false
  onerror: ((ev: Event) => void) | null = null
  onopen: ((ev: Event) => void) | null = null
  private listeners = new Map<string, () => void>()
  constructor(url: string) {
    this.url = url
    FakeEventSource.instances.push(this)
  }
  addEventListener(type: string, cb: () => void) {
    this.listeners.set(type, cb)
  }
  close() {
    this.closed = true
  }
  emit(type: string) {
    this.listeners.get(type)?.()
  }
  open() {
    this.onopen?.(new Event('open'))
  }
  fail() {
    this.onerror?.(new Event('error'))
  }
}

const latest = () => FakeEventSource.instances[FakeEventSource.instances.length - 1]

// The stream URL is logged by proxies and kept in history, so it carries a one-time ticket fetched
// with the session bearer in a header. EventSource's own reconnect would replay the spent ticket, so
// the provider reconnects itself, with a fresh ticket each time, backing off, and giving up after a
// run of failures until the tab is looked at again.
describe('notification provider: the stream', () => {
  let tickets: number

  beforeEach(() => {
    vi.useFakeTimers()
    // The jitter at its top end, so the delays are exact.
    vi.spyOn(Math, 'random').mockReturnValue(1)
    FakeEventSource.instances = []
    tickets = 0
    vi.stubGlobal('EventSource', FakeEventSource)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ticket: `ticket-${++tickets}`, expiresInMs: 60_000 }),
      })),
    )
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('opens the stream with a notifications ticket, never the session token', async () => {
    const provider = createFetchNotificationProvider(() => 'session-wang')
    const stop = provider.subscribe(() => undefined)
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    expect(fetch).toHaveBeenCalledWith(
      '/api/auth/stream-ticket',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer session-wang' }),
        body: JSON.stringify({ kind: 'notifications' }),
      }),
    )
    const url = FakeEventSource.instances[0].url
    expect(url).toBe('/api/notifications/stream?ticket=ticket-1')
    expect(url).not.toContain('session-wang')
    stop()
  })

  it('passes `changed` events on', async () => {
    const onChange = vi.fn()
    const stop = createFetchNotificationProvider(() => 'session-wang').subscribe(onChange)
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    FakeEventSource.instances[0].emit('changed')
    expect(onChange).toHaveBeenCalledTimes(1)
    stop()
  })

  it('reconnects exactly once after the backoff delay, with a fresh ticket, then doubles it', async () => {
    const stop = createFetchNotificationProvider(() => 'session-wang').subscribe(() => undefined)
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))

    FakeEventSource.instances[0].fail()
    expect(FakeEventSource.instances[0].closed).toBe(true)
    await vi.advanceTimersByTimeAsync(STREAM_RECONNECT_BASE_MS - 1)
    expect(FakeEventSource.instances).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2))
    expect(FakeEventSource.instances[1].url).toBe('/api/notifications/stream?ticket=ticket-2')

    // A second failure in a row waits twice as long.
    FakeEventSource.instances[1].fail()
    await vi.advanceTimersByTimeAsync(2 * STREAM_RECONNECT_BASE_MS - 1)
    expect(FakeEventSource.instances).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(3))
    stop()
  })

  it('jitters the delay downwards, never beyond the backoff', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const stop = createFetchNotificationProvider(() => 'session-wang').subscribe(() => undefined)
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    FakeEventSource.instances[0].fail()
    await vi.advanceTimersByTimeAsync(STREAM_RECONNECT_BASE_MS / 2)
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2))
    stop()
  })

  it('a stream that opened resets the backoff', async () => {
    const stop = createFetchNotificationProvider(() => 'session-wang').subscribe(() => undefined)
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    latest().fail()
    await vi.advanceTimersByTimeAsync(STREAM_RECONNECT_BASE_MS)
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2))
    latest().open()
    latest().fail()
    await vi.advanceTimersByTimeAsync(STREAM_RECONNECT_BASE_MS)
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(3))
    stop()
  })

  // A route that keeps refusing (no workbench account, a 5xx) must not be hammered from every open
  // tab forever: after a run of failures the provider stops until the tab is looked at again.
  it('gives up after a run of failures and resumes when the tab becomes visible again', async () => {
    const stop = createFetchNotificationProvider(() => 'session-wang').subscribe(() => undefined)
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    for (let i = 0; i < STREAM_MAX_FAILURES; i++) {
      latest().fail()
      await vi.advanceTimersByTimeAsync(STREAM_RECONNECT_MAX_MS)
    }
    const opened = FakeEventSource.instances.length
    expect(opened).toBe(STREAM_MAX_FAILURES)
    await vi.advanceTimersByTimeAsync(10 * STREAM_RECONNECT_MAX_MS)
    expect(FakeEventSource.instances).toHaveLength(opened)

    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(opened + 1))
    stop()
  })

  it('backs off on a failing ticket fetch too, and gives up the same way', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })),
    )
    const stop = createFetchNotificationProvider(() => 'session-wang').subscribe(() => undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(STREAM_RECONNECT_BASE_MS - 1)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(100 * STREAM_RECONNECT_MAX_MS)
    expect(fetch).toHaveBeenCalledTimes(STREAM_MAX_FAILURES)
    expect(FakeEventSource.instances).toHaveLength(0)
    stop()
  })

  it('opens nothing when signed out', async () => {
    const stop = createFetchNotificationProvider(() => null).subscribe(() => undefined)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(FakeEventSource.instances).toHaveLength(0)
    expect(fetch).not.toHaveBeenCalled()
    stop()
  })

  it('stops reconnecting once unsubscribed, a focus event included', async () => {
    const stop = createFetchNotificationProvider(() => 'session-wang').subscribe(() => undefined)
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    stop()
    expect(FakeEventSource.instances[0].closed).toBe(true)
    FakeEventSource.instances[0].fail()
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeEventSource.instances).toHaveLength(1)
  })
})
