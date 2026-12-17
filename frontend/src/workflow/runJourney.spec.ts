import { describe, expect, it } from 'vitest'
import { messages, supportedLocales } from '@/i18n'
import { translate } from '@/test/translate'
import type { RunPageView, WorkflowDefinitionView } from '@/workflow/contract'
import {
  buildJourney,
  buildTrack,
  elapsedLabel,
  failureText,
  personOf,
  runTone,
  secondsLabel,
  summarizeCost,
} from './runJourney'

// Shaping a Run page into the track (where it stands) and the journey (what happened, station by
// station). Every fact comes from the Run page view; the definition only orders the stations.

const base: RunPageView = {
  runId: '4ebc31f7-e1b6-4fa6-bfb6-3843c1be2cd3',
  ticketRef: 'AIWB-14',
  ticketSynthetic: false,
  repo: 'workbench-demo/smoke',
  workflowRef: 'smoke-human@1',
  workflowName: 'smoke-human',
  workflowVersion: 1,
  station: 'done',
  entryKey: 'r/3',
  state: 'done',
  visitStage: 'working',
  terminalKind: 'success',
  planId: null,
  holdId: null,
  holdReason: null,
  holdSince: null,
  heldFor: null,
  deferralCause: null,
  deferredSince: null,
  openAlerts: 0,
  createdAt: '2026-12-16T16:44:47.700Z',
  endedAt: '2026-12-16T16:55:38.244Z',
  runVersion: '12',
  createdBy: 'user:admin',
  pendingEffects: [],
  entryFindings: null,
  interruptRequest: null,
  lastEventKey: null,
  holdEvidence: null,
  releaseTarget: null,
  holdAwaits: null,
  holdEntryKey: null,
  counters: [],
  alerts: [],
  refusals: [],
  decisions: [],
  effects: [],
  history: [],
  attempts: null,
  cost: null,
  ticketMark: null,
  workspaces: null,
  usage: null,
}

const run = (over: Partial<RunPageView> = {}): RunPageView => ({ ...base, ...over })

const definition: WorkflowDefinitionView = {
  name: 'smoke-human',
  version: 1,
  entry: 'implement',
  stations: [
    {
      id: 'implement',
      role: 'implement',
      mode: 'auto',
      terminal: null,
      entry: true,
      humanGate: false,
      dispatches: true,
    },
    {
      id: 'review',
      role: 'review',
      mode: 'auto',
      terminal: null,
      entry: false,
      humanGate: true,
      dispatches: false,
    },
    {
      id: 'done',
      role: 'done',
      mode: 'auto',
      terminal: 'success',
      entry: false,
      humanGate: false,
      dispatches: false,
    },
    {
      id: 'aborted',
      role: 'aborted',
      mode: 'auto',
      terminal: 'abort',
      entry: false,
      humanGate: false,
      dispatches: false,
    },
  ],
  transitions: [],
}

describe('runTone', () => {
  it('picks the colour family from the run state', () => {
    expect(runTone(run({ state: 'held', holdReason: 'failure' }))).toBe('warning')
    expect(runTone(run({ state: 'active' }))).toBe('active')
    expect(runTone(run({ state: 'done', terminalKind: 'success' }))).toBe('success')
    expect(runTone(run({ state: 'done', terminalKind: 'abort' }))).toBe('danger')
    expect(runTone(run({ state: 'cancelled' }))).toBe('muted')
  })
})

