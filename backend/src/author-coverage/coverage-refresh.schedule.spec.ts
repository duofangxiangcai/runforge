import { Logger } from '@nestjs/common'
import {
  COVERAGE_REFRESH_IDENTITY,
  CoverageRefreshSchedule,
  parseCoverageRefreshHours,
} from './coverage-refresh.schedule'

// The daily coverage refresh used to be a systemd timer on the batch host that called the backend
// with an Admin bearer kept in a file. Bearers are expiring login sessions now, and an SSO-only
// deployment has no account a script could log in with, so the backend refreshes on its own.
describe('parseCoverageRefreshHours', () => {
  it.each([
    [undefined, 0, 'unset'],
    ['', 0, 'unset'],
    ['0', 0, 'unset'],
    ['daily', 0, 'invalid'],
    ['-3', 0, 'out-of-range'],
    ['0.0001', 0, 'out-of-range'],
    ['1000', 0, 'out-of-range'],
    ['1', 1, undefined],
    ['24', 24, undefined],
    ['168', 168, undefined],
  ])('%p -> %p hours (%p)', (raw, hours, problem) => {
    const parsed = parseCoverageRefreshHours(raw)
    expect(parsed.hours).toBe(hours)
    expect(parsed.problem).toBe(problem)
  })
})

describe('CoverageRefreshSchedule', () => {
  const HOUR = 3_600_000
  const NOW = new Date('2026-10-02T09:00:00Z')
  let logs: string[]
  let warns: string[]

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW })
    logs = []
    warns = []
    jest.spyOn(Logger.prototype, 'log').mockImplementation((m) => void logs.push(String(m)))
    jest.spyOn(Logger.prototype, 'warn').mockImplementation((m) => void warns.push(String(m)))
    jest.spyOn(Logger.prototype, 'error').mockImplementation((m) => void warns.push(String(m)))
  })
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  function setup(lastAsOf: string | null = null) {
    const refresh = jest.fn(async () => ({}) as never)
    const calls: Array<{ identity: { username: string }; action: string; write?: boolean }> = []
    const gov = {
      govern: jest.fn(async (ctx: (typeof calls)[number], fn: () => Promise<unknown>) => {
        calls.push(ctx)
        return fn()
      }),
    }
    const store = {
      latest: jest.fn(async () => (lastAsOf === null ? null : { asOf: lastAsOf })),
    }
    const schedule = new CoverageRefreshSchedule({ refresh } as never, gov as never, store as never)
    return { refresh, calls, schedule, store }
  }

  // A backend restarted more often than the interval used to never refresh at all: the next run is
  // taken from the latest snapshot, and an overdue one runs at boot.
  it('runs at boot when the latest snapshot is older than the interval', async () => {
    const { refresh, schedule } = setup(new Date(NOW.getTime() - 30 * HOUR).toISOString())
    await schedule.start(parseCoverageRefreshHours('24'))
    await jest.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(logs.join(' ')).toMatch(/overdue/)
    schedule.stop()
  })

  it('runs at boot when there is no snapshot at all', async () => {
    const { refresh, schedule } = setup(null)
    await schedule.start(parseCoverageRefreshHours('24'))
    await jest.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    schedule.stop()
  })

  it('waits for the remainder of the interval after a recent snapshot, then keeps the cadence', async () => {
    const { refresh, schedule } = setup(new Date(NOW.getTime() - 20 * HOUR).toISOString())
    await schedule.start(parseCoverageRefreshHours('24'))
    await jest.advanceTimersByTimeAsync(4 * HOUR - 1)
    expect(refresh).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(refresh).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(24 * HOUR)
    expect(refresh).toHaveBeenCalledTimes(2)
    schedule.stop()
  })

  it('refreshes as a governed, audited write by the system identity', async () => {
    const { calls, schedule } = setup(null)
    await schedule.start(parseCoverageRefreshHours('24'))
    await jest.advanceTimersByTimeAsync(0)
    expect(calls[0]).toMatchObject({ action: 'ai_ops.coverage.refresh', write: true })
    expect(calls[0].identity).toBe(COVERAGE_REFRESH_IDENTITY)
    schedule.stop()
  })

  it.each([
    ['1000', /out of range/],
    ['0.0001', /out of range/],
    ['daily', /invalid/],
  ])('does nothing for %p and says why', async (raw, why) => {
    const { refresh, schedule, store } = setup(null)
    await schedule.start(parseCoverageRefreshHours(raw))
    await jest.advanceTimersByTimeAsync(1000 * HOUR)
    expect(refresh).not.toHaveBeenCalled()
    expect(store.latest).not.toHaveBeenCalled()
    expect(warns.join(' ')).toMatch(why)
  })

  it('says "unset" when it is simply not configured', async () => {
    const { refresh, schedule } = setup(null)
    await schedule.start(parseCoverageRefreshHours(undefined))
    expect(refresh).not.toHaveBeenCalled()
    expect(logs.join(' ')).toMatch(/unset/)
  })

  it('keeps running after a failed refresh (the batch host down for a day)', async () => {
    const { refresh, schedule } = setup(null)
    refresh.mockRejectedValueOnce(new Error('coverage trigger -> 502'))
    await schedule.start(parseCoverageRefreshHours('1'))
    await jest.advanceTimersByTimeAsync(0)
    await jest.advanceTimersByTimeAsync(HOUR)
    expect(refresh).toHaveBeenCalledTimes(2)
    schedule.stop()
  })

  // A refresh can take longer than a short interval (the batch clones every repository). A second
  // one must not start beside it.
  it('never starts a refresh while one is still running', async () => {
    const { refresh, schedule } = setup(null)
    let finish!: () => void
    refresh.mockImplementationOnce(
      () => new Promise<never>((resolve) => (finish = resolve as never)),
    )
    await schedule.start(parseCoverageRefreshHours('1'))
    await jest.advanceTimersByTimeAsync(0)
    await jest.advanceTimersByTimeAsync(3 * HOUR)
    expect(refresh).toHaveBeenCalledTimes(1)
    finish()
    await jest.advanceTimersByTimeAsync(HOUR)
    expect(refresh).toHaveBeenCalledTimes(2)
    schedule.stop()
  })

  it('treats an unreadable latest snapshot as overdue', async () => {
    const { refresh, schedule, store } = setup(null)
    store.latest.mockRejectedValueOnce(new Error('database down'))
    await schedule.start(parseCoverageRefreshHours('24'))
    await jest.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    schedule.stop()
  })

  it('stops when told to', async () => {
    const { refresh, schedule } = setup(new Date(NOW.getTime() - 1 * HOUR).toISOString())
    await schedule.start(parseCoverageRefreshHours('1'))
    schedule.stop()
    await jest.advanceTimersByTimeAsync(5 * HOUR)
    expect(refresh).not.toHaveBeenCalled()
  })
})
