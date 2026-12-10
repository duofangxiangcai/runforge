import { RefreshQueue } from './refresh-queue'
import type { IngestionReport } from './kb-ingestor'

const report = (over: Partial<IngestionReport> = {}): IngestionReport => ({
  created: 0,
  updated: 0,
  skipped: 0,
  tombstoned: 0,
  indexVersion: 1,
  refusals: [],
  embedDeferred: 0,
  ...over,
})

// Deferred job so tests control exactly when a run finishes.
function deferredJob() {
  const pending: { resolve: (r: IngestionReport) => void; reject: (e: Error) => void }[] = []
  let calls = 0
  const job = (): Promise<IngestionReport> => {
    calls++
    return new Promise<IngestionReport>((resolve, reject) => {
      pending.push({ resolve, reject })
    })
  }
  return {
    job,
    calls: () => calls,
    finish: (r = report()) => pending.shift()!.resolve(r),
    fail: (msg: string) => pending.shift()!.reject(new Error(msg)),
  }
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0))

describe('RefreshQueue', () => {
  it('runs one job per trigger when idle and reports the result', async () => {
    const d = deferredJob()
    const q = new RefreshQueue(d.job, 0)
    expect(q.status().state).toBe('idle')

    expect(q.trigger().merged).toBe(false)
    await flush()
    expect(q.status().state).toBe('running')
    expect(q.status().startedAt).not.toBeNull()

    d.finish(report({ created: 2 }))
    await flush()
    expect(q.status()).toMatchObject({ state: 'idle', lastError: null })
    expect(q.status().lastReport?.created).toBe(2)
    expect(d.calls()).toBe(1)
  })

  // A refused full pull leaves every counter at zero, so `lastReport` is the ONLY thing that
  // distinguishes "the refresh found nothing to do" from "the refresh refused to destroy a source".
  // `refusals` reaching GET /api/kb/refresh/status is the programmatic channel that makes skipping the
  // reader safe rather than silent — so the whole report is asserted, not a subset: a `status()` that
  // rebuilt `lastReport` field by field would drop `refusals` and still satisfy a `toMatchObject`.
  it('carries the refusals of the last run out through status()', async () => {
    const d = deferredJob()
    const q = new RefreshQueue(d.job, 0)
    q.trigger()
    await flush()
    const refused = report({
      indexVersion: 7,
      refusals: [
        {
          sources: ['confluence'],
          liveDocuments: 2,
          rolledBack: 3,
          explicitlyTombstoned: 0,
          outOfScopeUpdates: 0,
        },
      ],
    })
    d.finish(refused)
    await flush()

    expect(q.status().lastReport).toEqual(refused)
    // …and it is not confused with a failure: a refusal is a completed run with a diagnosis.
    expect(q.status().lastError).toBeNull()
  })

  it('coalesces triggers while queued (two clicks -> one pull)', async () => {
    const d = deferredJob()
    const q = new RefreshQueue(d.job, 0)
    expect(q.trigger().merged).toBe(false)
    expect(q.trigger().merged).toBe(true) // still queued, not yet running
    await flush()
    d.finish()
    await flush()
    expect(d.calls()).toBe(1)
  })

  it('a trigger during a running refresh runs exactly one follow-up (pending slot)', async () => {
    const d = deferredJob()
    const q = new RefreshQueue(d.job, 0)
    q.trigger()
    await flush() // now running
    expect(q.trigger().merged).toBe(true)
    expect(q.trigger().merged).toBe(true) // spam: pending slot does not grow
    d.finish()
    await flush()
    await flush() // follow-up starts (cooldown 0; its timer fires on the next tick)
    expect(q.status().state).toBe('running')
    d.finish()
    await flush()
    expect(q.status().state).toBe('idle')
    expect(d.calls()).toBe(2)
  })

  it('records a failed run in lastError and keeps serving', async () => {
    const d = deferredJob()
    const q = new RefreshQueue(d.job, 0)
    q.trigger()
    await flush()
    d.fail('gitlab down')
    await flush()
    expect(q.status()).toMatchObject({ state: 'idle', lastError: 'gitlab down' })
    // recovers on the next trigger
    q.trigger()
    await flush()
    d.finish()
    await flush()
    expect(q.status().lastError).toBeNull()
  })

  // `finishedAt` always belongs to the run that just ended, so `lastReport` must too. Leaving the
  // previous run's counters standing next to a fresh `lastError` makes GET /api/kb/refresh/status
  // read as "the run that failed at <finishedAt> created 2 documents" — the frontend renders the
  // counters and the error side by side and has no way to tell they describe different runs. A run
  // that threw produced no report; the honest answer is that there isn't one.
  it('clears the previous report when the next run fails, so status describes one run', async () => {
    const d = deferredJob()
    const q = new RefreshQueue(d.job, 0)
    q.trigger()
    await flush()
    d.finish(report({ created: 2, indexVersion: 7 }))
    await flush()
    expect(q.status().lastReport?.created).toBe(2)

    q.trigger()
    await flush()
    d.fail('gitlab down')
    await flush()

    expect(q.status()).toMatchObject({ state: 'idle', lastError: 'gitlab down' })
    expect(q.status().lastReport).toBeNull()
  })

  // The other half of the rule above: pairing report with error must not be bought by blanking the
  // report when a run STARTS. The UI polls only while queued/running, so that is precisely when it
  // is looking — and `state` already says a run is in flight, which is what disambiguates the report
  // as the previous cycle's. Blanking on entry passes the failed-run test above and still erases the
  // refusal an operator opened the page to read.
  it('keeps the last completed report visible while the next refresh is running', async () => {
    const d = deferredJob()
    const q = new RefreshQueue(d.job, 0)
    q.trigger()
    await flush()
    d.finish(report({ created: 2, indexVersion: 7 }))
    await flush()

    q.trigger()
    await flush()
    expect(q.status().state).toBe('running')
    expect(q.status().lastReport?.created).toBe(2)

    d.finish(report({ created: 5, indexVersion: 8 }))
    await flush()
    expect(q.status().lastReport?.created).toBe(5)
  })

  it('stop() cancels the pending follow-up', async () => {
    const d = deferredJob()
    const q = new RefreshQueue(d.job, 60_000)
    q.trigger()
    await flush()
    q.trigger() // pending
    d.finish()
    await flush()
    q.stop()
    expect(d.calls()).toBe(1)
  })
})