describe('buildTrack', () => {
  const history: RunPageView['history'] = [
    {
      seq: 3,
      kind: 'enter',
      fromStation: 'review',
      toStation: 'done',
      entryKey: 'r/3',
      enteredByKind: 'engine',
      enteredBy: null,
      payload: null,
      at: '2026-12-16T16:55:38.200Z',
    },
    {
      seq: 2,
      kind: 'enter',
      fromStation: 'implement',
      toStation: 'review',
      entryKey: 'r/2',
      enteredByKind: 'engine',
      enteredBy: null,
      payload: null,
      at: '2026-12-16T16:54:45.600Z',
    },
    {
      seq: 1,
      kind: 'enter',
      fromStation: 'implement',
      toStation: 'implement',
      entryKey: 'r/1',
      enteredByKind: 'engine',
      enteredBy: null,
      payload: null,
      at: '2026-12-16T16:44:47.700Z',
    },
  ]

  it('orders the line by the definition and marks passed, current and future stations', () => {
    const track = buildTrack(run({ station: 'done', history }), definition)
    // The abort terminal is not visited, so it is left off the run's track.
    expect(track.map((n) => [n.id, n.state, n.icon])).toEqual([
      ['implement', 'past', 'Download'],
      ['review', 'past', 'User'],
      ['done', 'current', 'CircleCheck'],
    ])
  })

  it('includes the abort terminal once the run stands on it', () => {
    const track = buildTrack(
      run({
        station: 'aborted',
        state: 'done',
        terminalKind: 'abort',
        entryKey: 'r/1',
        history: [
          {
            seq: 1,
            kind: 'enter',
            fromStation: 'implement',
            toStation: 'aborted',
            entryKey: 'r/1',
            enteredByKind: 'engine',
            enteredBy: null,
            payload: null,
            at: '2026-12-16T16:44:47.700Z',
          },
        ],
      }),
      definition,
    )
    expect(track.map((n) => [n.id, n.state, n.offLine])).toEqual([
      ['implement', 'future', false],
      ['review', 'future', false],
      ['done', 'future', false],
      ['aborted', 'current', true],
    ])
  })

  it('draws the stations the data shows when there is no definition, and counts repeat visits', () => {
    const track = buildTrack(
      run({
        station: 'implement',
        entryKey: 'r/3',
        history: [
          {
            seq: 3,
            kind: 'enter',
            fromStation: 'review',
            toStation: 'implement',
            entryKey: 'r/3',
            enteredByKind: 'engine',
            enteredBy: null,
            payload: null,
            at: '2026-12-16T16:53:00.000Z',
          },
          {
            seq: 2,
            kind: 'enter',
            fromStation: 'implement',
            toStation: 'review',
            entryKey: 'r/2',
            enteredByKind: 'engine',
            enteredBy: null,
            payload: null,
            at: '2026-12-16T16:50:00.000Z',
          },
          {
            seq: 1,
            kind: 'enter',
            fromStation: 'implement',
            toStation: 'implement',
            entryKey: 'r/1',
            enteredByKind: 'engine',
            enteredBy: null,
            payload: null,
            at: '2026-12-16T16:44:47.700Z',
          },
        ],
      }),
      null,
    )
    expect(track.map((n) => [n.id, n.state, n.visits, n.icon])).toEqual([
      ['implement', 'current', 2, 'Grid'],
      ['review', 'past', 1, 'Grid'],
    ])
  })
})

