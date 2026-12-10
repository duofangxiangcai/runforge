import { InMemoryAbandonNotices } from './abandon-notice'
import {
  abandonReasonOf,
  DEFAULT_RUN_TTL_MS,
  expiredRuns,
  sweepRuns,
  type ChainDisposalPort,
} from './draft-lifecycle'
import type { PendingQuestion } from './pending-question'
import { InMemoryRunStore, type RunRecord } from './run-store'

const T0 = 1_770_000_000_000
const HOUR = 60 * 60 * 1000

const opened = {
  caller: 'page' as const,
  requestedBy: 'malte',
  openedBy: 'documentation-agent',
  wiki: 'general-wiki',
  userPrompt: 'document the deploy step',
}

// `PendingQuestion` is `pending-question.ts`'s. The sweep reads only that a question is open, so the
// fixture is built here by hand rather than through `pendingQuestionOf`: a lifecycle test that
// rendered its own question would be testing the renderer.
const askedFor = (question: string): PendingQuestion => ({
  question,
  candidates: [
    { system: 'sampleapp-b2c', why: 'the B2C deploy step' },
    { system: 'sampleapp-pca', why: 'the PCA deploy step' },
  ],
})

const runAt = (run: string, touchedAtMs: number, extra: Partial<RunRecord> = {}): RunRecord => ({
  run,
  ...opened,
  createdAt: new Date(touchedAtMs).toISOString(),
  touchedAtMs,
  ...extra,
})

const storeAt = (now: () => number): InMemoryRunStore =>
  new InMemoryRunStore({
    now,
    newRunId: (() => {
      let issued = 0
      return () => `run-${(issued += 1)}`
    })(),
  })

describe('expiredRuns', () => {
  it('reports a run that has been quiet past the TTL, with what it was waiting on', () => {
    const quiet = runAt('run-1', T0, { question: 'which system?' })
    expect(expiredRuns([quiet], T0 + 2 * HOUR, HOUR)).toEqual([
      { ...quiet, reason: 'question-unanswered' },
    ])
  })

  it('leaves a run that was touched inside the TTL alone', () => {
    expect(expiredRuns([runAt('run-1', T0)], T0 + 30 * 60 * 1000, HOUR)).toEqual([])
  })

  it('expires a run that sits exactly on the TTL, because the deadline is the deadline', () => {
    expect(expiredRuns([runAt('run-1', T0)], T0 + HOUR, HOUR)).toHaveLength(1)
  })

  it('expires nothing under a TTL of zero or less, which is the safe direction', () => {
    const runs = [runAt('run-1', T0)]
    expect(expiredRuns(runs, T0 + 1_000 * HOUR, 0)).toEqual([])
    expect(expiredRuns(runs, T0 + 1_000 * HOUR, -HOUR)).toEqual([])
  })

  it('leaves a run whose clock is ahead of the sweep alone', () => {
    expect(expiredRuns([runAt('run-1', T0 + HOUR)], T0, HOUR)).toEqual([])
  })

  it('keeps the order it was given, so the notices come out in a fixed order', () => {
    const first = runAt('run-1', T0)
    const second = runAt('run-2', T0 + 60_000)
    expect(expiredRuns([first, second], T0 + 10 * HOUR, HOUR).map((r) => r.run)).toEqual([
      'run-1',
      'run-2',
    ])
  })

  it('names a default rather than leaving the number to a call site', () => {
    expect(DEFAULT_RUN_TTL_MS).toBe(24 * 60 * 60 * 1000)
  })
})

describe('abandonReasonOf', () => {
  it('reads a run waiting on an answer', () => {
    expect(abandonReasonOf(runAt('run-1', T0, { question: 'which system?' }))).toBe(
      'question-unanswered',
    )
  })

  it('reads a run waiting on an authorization', () => {
    expect(abandonReasonOf(runAt('run-1', T0, { draft: { chain: 'c', id: 'd' } }))).toBe(
      'draft-unauthorized',
    )
  })

  it('reads a run that was waiting on nothing', () => {
    expect(abandonReasonOf(runAt('run-1', T0))).toBe('request-abandoned')
  })

  it('reports the question first when a run holds both', () => {
    const both = runAt('run-1', T0, { question: 'which system?', draft: { chain: 'c', id: 'd' } })
    expect(abandonReasonOf(both)).toBe('question-unanswered')
  })
})

describe('sweepRuns', () => {
  it('reports a run that opened no chain and disposes nothing', async () => {
    const runs = storeAt(() => T0)
    const record = await runs.openRun(opened)
    await runs.awaitAnswer(record.run, askedFor('which deploy step?'))

    const disposed: string[] = []
    const chains: ChainDisposalPort = {
      async dispose({ chain }) {
        disposed.push(chain)
      },
    }
    const notices = new InMemoryAbandonNotices({ now: () => T0 + 25 * HOUR })
    const outcome = await sweepRuns({ runs, chains, notices, now: () => T0 + 25 * HOUR })

    expect(disposed).toEqual([])
    expect(outcome.reported).toHaveLength(1)
    expect(outcome.reported[0].reason).toBe('question-unanswered')
    expect(outcome.reported[0].chain).toBeUndefined()
    expect(await runs.run(record.run)).toBeUndefined()
  })

  it('leaves a run alone while it is still inside the TTL', async () => {
    const runs = storeAt(() => T0)
    const record = await runs.openRun(opened)

    const notices = new InMemoryAbandonNotices({ now: () => T0 + HOUR })
    const outcome = await sweepRuns({
      runs,
      chains: { async dispose() {} },
      notices,
      now: () => T0 + HOUR,
    })

    expect(outcome.reported).toEqual([])
    expect(await runs.run(record.run)).toBeDefined()
    expect(await notices.inboxOf('malte')).toEqual([])
  })

  it('does not let one run whose chain will not end hold up the next', async () => {
    const runs = storeAt(() => T0)
    const stuck = await runs.openRun(opened)
    await runs.holdDraft(stuck.run, { chain: 'chain-stuck', id: 'draft-1' })
    const other = await runs.openRun(opened)
    await runs.holdDraft(other.run, { chain: 'chain-other', id: 'draft-2' })

    const chains: ChainDisposalPort = {
      async dispose({ chain }) {
        if (chain === 'chain-stuck') throw new Error('the workspace is still there')
      },
    }
    const notices = new InMemoryAbandonNotices({ now: () => T0 + 25 * HOUR })
    const outcome = await sweepRuns({ runs, chains, notices, now: () => T0 + 25 * HOUR })

    expect(outcome.reported.map((n) => n.run)).toEqual([other.run])
    expect(outcome.failed).toEqual([{ run: stuck.run, detail: 'the workspace is still there' }])
    // The failed run stays open, so the next sweep tries it again. Disposal is idempotent, so
    // trying again costs nothing when the cause of the failure is gone.
    expect(await runs.run(stuck.run)).toBeDefined()
    expect(await runs.run(other.run)).toBeUndefined()
  })

  it('takes the TTL it is given over the named default', async () => {
    const runs = storeAt(() => T0)
    await runs.openRun(opened)

    const notices = new InMemoryAbandonNotices({ now: () => T0 + 2 * HOUR })
    const outcome = await sweepRuns({
      runs,
      chains: { async dispose() {} },
      notices,
      now: () => T0 + 2 * HOUR,
      ttlMs: HOUR,
    })

    expect(outcome.reported).toHaveLength(1)
  })
})
