import { RateLimitWaitError, SlidingWindowRateLimiter } from './rate-limiter'

// A clock that only moves when the limiter sleeps, so every wait is exact and instant.
function fakeTime() {
  let t = 0
  const sleeps: number[] = []
  return {
    now: () => t,
    sleep: (ms: number) => {
      sleeps.push(ms)
      t += ms
      return Promise.resolve()
    },
    advance: (ms: number) => {
      t += ms
    },
    sleeps,
  }
}

const MINUTE = 60_000

describe('SlidingWindowRateLimiter', () => {
  it('grants the first `limit` calls at once', async () => {
    const time = fakeTime()
    const limiter = new SlidingWindowRateLimiter(3, MINUTE, time.now, time.sleep)
    for (let i = 0; i < 3; i++) await limiter.acquire()
    expect(time.sleeps).toEqual([])
  })

  it('holds the next call until the oldest grant has left the window', async () => {
    const time = fakeTime()
    const limiter = new SlidingWindowRateLimiter(3, MINUTE, time.now, time.sleep)
    for (let i = 0; i < 3; i++) await limiter.acquire()
    time.advance(10_000)
    await limiter.acquire()
    expect(time.sleeps).toEqual([50_000])
    expect(time.now()).toBe(MINUTE)
  })

  // A rolling window, not a calendar minute: a fixed bucket would let 60 calls go at 0:59 and 60
  // more at 1:00, which is 120 within two seconds.
  it('never grants more than `limit` within any window, under concurrent callers', async () => {
    const time = fakeTime()
    const limiter = new SlidingWindowRateLimiter(60, MINUTE, time.now, time.sleep)
    const granted: number[] = []
    await Promise.all(
      Array.from({ length: 200 }, () => limiter.acquire().then(() => granted.push(time.now()))),
    )
    expect(granted).toHaveLength(200)
    for (let i = 0; i + 60 < granted.length; i++) {
      expect(granted[i + 60] - granted[i]).toBeGreaterThanOrEqual(MINUTE)
    }
  })

  it('serves waiting callers in arrival order', async () => {
    const time = fakeTime()
    const limiter = new SlidingWindowRateLimiter(2, MINUTE, time.now, time.sleep)
    const order: number[] = []
    await Promise.all([0, 1, 2, 3, 4].map((i) => limiter.acquire().then(() => order.push(i))))
    expect(order).toEqual([0, 1, 2, 3, 4])
  })

  it('refuses an unusable limit or window at construction', () => {
    for (const [limit, windowMs] of [
      [0, MINUTE],
      [1.5, MINUTE],
      [Number.NaN, MINUTE],
      [60, 0],
      [60, Number.POSITIVE_INFINITY],
    ]) {
      expect(() => new SlidingWindowRateLimiter(limit, windowMs)).toThrow(/rate limiter/i)
    }
    expect(
      () => new SlidingWindowRateLimiter(60, MINUTE, Date.now, async () => undefined, 0),
    ).toThrow(/maxWaitMs/)
  })

  // A caller that would wait past its limit gives up before it is sent, rather than going out long
  // after whoever asked has stopped listening (a write retried by then would land twice).
  it('refuses a caller that would wait longer than maxWaitMs, and takes no slot for it', async () => {
    const time = fakeTime()
    const limiter = new SlidingWindowRateLimiter(1, MINUTE, time.now, time.sleep, 30_000)
    await limiter.acquire()
    await expect(limiter.acquire()).rejects.toBeInstanceOf(RateLimitWaitError)
    expect(time.sleeps).toEqual([])
    time.advance(MINUTE)
    await expect(limiter.acquire()).resolves.toBeUndefined()
  })

  it('counts the time spent queued behind others against maxWaitMs', async () => {
    const time = fakeTime()
    const limiter = new SlidingWindowRateLimiter(1, 20_000, time.now, time.sleep, 30_000)
    const outcomes = await Promise.allSettled([0, 1, 2, 3].map(() => limiter.acquire()))
    expect(outcomes.map((o) => o.status)).toEqual([
      'fulfilled',
      'fulfilled',
      'rejected',
      'rejected',
    ])
  })

  // What a 429 from the site asks for: nobody, from any caller, until its Retry-After has passed.
  it('holds every caller while paused', async () => {
    const time = fakeTime()
    const limiter = new SlidingWindowRateLimiter(60, MINUTE, time.now, time.sleep)
    limiter.pause(5_000)
    await limiter.acquire()
    expect(time.now()).toBe(5_000)
  })

  it('refuses a pause that outlasts maxWaitMs at once', async () => {
    const time = fakeTime()
    const limiter = new SlidingWindowRateLimiter(60, MINUTE, time.now, time.sleep, 30_000)
    limiter.pause(45_000)
    await expect(limiter.acquire()).rejects.toBeInstanceOf(RateLimitWaitError)
  })

  // One broken wait must not leave every later caller rejected until the process restarts.
  it('keeps serving after a wait that threw', async () => {
    const time = fakeTime()
    let broken = true
    const sleep = (ms: number) => {
      if (broken) {
        broken = false
        return Promise.reject(new Error('timer gone'))
      }
      return time.sleep(ms)
    }
    const limiter = new SlidingWindowRateLimiter(1, MINUTE, time.now, sleep)
    await limiter.acquire()
    await expect(limiter.acquire()).rejects.toThrow('timer gone')
    await expect(limiter.acquire()).resolves.toBeUndefined()
  })
})
