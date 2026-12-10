import { getCurrentScope, onScopeDispose } from 'vue'

// One poll loop for the whole app. A bare `setInterval` fires whether or not the last answer came
// back, keeps firing in a hidden tab, and never lets go of a request that nobody waits for. This
// loop is a `setTimeout` chain, so a tick can never start while the previous call is in flight; it
// goes quiet while the tab is hidden and polls once the moment it is visible again; it doubles its
// delay (up to `maxMs`) after a failed or slower-than-the-interval call and resets on a fast
// success; and every call gets an `AbortController` that `stop()` aborts.
//
// The loop only decides WHEN to call. Whether an answer is still wanted when it lands stays with
// the caller's own `createRequestSequence` guard from `utils/asyncGuard`.

export interface PollerOptions {
  intervalMs: number
  /** Ceiling of the backed-off delay. Default 60 s (never below `intervalMs`). */
  maxMs?: number
  /**
   * A call that has not settled after this long is abandoned: its signal is aborted, it counts as
   * failed (backoff applies) and the chain continues. Default 60 s.
   */
  watchdogMs?: number
}

export interface Poller {
  /** Starts (or restarts, with a new `intervalMs`) the loop; the first call runs after one interval. */
  start(intervalMs?: number): void
  stop(): void
  readonly running: boolean
}

export function createPoller(
  call: (signal: AbortSignal) => Promise<unknown>,
  options: PollerOptions,
): Poller {
  let base = options.intervalMs
  let delay = base
  let timer: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined
  let active = false
  let inFlight = false

  const maxMs = () => Math.max(options.maxMs ?? 60_000, base)

  function schedule() {
    clearTimeout(timer)
    timer = undefined
    // Hidden: stay armed but idle; `onVisible` resumes.
    if (active && !document.hidden) timer = setTimeout(tick, delay)
  }

  async function tick() {
    timer = undefined
    if (!active || inFlight) return
    if (document.hidden) return
    inFlight = true
    const mine = new AbortController()
    controller = mine
    const began = Date.now()
    let ok = true
    let timedOut = false
    let watchdog: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        call(mine.signal),
        new Promise<never>((_, reject) => {
          watchdog = setTimeout(() => {
            timedOut = true
            mine.abort()
            reject(new Error('poll call timed out'))
          }, options.watchdogMs ?? 60_000)
        }),
      ])
    } catch {
      // The caller records its own failure; the loop only needs to know to slow down.
      ok = false
    } finally {
      clearTimeout(watchdog)
      // A stopped or restarted loop already reset these; only the current call may clear them.
      if (controller === mine) {
        controller = undefined
        inFlight = false
      }
    }
    if (mine.signal.aborted && !timedOut) return
    const slow = Date.now() - began > base
    delay = ok && !slow ? base : Math.min(delay * 2, maxMs())
    schedule()
  }

  function onVisible() {
    if (!document.hidden && active && !inFlight && timer === undefined) void tick()
  }

  return {
    start(intervalMs) {
      stopTimer()
      if (intervalMs !== undefined) base = intervalMs
      delay = base
      active = true
      document.addEventListener('visibilitychange', onVisible)
      schedule()
    },
    stop() {
      stopTimer()
      active = false
      document.removeEventListener('visibilitychange', onVisible)
    },
    get running() {
      return active
    },
  }

  function stopTimer() {
    clearTimeout(timer)
    timer = undefined
    controller?.abort()
    controller = undefined
    inFlight = false
  }
}

/** `createPoller` that stops with the surrounding component or effect scope. */
export function usePoller(
  call: (signal: AbortSignal) => Promise<unknown>,
  options: PollerOptions,
): Poller {
  const poller = createPoller(call, options)
  if (getCurrentScope()) onScopeDispose(() => poller.stop())
  return poller
}
