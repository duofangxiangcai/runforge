import { BadRequestException } from '@nestjs/common'
import {
  CircuitOpenError,
  isClientFault,
  ResilientRunner,
  TimeoutError,
  type ResilienceOptions,
} from './resilience'

const base = (over: Partial<ResilienceOptions> = {}): ResilienceOptions => ({
  timeoutMs: 1000,
  maxRetries: 0,
  baseDelayMs: 10,
  failureThreshold: 2,
  resetMs: 100,
  clock: () => 0,
  rng: () => 0.5,
  ...over,
})

const fail = () => Promise.reject(new Error('backend down'))
const ok = (v: unknown) => () => Promise.resolve(v)

describe('ResilientRunner', () => {
  it('returns the value and stays closed on success', async () => {
    const r = new ResilientRunner('c', base())
    await expect(r.run(ok(42))).resolves.toBe(42)
    expect(r.breakerState).toBe('closed')
  })

  it('retries a transient failure up to the budget, then succeeds', async () => {
    const r = new ResilientRunner('c', base({ maxRetries: 2 }))
    let calls = 0
    const flaky = () => {
      calls++
      return calls < 3 ? Promise.reject(new Error('blip')) : Promise.resolve('ok')
    }
    await expect(r.run(flaky)).resolves.toBe('ok')
    expect(calls).toBe(3)
    expect(r.breakerState).toBe('closed')
  })

  it('trips open after the failure threshold and then fails fast without calling the op', async () => {
    const r = new ResilientRunner('c', base({ failureThreshold: 2 }))
    await expect(r.run(fail)).rejects.toThrow('backend down')
    expect(r.breakerState).toBe('closed')
    await expect(r.run(fail)).rejects.toThrow('backend down')
    expect(r.breakerState).toBe('open')

    let called = false
    await expect(
      r.run(() => {
        called = true
        return Promise.resolve(1)
      }),
    ).rejects.toThrow(CircuitOpenError)
    expect(called).toBe(false) // short-circuited, the backend was not touched
  })

  it('half-opens after resetMs and closes on a successful trial', async () => {
    let now = 0
    const r = new ResilientRunner(
      'c',
      base({ failureThreshold: 1, resetMs: 100, clock: () => now }),
    )
    await expect(r.run(fail)).rejects.toThrow()
    expect(r.breakerState).toBe('open')
    now = 100 // reset window elapsed -> admit one trial
    await expect(r.run(ok('recovered'))).resolves.toBe('recovered')
    expect(r.breakerState).toBe('closed')
  })

  it('re-opens if the half-open trial fails', async () => {
    let now = 0
    const r = new ResilientRunner(
      'c',
      base({ failureThreshold: 1, resetMs: 100, clock: () => now }),
    )
    await expect(r.run(fail)).rejects.toThrow()
    now = 100
    await expect(r.run(fail)).rejects.toThrow() // trial fails
    expect(r.breakerState).toBe('open')
  })

  it('times out a hung op', async () => {
    const r = new ResilientRunner('c', base({ timeoutMs: 5 }))
    await expect(r.run(() => new Promise(() => {}))).rejects.toThrow(TimeoutError)
  })

  it('computes bounded jittered backoff', () => {
    const r = new ResilientRunner('c', base({ baseDelayMs: 10, rng: () => 0.5 }))
    expect(r.backoffMs(0)).toBe(5) // 0.5 * (10 * 2^0)
    expect(r.backoffMs(2)).toBe(20) // 0.5 * (10 * 2^2)
  })
})

// The options were taken on trust. Each of these turns the envelope into something that cannot do
// its job, and each fails far away from the mistake: `maxRetries: -1` skips the loop body entirely
// and `throw lastError` throws `undefined`, so the caller loses every trace of what went wrong;
// `failureThreshold: 0` trips the breaker on the first failure; `timeoutMs: 0` times out every call.
// A misconfigured runner is a deployment bug, and it should say so at construction.
describe('ResilientRunner refuses options it cannot honour', () => {
  const ok = { timeoutMs: 100, maxRetries: 1, baseDelayMs: 1, failureThreshold: 2, resetMs: 100 }

  it.each([
    ['maxRetries', { ...ok, maxRetries: -1 }],
    ['timeoutMs', { ...ok, timeoutMs: 0 }],
    ['timeoutMs', { ...ok, timeoutMs: -5 }],
    ['failureThreshold', { ...ok, failureThreshold: 0 }],
    ['failureThreshold', { ...ok, failureThreshold: -1 }],
    ['baseDelayMs', { ...ok, baseDelayMs: -1 }],
    ['resetMs', { ...ok, resetMs: -1 }],
    ['timeoutMs', { ...ok, timeoutMs: Number.NaN }],
  ])('throws naming %s', (field, opts) => {
    expect(() => new ResilientRunner('c', opts)).toThrow(new RegExp(field))
  })

  it('accepts the boundary values that ARE meaningful', () => {
    expect(() => new ResilientRunner('c', { ...ok, maxRetries: 0 })).not.toThrow()
    expect(() => new ResilientRunner('c', { ...ok, baseDelayMs: 0, resetMs: 0 })).not.toThrow()
  })
})