describe('buildJourney', () => {
  const history: RunPageView['history'] = [
    // Newest first, as the backend returns it: the journey flips it into station order.
    {
      seq: 12,
      kind: 'enter',
      fromStation: 'review',
      toStation: 'done',
      entryKey: 'r/3',
      enteredByKind: 'engine',
      enteredBy: null,
      payload: { reopen: null, entryCause: 'dispatch' },
      at: '2026-12-16T16:55:38.200Z',
    },
    {
      seq: 11,
      kind: 'phase',
      fromStation: 'review',
      toStation: 'review',
      entryKey: 'r/2',
      enteredByKind: 'engine',
      enteredBy: null,
      payload: { phase: 'review', pending: [] },
      at: '2026-12-16T16:55:00.000Z',
    },
    {
      seq: 10,
      kind: 'release',
      fromStation: 'review',
      toStation: 'review',
      entryKey: 'r/2',
      enteredByKind: 'person',
      enteredBy: 'user:admin',
      payload: { gate: 'approve', action: 'accept', holdId: 'h-review' },
      at: '2026-12-16T16:55:38.157Z',
    },
    {
      seq: 9,
      kind: 'hold',
      fromStation: 'review',
      toStation: 'review',
      entryKey: 'r/2',
      enteredByKind: 'engine',
      enteredBy: null,
      payload: { holdId: 'h-review', reason: 'decision' },
      at: '2026-12-16T16:54:45.969Z',
    },
    {
      seq: 8,
      kind: 'effectOutcome',
      fromStation: 'review',
      toStation: 'review',
      entryKey: 'r/2',
      enteredByKind: 'engine',
      enteredBy: null,
      payload: {
        applied: true,
        evidence: { externalRef: 'ticket:AIWB-14:In Review' },
        outboxId: '29',
      },
      at: '2026-12-16T16:54:45.800Z',
    },
    {
      seq: 7,
      kind: 'enter',
      fromStation: 'implement',
      toStation: 'review',
      entryKey: 'r/2',
      enteredByKind: 'engine',
      enteredBy: null,
      payload: { reopen: null, entryCause: 'dispatch' },
      at: '2026-12-16T16:54:45.600Z',
    },
    {
      seq: 5,
      kind: 'release',
      fromStation: 'implement',
      toStation: 'implement',
      entryKey: 'r/1',
      enteredByKind: 'person',
      enteredBy: 'user:admin',
      payload: { holdId: 'h-impl', target: { kind: 'originalVisit' } },
      at: '2026-12-16T16:54:45.609Z',
    },
    {
      seq: 4,
      kind: 'hold',
      fromStation: 'implement',
      toStation: 'implement',
      entryKey: 'r/1',
      enteredByKind: 'engine',
      enteredBy: null,
      payload: { holdId: 'h-impl', reason: 'failure' },
      at: '2026-12-16T16:53:51.351Z',
    },
    {
      seq: 1,
      kind: 'enter',
      fromStation: 'implement',
      toStation: 'implement',
      entryKey: 'r/1',
      enteredByKind: 'person',
      enteredBy: 'user:admin',
      payload: { plan: null, reopen: null, created: true, entryCause: 'dispatch' },
      at: '2026-12-16T16:44:47.700Z',
    },
  ]
  const decisions: RunPageView['decisions'] = [
    {
      id: 'd-start',
      at: '2026-12-16T16:44:47.700Z',
      personUserId: 'admin',
      action: 'start',
      kind: 'intervention',
      applied: true,
      entryKey: 'r/1',
      station: 'implement',
      reason: 'verify code writing',
      holdId: null,
      holdSince: null,
      holdReleasedAt: null,
      override: null,
      findingRulings: null,
      quorum: null,
      route: null,
      moveResult: null,
    },
    {
      id: 'd-resume',
      at: '2026-12-16T16:54:45.609Z',
      personUserId: 'admin',
      action: 'resume',
      kind: 'decision',
      applied: true,
      entryKey: 'r/1',
      station: 'implement',
      reason: 'retry output store',
      holdId: 'h-impl',
      holdSince: null,
      holdReleasedAt: null,
      override: false,
      findingRulings: null,
      quorum: null,
      route: null,
      moveResult: null,
    },
    {
      id: 'd-accept',
      at: '2026-12-16T16:55:38.157Z',
      personUserId: 'admin',
      action: 'accept',
      kind: 'decision',
      applied: true,
      entryKey: 'r/2',
      station: 'review',
      reason: 'reviewed: add(a,b) and tests present',
      holdId: 'h-review',
      holdSince: null,
      holdReleasedAt: null,
      override: false,
      findingRulings: null,
      quorum: null,
      route: null,
      moveResult: null,
    },
  ]
  const effects: RunPageView['effects'] = [
    {
      id: '29',
      kind: 'effect',
      effectName: 'ticket-projection',
      entryKey: 'r/2',
      createdAt: '2026-12-16T16:54:45.702Z',
      state: 'done',
      tries: 1,
      lastError: null,
      externalRef: 'ticket:AIWB-14:In Review',
      nextAttemptAt: null,
      finishedAt: null,
      cancelled: false,
    },
  ]
  const attempts: Record<string, unknown>[] = [
    {
      attemptId: 'a-review',
      entryKey: 'r/2',
      station: 'review',
      phase: 'review',
      state: 'passed',
      durationS: 52,
      startedAt: null,
      endedAt: '2026-12-16T16:55:38.201Z',
      createdAt: '2026-12-16T16:54:45.948Z',
      failureReason: null,
    },
    {
      attemptId: 'a-impl',
      entryKey: 'r/1',
      station: 'implement',
      phase: 'work',
      state: 'abandoned',
      durationS: 379,
      startedAt: '2026-12-16T16:44:49.700Z',
      endedAt: '2026-12-16T16:51:08.265Z',
      createdAt: '2026-12-16T16:44:48.076Z',
      failureReason: { name: 'hook-rejected', element: 'core/external' },
    },
  ]
  const page = run({ history, decisions, effects, attempts })

  it('turns the history into one chapter per station visit, oldest first', () => {
    const visits = buildJourney(page)
    expect(visits.map((v) => [v.station, v.order, v.visitNo, v.current])).toEqual([
      ['implement', 1, 1, false],
      ['review', 2, 1, false],
      ['done', 3, 1, true],
    ])
    expect(visits[0].startedAt).toBe('2026-12-16T16:44:47.700Z')
    expect(visits[0].endedAt).toBe(visits[1].startedAt)
    expect(visits[2].endedAt).toBe(base.endedAt)
    // Events inside a chapter run in sequence order.
    expect(visits[0].events.map((e) => e.seq)).toEqual([1, 4, 5])
    expect(visits[1].events.map((e) => e.kind)).toEqual([
      'enter',
      'effectOutcome',
      'hold',
      'release',
      'phase',
    ])
  })

  it('attaches Attempts to the visit their entryKey names', () => {
    const visits = buildJourney(page)
    expect(visits[0].attempts).toEqual([
      {
        index: 1,
        attemptId: 'a-impl',
        phase: 'work',
        state: 'abandoned',
        durationS: 379,
        startedAt: '2026-12-16T16:44:49.700Z',
        endedAt: '2026-12-16T16:51:08.265Z',
        failure: 'hook-rejected (core/external)',
      },
    ])
    expect(visits[1].attempts.map((a) => [a.attemptId, a.index, a.state])).toEqual([
      ['a-review', 1, 'passed'],
    ])
    expect(visits[2].attempts).toEqual([])
  })

  it('links release events to their decision, the start event to its decision, and effects to their outbox row', () => {
    const visits = buildJourney(page)
    const first = visits[0]
    const start = first.events[0]
    expect(start.kind).toBe('enter')
    expect(start.by).toBe('admin')
    expect(start.decision?.action).toBe('start')
    expect(start.decision?.reason).toBe('verify code writing')

    const release = first.events[2]
    expect(release.kind).toBe('release')
    expect(release.decision?.id).toBe('d-resume')
    expect(release.by).toBe('admin')

    const effect = visits[1].events[1]
    expect(effect.kind).toBe('effectOutcome')
    expect(effect.effect?.effectName).toBe('ticket-projection')
    expect(effect.tone).toBe('effect')
    expect(effect.by).toBeNull()

    const accept = visits[1].events[3]
    expect(accept.decision?.id).toBe('d-accept')
  })

  it('still gives a run with no history one chapter for where it stands', () => {
    const visits = buildJourney(
      run({ station: 'implement', entryKey: 'r/1', state: 'active', endedAt: null }),
    )
    expect(visits).toHaveLength(1)
    expect(visits[0]).toMatchObject({
      key: 'r/1',
      station: 'implement',
      order: 1,
      visitNo: 1,
      current: true,
      startedAt: base.createdAt,
      endedAt: null,
      events: [],
      attempts: [],
    })
  })

  it('numbers repeat visits to the same station', () => {
    const visits = buildJourney(
      run({
        station: 'implement',
        entryKey: 'r/3',
        history: [
          {
            seq: 1,
            kind: 'enter',
            fromStation: 'implement',
            toStation: 'implement',
            entryKey: 'r/1',
            enteredByKind: 'engine',
            enteredBy: null,
            payload: null,
            at: '2026-12-16T16:44:47.700Z',
          },
          {
            seq: 2,
            kind: 'enter',
            fromStation: 'implement',
            toStation: 'review',
            entryKey: 'r/2',
            enteredByKind: 'engine',
            enteredBy: null,
            payload: null,
            at: '2026-12-16T16:50:00.000Z',
          },
          {
            seq: 3,
            kind: 'enter',
            fromStation: 'review',
            toStation: 'implement',
            entryKey: 'r/3',
            enteredByKind: 'engine',
            enteredBy: null,
            payload: null,
            at: '2026-12-16T16:53:00.000Z',
          },
        ],
      }),
    )
    expect(visits.map((v) => [v.station, v.visitNo, v.current])).toEqual([
      ['implement', 1, false],
      ['review', 1, false],
      ['implement', 2, true],
    ])
  })
})

