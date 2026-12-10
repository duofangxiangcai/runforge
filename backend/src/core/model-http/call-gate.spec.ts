import {
  CallGate,
  closeAllGates,
  CLI_GATE,
  DEFAULT_HTTP_MAX_IN_FLIGHT,
  GateClosedError,
  gateConfigFor,
  gateFor,
  type GateConfig,
  type Slot,
} from './call-gate'

const quiet = () => ({ log: jest.fn(), warn: jest.fn(), debug: jest.fn() })

function gate(config: Partial<GateConfig> = {}, logger = quiet()): CallGate {
  return new CallGate(
    't',
    { max: 2, reserve: 0, adaptive: true, ...config },
    { random: () => 1, logger },
  )
}

/** Lets every settled promise run its callbacks. */
const flush = () => new Promise((resolve) => setImmediate(resolve))

/** Starts an acquire and records when it resolves. */
function track(
  g: CallGate,
  name: string,
  order: string[],
  callClass: 'interactive' | 'batch' = 'batch',
  front = false,
) {
  return g.acquire(callClass, { front }).then((slot) => {
    order.push(name)
    return slot
  })
}

const env =
  (values: Record<string, string>) =>
  (k: string): string | undefined =>
    values[k]

describe('CallGate: dispatch order', () => {
  it('hands out slots up to its limit and queues the rest in arrival order', async () => {
    const g = gate()
    const order: string[] = []
    const a = await track(g, 'a', order)
    const b = await track(g, 'b', order)
    const c = track(g, 'c', order)
    const d = track(g, 'd', order)
    await flush()
    expect(order).toEqual(['a', 'b'])
    a.release({ ok: true })
    ;(await c).release({ ok: true })
    b.release({ ok: true })
    await d
    expect(order).toEqual(['a', 'b', 'c', 'd'])
  })

  it('serves a queued interactive call before queued batch calls', async () => {
    const g = gate({ max: 1 })
    const order: string[] = []
    const first = await g.acquire('batch')
    const batch = track(g, 'batch', order)
    const person = track(g, 'interactive', order, 'interactive')
    first.release({ ok: true })
    ;(await person).release({ ok: true })
    await batch
    expect(order).toEqual(['interactive', 'batch'])
  })

  it('keeps the reserve for interactive calls, a quarter of the limit at most', async () => {
    const g = gate({ max: 16, reserve: 8 })
    const order: string[] = []
    const held: Slot[] = []
    for (let i = 0; i < 12; i++) held.push(await g.acquire('batch'))
    void track(g, 'thirteenth batch', order)
    await flush()
    expect(order).toEqual([])
    for (let i = 0; i < 4; i++) held.push(await g.acquire('interactive'))
    expect(g.inFlightCount).toBe(16)
    held.forEach((slot) => slot.release({ ok: true }))
    await flush()
    expect(order).toEqual(['thirteenth batch'])
  })

  it('shrinks the reserve with the limit, so batch keeps most of a small gate', async () => {
    const g = gate({ max: 8, reserve: 8 })
    const held: Slot[] = []
    for (let i = 0; i < 6; i++) held.push(await g.acquire('batch'))
    expect(g.inFlightCount).toBe(6)
    held.forEach((slot) => slot.release({ ok: true }))
  })

  it('lets batch use one slot even when the reserve exceeds the limit', async () => {
    const g = gate({ max: 4, reserve: 0 })
    const slot = await g.acquire('batch')
    expect(g.inFlightCount).toBe(1)
    slot.release({ ok: true })
  })

  it('puts a retried call at the head of its class', async () => {
    const g = gate({ max: 1 })
    const order: string[] = []
    const first = await g.acquire('batch')
    const queued = track(g, 'queued', order)
    const retry = track(g, 'retry', order, 'batch', true)
    first.release({ ok: false })
    ;(await retry).release({ ok: true })
    await queued
    expect(order).toEqual(['retry', 'queued'])
  })

  it('takes an aborted call out of the queue and rejects it with the reason', async () => {
    const g = gate({ max: 1 })
    const first = await g.acquire('batch')
    const controller = new AbortController()
    const waiting = g.acquire('batch', { signal: controller.signal })
    controller.abort(new Error('person left'))
    await expect(waiting).rejects.toThrow('person left')
    first.release({ ok: true })
    expect(g.inFlightCount).toBe(0)
  })

  it('counts a slot released twice only once', async () => {
    const g = gate()
    const slot = await g.acquire('batch')
    slot.release({ ok: true })
    slot.release({ ok: true })
    expect(g.inFlightCount).toBe(0)
  })
})

