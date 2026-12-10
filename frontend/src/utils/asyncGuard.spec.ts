import { describe, expect, it, vi } from 'vitest'
import {
  createRequestSequence,
  settle,
  settleLatest,
  settleToken,
  setSupersededFailureReporter,
  surfaced,
  detach,
  type Settled,
} from '@/utils/asyncGuard'

// A deferred promise, so a test decides the resolution ORDER rather than hoping for it.
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('asyncGuard — the stale-result guard', () => {
  // The property every converted call site inherits: two requests overlap, they resolve out of
  // order, and the first one's result never lands.
  it('reports the superseded request as superseded when the older one resolves last', async () => {
    const sequence = createRequestSequence()
    const first = deferred<string>()
    const second = deferred<string>()

    const a = settleLatest(sequence, () => first.promise, 'first failed')
    const b = settleLatest(sequence, () => second.promise, 'second failed')

    second.resolve('newer')
    first.resolve('older')

    expect(await b).toEqual({ status: 'ok', value: 'newer' })
    expect(await a).toEqual({ status: 'superseded' })
  })

  it('keeps the newest result when the responses arrive in request order too', async () => {
    const sequence = createRequestSequence()
    const a = settleLatest(sequence, async () => 'older', 'first failed')
    const b = settleLatest(sequence, async () => 'newer', 'second failed')
    expect(await a).toEqual({ status: 'superseded' })
    expect(await b).toEqual({ status: 'ok', value: 'newer' })
  })

  // What a dialog close needs: nothing newer was requested, but the answer is no longer about
  // anything on screen.
  it('supersedes an in-flight request when the sequence is cancelled', async () => {
    const sequence = createRequestSequence()
    const pending = deferred<string>()
    const outcome = settleLatest(sequence, () => pending.promise, 'load failed')
    sequence.cancel()
    pending.resolve('too late')
    expect(await outcome).toEqual({ status: 'superseded' })
  })

  it('leaves a lone request current', async () => {
    const sequence = createRequestSequence()
    expect(await settleLatest(sequence, async () => 7, 'failed')).toEqual({
      status: 'ok',
      value: 7,
    })
  })
})

describe('asyncGuard — the failure surface', () => {
  it('returns a rejection as a value rather than throwing', async () => {
    const outcome = await settle(async () => {
      throw new Error('boom')
    }, 'fallback')
    expect(outcome.status).toBe('failed')
    expect(outcome).toMatchObject({ message: 'boom' })
  })

  it('uses the fallback message when the rejection is not an Error', async () => {
    const outcome = await settle(async () => {
      throw 'a string'
    }, 'Failed to load the thing')
    expect(outcome).toMatchObject({ status: 'failed', message: 'Failed to load the thing' })
  })

  it('surfaces a rejection that is still the current request', async () => {
    const sequence = createRequestSequence()
    const outcome = await settleLatest(
      sequence,
      async () => {
        throw new Error('still current')
      },
      'fallback',
    )
    expect(outcome).toMatchObject({ status: 'failed', message: 'still current' })
  })
})

// The interaction between the two families, which is the reason they share a module: discarding a
// superseded RESULT must not also discard a superseded FAILURE, and surfacing a failure must not
// paint a live view with a dead request's error.
describe('asyncGuard — a superseded request that rejects', () => {
  it('is reported, not surfaced', async () => {
    const reported = vi.fn()
    const previous = setSupersededFailureReporter(reported)
    try {
      const sequence = createRequestSequence()
      const first = deferred<string>()
      const second = deferred<string>()

      const a = settleLatest(sequence, () => first.promise, 'first read failed')
      const b = settleLatest(sequence, () => second.promise, 'second read failed')

      second.resolve('newer')
      first.reject(new Error('the old request blew up'))

      expect(await b).toEqual({ status: 'ok', value: 'newer' })
      // Not `failed`: the view this failure belonged to is gone.
      expect(await a).toEqual({ status: 'superseded' })
      // But not silent either.
      expect(reported).toHaveBeenCalledTimes(1)
      expect(reported.mock.calls[0][0]).toBe('first read failed')
      expect((reported.mock.calls[0][1] as Error).message).toBe('the old request blew up')
    } finally {
      setSupersededFailureReporter(previous)
    }
  })

  it('does not report a rejection that is still current', async () => {
    const reported = vi.fn()
    const previous = setSupersededFailureReporter(reported)
    try {
      const sequence = createRequestSequence()
      await settleLatest(
        sequence,
        async () => {
          throw new Error('current')
        },
        'read failed',
      )
      expect(reported).not.toHaveBeenCalled()
    } finally {
      setSupersededFailureReporter(previous)
    }
  })
})