describe('readable helpers', () => {
  it('normalizes the person behind a history row', () => {
    expect(personOf('person', 'user:admin')).toBe('admin')
    expect(personOf('person', 'person:becker')).toBe('becker')
    expect(personOf('person', 'person/wang')).toBe('wang')
    expect(personOf('engine', 'user:admin')).toBeNull()
    expect(personOf('person', null)).toBeNull()
  })

  it('formats a failure reason from a string or an object', () => {
    expect(failureText('boom')).toBe('boom')
    expect(failureText({ name: 'hook-rejected', element: 'core/external' })).toBe(
      'hook-rejected (core/external)',
    )
    expect(failureText({ failureReason: 'core/external:hook-rejected' })).toBe(
      'core/external:hook-rejected',
    )
    expect(failureText(null)).toBeNull()
  })

  it('formats durations in the two largest units', () => {
    expect(elapsedLabel('2026-12-16T16:44:47.700Z', '2026-12-16T16:55:38.244Z', translate)).toBe(
      '10 minutes 50 seconds',
    )
    expect(secondsLabel(52, translate)).toBe('52 seconds')
    expect(secondsLabel(379, translate)).toBe('6 minutes 19 seconds')
    expect(secondsLabel(0, translate)).toBe('<1 second')
    expect(elapsedLabel('2026-12-16T16:44:47.700Z', '2026-12-16T16:44:47.900Z', translate)).toBe(
      '<1 second',
    )
    expect(elapsedLabel(null, null, translate)).toBe('')
  })

  it('sums the cost rows, falling back to per-attempt usage', () => {
    expect(
      summarizeCost(
        run({
          cost: [{ runId: 'r', cost: '0.102228', calls: '25' }],
          usage: [{ attemptId: 'a', tokensIn: '1', tokensOut: '1', tokens: '2', cost: '9' }],
        }),
      ),
    ).toEqual({ cost: 0.102228, calls: 25 })
    expect(
      summarizeCost(
        run({
          cost: null,
          usage: [
            { attemptId: 'a', tokensIn: '1', tokensOut: '1', tokens: '2', cost: '0.5' },
            { attemptId: 'b', tokensIn: '1', tokensOut: '1', tokens: '2', cost: '0.25' },
          ],
        }),
      ),
    ).toEqual({ cost: 0.75, calls: null })
    expect(summarizeCost(run())).toEqual({ cost: null, calls: null })
  })
})