describe('CallGate: rate limits', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it('halves its limit once for a wave of rate limits and pauses for Retry-After', async () => {
    const logger = quiet()
    const g = gate({ max: 8 }, logger)
    const wave = await Promise.all(Array.from({ length: 8 }, () => g.acquire('batch')))
    wave.forEach((slot) => slot.release({ ok: false, rateLimited: true, retryAfterMs: 2_000 }))
    expect(g.currentLimit).toBe(4)
    expect(logger.warn).toHaveBeenCalledTimes(1)

    let dispatched = false
    void g.acquire('batch').then(() => {
      dispatched = true
    })
    await jest.advanceTimersByTimeAsync(1_999)
    expect(dispatched).toBe(false)
    await jest.advanceTimersByTimeAsync(1)
    expect(dispatched).toBe(true)
  })

  it('halves the calls in flight when they are fewer than the limit', async () => {
    const g = gate({ max: 200 })
    const lanes = await Promise.all(Array.from({ length: 19 }, () => g.acquire('batch')))
    lanes[0].release({ ok: false, rateLimited: true, retryAfterMs: 0 })
    expect(g.currentLimit).toBe(9)
    lanes.slice(1).forEach((slot) => slot.release({ ok: true }))
  })

  it('halves only for a slot dispatched after the last decrease', async () => {
    const g = gate({ max: 8 })
    const [a, b, c, d] = await Promise.all(Array.from({ length: 4 }, () => g.acquire('batch')))
    a.release({ ok: false, rateLimited: true, retryAfterMs: 0 })
    expect(g.currentLimit).toBe(2) // four in flight, halved
    b.release({ ok: false, rateLimited: true, retryAfterMs: 0 })
    expect(g.currentLimit).toBe(2) // dispatched before the decrease: same wave
    c.release({ ok: true })
    d.release({ ok: true })
    ;(await g.acquire('batch')).release({ ok: false, rateLimited: true, retryAfterMs: 0 })
    expect(g.currentLimit).toBe(1) // a new wave, one call in flight
  })

  it('caps a long Retry-After at 60 s', async () => {
    const g = gate({ max: 2 })
    ;(await g.acquire('batch')).release({ ok: false, rateLimited: true, retryAfterMs: 3_600_000 })
    let dispatched = false
    void g.acquire('batch').then(() => {
      dispatched = true
    })
    await jest.advanceTimersByTimeAsync(60_000)
    expect(dispatched).toBe(true)
  })

  it('grows back by about one per window of calls, up to max, and says when it is back', async () => {
    const logger = quiet()
    const g = gate({ max: 4 }, logger)
    const four = await Promise.all(Array.from({ length: 4 }, () => g.acquire('batch')))
    four[0].release({ ok: false, rateLimited: true, retryAfterMs: 0 })
    expect(g.currentLimit).toBe(2)
    four[1].release({ ok: true })
    expect(g.currentLimit).toBe(2) // +1/2: a window of two calls adds one
    four.slice(2).forEach((slot) => slot.release({ ok: true }))
    for (let i = 0; i < 10; i++) (await g.acquire('batch')).release({ ok: true })
    expect(g.currentLimit).toBe(4)
    expect(logger.log).toHaveBeenCalledTimes(1)
    expect(logger.log).toHaveBeenCalledWith('call gate t: back at its limit of 4')
  })

  it('neither halves nor grows when it is not adaptive', async () => {
    const g = gate({ max: 4, adaptive: false })
    ;(await g.acquire('batch')).release({ ok: false, rateLimited: true, retryAfterMs: 0 })
    expect(g.currentLimit).toBe(4)
  })
})