// `admit()` flipped open → half-open and then fell through, and every later call saw `half-open`,
// which matches neither branch: no reset check, no throw. So every concurrent caller was admitted
// and a recovering backend got hammered by all of them at once, which is the opposite of the
// documented "admits a single half-open trial".
describe('ResilientRunner admits exactly one half-open trial', () => {
  const opts = (clock: () => number) => ({
    timeoutMs: 1000,
    maxRetries: 0,
    baseDelayMs: 1,
    failureThreshold: 1,
    resetMs: 100,
    clock,
    rng: () => 0,
  })

  const trip = async (runner: ResilientRunner) => {
    await expect(runner.run(() => Promise.reject(new Error('down')))).rejects.toThrow('down')
    expect(runner.breakerState).toBe('open')
  }

  it('rejects a second call while the trial is still in flight', async () => {
    let now = 0
    const runner = new ResilientRunner(
      'c',
      opts(() => now),
    )
    await trip(runner)
    now = 1000

    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const trial = runner.run(async () => {
      await gate
      return 'trial'
    })
    await expect(runner.run(() => Promise.resolve('second'))).rejects.toThrow(CircuitOpenError)
    release()
    await expect(trial).resolves.toBe('trial')
    expect(runner.breakerState).toBe('closed')
  })

  it('does not let a closed-admitted call finishing mid-trial clear the trial flag', async () => {
    let now = 0
    const runner = new ResilientRunner('c', { ...opts(() => now), failureThreshold: 1 })
    // A is admitted while the breaker is closed and stays in flight.
    let failA: (e: Error) => void = () => undefined
    const a = runner.run(
      () =>
        new Promise((_, reject) => {
          failA = reject
        }),
    )
    const aSettled = a.catch(() => undefined)
    // B trips the breaker; once resetMs has passed C becomes the half-open trial and stays in flight.
    await expect(runner.run(() => Promise.reject(new Error('down')))).rejects.toThrow('down')
    now = 1000
    let releaseC: () => void = () => undefined
    const c = runner.run(
      () =>
        new Promise<string>((resolve) => {
          releaseC = () => resolve('trial')
        }),
    )
    // A fails now: it re-opens the breaker and, before the fix, also cleared the trial flag.
    failA(new Error('late failure'))
    await aSettled
    now = 2000
    await expect(runner.run(() => Promise.resolve('second'))).rejects.toThrow(CircuitOpenError)
    releaseC()
    await expect(c).resolves.toBe('trial')
  })

  it('admits the next call once the trial has finished and closed the breaker', async () => {
    let now = 0
    const runner = new ResilientRunner(
      'c',
      opts(() => now),
    )
    await trip(runner)
    now = 1000
    await expect(runner.run(() => Promise.resolve('trial'))).resolves.toBe('trial')
    await expect(runner.run(() => Promise.resolve('after'))).resolves.toBe('after')
  })

  it('re-opens on a failed trial and refuses the next call again', async () => {
    let now = 0
    const runner = new ResilientRunner(
      'c',
      opts(() => now),
    )
    await trip(runner)
    now = 1000
    await expect(runner.run(() => Promise.reject(new Error('still down')))).rejects.toThrow(
      'still down',
    )
    expect(runner.breakerState).toBe('open')
    await expect(runner.run(() => Promise.resolve('x'))).rejects.toThrow(CircuitOpenError)
  })
})

describe('isClientFault', () => {
  it('is true for a Nest 4xx and for an ERPNext 4xx message, false for 5xx and plain errors', () => {
    expect(isClientFault(new BadRequestException('x'))).toBe(true)
    expect(isClientFault(new Error('ERPNext 403: PermissionError'))).toBe(true)
    expect(isClientFault(new Error('ERPNext 502: bad gateway'))).toBe(false)
    expect(isClientFault(new Error('ERPNext unreachable: ECONNREFUSED'))).toBe(false)
    expect(isClientFault('boom')).toBe(false)
  })
})
