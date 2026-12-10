import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPoller } from './usePoller'

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('createPoller', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setHidden(false)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('does not start a tick while the previous call is in flight', async () => {
    let release!: () => void
    const call = vi.fn(() => new Promise<void>((r) => (release = r)))
    const p = createPoller(call, { intervalMs: 1000 })
    p.start()
    await vi.advanceTimersByTimeAsync(1000)
    await vi.advanceTimersByTimeAsync(5000)
    expect(call).toHaveBeenCalledTimes(1)
    release()
    await vi.advanceTimersByTimeAsync(0)
    p.stop()
  })

  it('pauses while hidden and polls once on becoming visible', async () => {
    const call = vi.fn(async () => undefined)
    const p = createPoller(call, { intervalMs: 1000 })
    p.start()
    setHidden(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(call).not.toHaveBeenCalled()
    setHidden(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(call).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(call).toHaveBeenCalledTimes(2)
    p.stop()
  })

  it('aborts the in-flight call on stop and schedules nothing more', async () => {
    let seen!: AbortSignal
    const call = vi.fn((signal: AbortSignal) => {
      seen = signal
      return new Promise<void>(() => undefined)
    })
    const p = createPoller(call, { intervalMs: 1000 })
    p.start()
    await vi.advanceTimersByTimeAsync(1000)
    p.stop()
    expect(seen.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(call).toHaveBeenCalledTimes(1)
    expect(p.running).toBe(false)
  })

  it('doubles the delay after a failure up to the cap and resets on success', async () => {
    let fail = true
    const call = vi.fn(async () => {
      if (fail) throw new Error('boom')
    })
    const p = createPoller(call, { intervalMs: 1000, maxMs: 3000 })
    p.start()
    await vi.advanceTimersByTimeAsync(1000) // 1st call fails, next delay 2000
    await vi.advanceTimersByTimeAsync(1999)
    expect(call).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1) // 2nd call fails, next delay capped at 3000
    expect(call).toHaveBeenCalledTimes(2)
    fail = false
    await vi.advanceTimersByTimeAsync(3000) // 3rd call succeeds, back to 1000
    expect(call).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1000)
    expect(call).toHaveBeenCalledTimes(4)
    p.stop()
  })

  it('abandons a call that never settles after the watchdog and runs the next tick', async () => {
    const signals: AbortSignal[] = []
    const call = vi.fn((signal: AbortSignal) => {
      signals.push(signal)
      return new Promise<void>(() => undefined)
    })
    const p = createPoller(call, { intervalMs: 1000, watchdogMs: 5000 })
    p.start()
    await vi.advanceTimersByTimeAsync(1000)
    expect(call).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(signals[0].aborted).toBe(true)
    // Failed call: backoff doubles the delay to 2 s.
    await vi.advanceTimersByTimeAsync(2000)
    expect(call).toHaveBeenCalledTimes(2)
    p.stop()
  })
})
