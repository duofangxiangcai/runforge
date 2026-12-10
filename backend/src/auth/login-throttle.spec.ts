import { LoginThrottle, positiveIntEnv } from './login-throttle'

function make(env: NodeJS.ProcessEnv = {}) {
  let t = 1_000_000
  const throttle = new LoginThrottle(env, () => t)
  return { throttle, advance: (ms: number) => (t += ms) }
}

describe('LoginThrottle', () => {
  it('locks a name after 5 failures for 15 minutes and lifts it afterwards', () => {
    const { throttle, advance } = make()
    for (let i = 0; i < 4; i++) throttle.recordFailure('wang')
    expect(throttle.retryAfterSeconds('wang')).toBe(0)
    throttle.recordFailure('wang')
    expect(throttle.retryAfterSeconds('wang')).toBe(900)
    advance(899_000)
    expect(throttle.retryAfterSeconds('wang')).toBe(1)
    advance(1_000)
    expect(throttle.retryAfterSeconds('wang')).toBe(0)
  })

  it('treats unknown names like any other and is case/space insensitive', () => {
    const { throttle } = make()
    for (let i = 0; i < 5; i++) throttle.recordFailure(i % 2 ? ' Ghost ' : 'ghost')
    expect(throttle.retryAfterSeconds('GHOST')).toBeGreaterThan(0)
    expect(throttle.retryAfterSeconds('other')).toBe(0)
  })

  it('a success clears the count', () => {
    const { throttle } = make()
    for (let i = 0; i < 4; i++) throttle.recordFailure('wang')
    throttle.recordSuccess('wang')
    throttle.recordFailure('wang')
    expect(throttle.retryAfterSeconds('wang')).toBe(0)
  })

  it('forgets failures older than a lockout window', () => {
    const { throttle, advance } = make()
    for (let i = 0; i < 4; i++) throttle.recordFailure('wang')
    advance(16 * 60_000)
    throttle.recordFailure('wang')
    expect(throttle.retryAfterSeconds('wang')).toBe(0)
  })

  it('reads limits from the environment and ignores unusable values', () => {
    const { throttle } = make({ LOGIN_MAX_FAILURES: '2', LOGIN_LOCKOUT_MINUTES: '1' })
    throttle.recordFailure('a')
    throttle.recordFailure('a')
    expect(throttle.retryAfterSeconds('a')).toBe(60)
    for (const bad of [undefined, '', ' ', '0', '-3', '1.5', 'abc', 'NaN']) {
      expect(positiveIntEnv(bad, 7)).toBe(7)
    }
  })
})