describe('Run page journey locale keys', () => {
  // The component resolves these keys by template: a missing one would render as the raw key.
  const keys = [
    'runViews.elapsed.days',
    'runViews.elapsed.hours',
    'runViews.elapsed.minutes',
    'runViews.elapsed.seconds',
    'runViews.elapsed.underSecond',
    'runViews.run.now.working',
    'runViews.run.now.effecting',
    'runViews.run.now.acting',
    'runViews.run.now.deferred',
    'runViews.run.now.held',
    'runViews.run.now.success',
    'runViews.run.now.abort',
    'runViews.run.now.cancelled',
    'runViews.run.now.hint.working',
    'runViews.run.now.hint.effecting',
    'runViews.run.now.hint.acting',
    'runViews.run.now.hint.deferred',
    'runViews.run.now.hint.success',
    'runViews.run.now.hint.abort',
    'runViews.run.now.hint.cancelled',
    'runViews.run.track.title',
    'runViews.run.track.hint',
    'runViews.run.track.past',
    'runViews.run.track.current',
    'runViews.run.track.future',
    'runViews.run.track.times',
    'runViews.run.track.noDefinition',
    'runViews.run.stats.duration',
    'runViews.run.stats.visits',
    'runViews.run.stats.attempts',
    'runViews.run.stats.decisions',
    'runViews.run.stats.cost',
    'runViews.run.stats.calls',
    'runViews.run.journey.title',
    'runViews.run.journey.hint',
    'runViews.run.journey.visitNo',
    'runViews.run.journey.current',
    'runViews.run.journey.stay',
    'runViews.run.journey.empty',
    'runViews.run.journey.reason',
    'runViews.run.journey.event.start',
    'runViews.run.journey.event.enter',
    'runViews.run.journey.event.enterFrom',
    'runViews.run.journey.event.release',
    'runViews.run.journey.event.releaseBy',
    'runViews.run.journey.event.phase',
    'runViews.run.journey.event.effectApplied',
    'runViews.run.journey.event.effectFailed',
    'runViews.run.journey.event.effectGeneric',
    'runViews.run.journey.event.other',
    'runViews.run.journey.attempt.label',
    'runViews.run.journey.attempt.failure',
    'runViews.run.more.title',
    'runViews.run.more.hint',
    ...[
      'decision',
      'question',
      'limit',
      'failure',
      'stopped',
      'outOfRepo',
      'awaiting',
      'interrupt',
    ].map((r) => `runViews.run.now.hint.hold.${r}`),
    ...['passed', 'failed', 'abandoned', 'running', 'queued', 'cancelled'].map(
      (s) => `runViews.run.journey.attempt.state.${s}`,
    ),
  ]

  it('exists in every locale with non-empty text', () => {
    for (const locale of supportedLocales) {
      for (const key of keys) {
        let node: unknown = messages[locale]
        for (const part of key.split('.'))
          node =
            node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined
        expect(typeof node === 'string' && node.trim() !== '', `${locale}.${key}`).toBe(true)
      }
    }
  })
})