describe('asyncGuard — settleToken', () => {
  // The variant for a caller that needs the token before the call is built (a watcher that clears
  // state on entry, an action whose `finally` must check the token too).
  it('honours a token taken before the operation was built', async () => {
    const sequence = createRequestSequence()
    const token = sequence.begin()
    const pending = deferred<number>()
    const outcome: Promise<Settled<number>> = settleToken(
      sequence,
      token,
      () => pending.promise,
      'failed',
    )
    sequence.begin()
    pending.resolve(1)
    expect(await outcome).toEqual({ status: 'superseded' })
  })

  it('reports a superseded rejection the same way settleLatest does', async () => {
    const reported = vi.fn()
    const previous = setSupersededFailureReporter(reported)
    try {
      const sequence = createRequestSequence()
      const token = sequence.begin()
      const pending = deferred<number>()
      const outcome = settleToken(sequence, token, () => pending.promise, 'token read failed')
      sequence.begin()
      pending.reject(new Error('late failure'))
      expect(await outcome).toEqual({ status: 'superseded' })
      expect(reported).toHaveBeenCalledTimes(1)
    } finally {
      setSupersededFailureReporter(previous)
    }
  })
})

// The second family's half of the module. `surfaced` is for a store action whose caller is already a
// surface (a dialog that stays open, a view that toasts): the rejection must keep propagating, and
// the store's own error slot must stop being the one thing that never hears about it.
describe('asyncGuard — surfaced', () => {
  it('records the message and rethrows the original error', async () => {
    const recorded: string[] = []
    const boom = new Error('the write was refused')
    await expect(
      surfaced(
        async () => {
          throw boom
        },
        'Failed to write',
        (message) => recorded.push(message),
      ),
    ).rejects.toBe(boom)
    expect(recorded).toEqual(['the write was refused'])
  })

  it('falls back to the given message when the rejection is not an Error', async () => {
    const recorded: string[] = []
    await expect(
      surfaced(
        async () => {
          throw 'nope'
        },
        'Failed to write',
        (message) => recorded.push(message),
      ),
    ).rejects.toBe('nope')
    expect(recorded).toEqual(['Failed to write'])
  })

  it('records nothing on success and returns the value', async () => {
    const recorded: string[] = []
    const value = await surfaced(
      async () => 'ok',
      'Failed',
      (m) => recorded.push(m),
    )
    expect(value).toBe('ok')
    expect(recorded).toEqual([])
  })

  // The interaction the two families share, from the other side: an error slot is for a request that
  // is still the one on screen. A superseded one never reaches `surfaced` at all -- `settleLatest`
  // returns `superseded`, not `failed` -- so a legitimately superseded request cannot raise an error.
  it('is never reached for a request that was superseded', async () => {
    const recorded: string[] = []
    const reported = vi.fn()
    const previous = setSupersededFailureReporter(reported)
    try {
      const sequence = createRequestSequence()
      const first = deferred<string>()
      const older = settleLatest(sequence, () => first.promise, 'older read failed')
      const newer = settleLatest(sequence, async () => 'newer', 'newer read failed')
      await newer
      first.reject(new Error('the superseded read blew up'))
      const outcome = await older
      if (outcome.status === 'failed') recorded.push(outcome.message)
      expect(outcome.status).toBe('superseded')
      expect(recorded).toEqual([])
      expect(reported).toHaveBeenCalledTimes(1)
    } finally {
      setSupersededFailureReporter(previous)
    }
  })
})

// The other side of `surfaced`: the call sites with no caller to reject into.
describe('asyncGuard — detach', () => {
  it('swallows a rejection instead of leaving it unhandled', async () => {
    const rejected = Promise.reject(new Error('nobody is awaiting this'))
    expect(() => detach(rejected)).not.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  it('accepts a value that is not a promise at all', () => {
    // A store action stubbed in a component test returns `undefined`; the line whose job is to
    // swallow a rejection must not be the line that throws.
    expect(() => detach(undefined)).not.toThrow()
    expect(() => detach(42)).not.toThrow()
  })

  it('leaves a resolving promise alone', async () => {
    let settled = false
    detach(Promise.resolve('fine').then(() => (settled = true)))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(true)
  })
})
