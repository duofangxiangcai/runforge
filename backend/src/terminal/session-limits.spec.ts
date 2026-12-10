import { canOpenSession, isIdleExpired } from './session-limits'

const limits = { perUserLimit: 2, globalCap: 3 }

describe('canOpenSession', () => {
  it('allows when under both caps', () => {
    expect(canOpenSession(1, 1, limits)).toEqual({ allowed: true })
  })

  it('refuses at the per-user limit', () => {
    expect(canOpenSession(2, 2, limits)).toEqual({ allowed: false, reason: 'per-user-limit' })
  })

  it('refuses at the global cap before the per-user check', () => {
    expect(canOpenSession(3, 0, limits)).toEqual({ allowed: false, reason: 'global-cap' })
  })
})

describe('isIdleExpired', () => {
  it('expires once idle past the timeout', () => {
    expect(isIdleExpired(1000, 1000 + 60_000, 60_000)).toBe(true)
    expect(isIdleExpired(1000, 1000 + 59_999, 60_000)).toBe(false)
  })
})