describe('CallGate: interactive admission after a rate limit', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  /** A gate cut to a limit of 2 by a 429, with two batch calls still in flight. */
  async function throttled(config: Partial<GateConfig> = {}) {
    const g = gate({ max: 4, reserve: 0, ...config })
    const batch = await Promise.all(Array.from({ length: 4 }, () => g.acquire('batch')))
    batch[0].release({ ok: false, rateLimited: true, retryAfterMs: 0 })
    batch[1].release({ ok: true })
    expect(g.currentLimit).toBe(2)
    expect(g.inFlightCount).toBe(2)
    return g
  }

  it('admits an interactive call at once when batch calls fill the cut limit', async () => {
    const g = await throttled()
    let admitted = false
    void g.acquire('interactive').then(() => {
      admitted = true
    })
    await jest.advanceTimersByTimeAsync(0)
    expect(admitted).toBe(true)
  })

  it('holds the interactive reserve at max(1, min(reserve, limit / 4)) on an HTTP gate', async () => {
    const g = await throttled()
    const second: string[] = []
    await g.acquire('interactive')
    void g.acquire('interactive').then(() => second.push('x'))
    await jest.advanceTimersByTimeAsync(0)
    expect(second).toEqual([])
  })

  it('dispatches nothing during the pause, then the interactive call first', async () => {
    const g = gate({ max: 4, reserve: 0 })
    const wave = await Promise.all(Array.from({ length: 4 }, () => g.acquire('batch')))
    wave.forEach((slot) => slot.release({ ok: false, rateLimited: true, retryAfterMs: 2_000 }))
    const order: string[] = []
    void g.acquire('batch').then(() => order.push('batch'))
    void g.acquire('interactive').then(() => order.push('interactive'))
    await jest.advanceTimersByTimeAsync(1_999)
    expect(order).toEqual([])
    await jest.advanceTimersByTimeAsync(1)
    expect(order[0]).toBe('interactive')
  })

  it('leaves the CLI gate rule alone: an interactive call waits at the process cap', async () => {
    const g = gate({ max: 2, reserve: 1, adaptive: false })
    await Promise.all([g.acquire('batch'), g.acquire('interactive')])
    let admitted = false
    void g.acquire('interactive').then(() => {
      admitted = true
    })
    await jest.advanceTimersByTimeAsync(0)
    expect(admitted).toBe(false)
  })
})

describe('CallGate: close', () => {
  it('rejects queued calls, aborts held slots and waits until they are released', async () => {
    const g = gate({ max: 1 })
    const held = await g.acquire('batch')
    const queued = g.acquire('batch').catch((err: unknown) => err)
    let released = false
    held.signal.addEventListener('abort', () => {
      setTimeout(() => {
        released = true
        held.release({ ok: false })
      }, 10)
    })
    await g.close()
    expect(await queued).toBeInstanceOf(GateClosedError)
    expect(released).toBe(true)
    await expect(g.acquire('batch')).rejects.toBeInstanceOf(GateClosedError)
  })

  it('gives up waiting after its bound and says how many calls are still held', async () => {
    const logger = quiet()
    const g = gate({ max: 1 }, logger)
    await g.acquire('batch')
    await g.close(20)
    expect(logger.warn).toHaveBeenCalledWith('call gate t: 1 call(s) still held after 20 ms')
  })
})

describe('gateConfigFor', () => {
  it('gives HTTP gates the default ceiling, a reserve of 8 and AIMD', () => {
    expect(gateConfigFor('openrouter', env({}))).toEqual({
      max: DEFAULT_HTTP_MAX_IN_FLIGHT,
      reserve: 8,
      adaptive: true,
    })
    expect(gateConfigFor('openrouter', env({ MODEL_HTTP_MAX_IN_FLIGHT: '64' })).max).toBe(64)
  })

  it('gives the CLI gate half the cores, at least one, a reserve of 1 and no AIMD', () => {
    const config = gateConfigFor(CLI_GATE, env({}))
    expect(config.max).toBeGreaterThanOrEqual(1)
    expect(config).toMatchObject({ reserve: 1, adaptive: false })
    expect(gateConfigFor(CLI_GATE, env({ MODEL_CLI_MAX_PROCESSES: '3' })).max).toBe(3)
  })

  it.each(['0', '-1', '1.5', 'abc'])('falls back to the default for %j and says so', (value) => {
    const logger = { warn: jest.fn() }
    expect(gateConfigFor('x', env({ MODEL_HTTP_MAX_IN_FLIGHT: value }), logger).max).toBe(
      DEFAULT_HTTP_MAX_IN_FLIGHT,
    )
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('MODEL_HTTP_MAX_IN_FLIGHT'))
  })
})

describe('gateFor', () => {
  afterEach(() => closeAllGates())

  it('hands out one gate per key', () => {
    expect(gateFor('a')).toBe(gateFor('a'))
    expect(gateFor('a')).not.toBe(gateFor('b'))
  })
})
