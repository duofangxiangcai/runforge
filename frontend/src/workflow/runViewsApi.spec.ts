import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { camelRow, fetchRunPage } from './runViewsApi'
import { intervalLabel, runStatus } from './runStatus'

// The read layer's invariants: top-level keys become camelCase and jsonb contents stay as stored;
// a Run's status comes from state + Hold reason + terminal kind (no pseudo-stations).

beforeEach(() => setActivePinia(createPinia()))
afterEach(() => vi.unstubAllGlobals())

describe('camelRow', () => {
  it('renames top-level keys only', () => {
    const row = camelRow<Record<string, unknown>>({ entry_key: 'k', hold_evidence: { q_id: 1 } })
    expect(row).toEqual({ entryKey: 'k', holdEvidence: { q_id: 1 } })
  })
})

describe('fetchRunPage', () => {
  it('camelizes the page and every list it carries, and keeps a missing owner view null', async () => {
    const body = {
      run_id: 'r',
      entry_key: 'e',
      counters: [{ per_key: 'x' }],
      alerts: [],
      refusals: [],
      decisions: [{ person_user_id: 'u' }],
      effects: [],
      history: [{ from_station: 'a' }],
      attempts: null,
      cost: [{ cost_eur: 1 }],
      ticket_mark: null,
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })),
    )
    const page = await fetchRunPage('r')
    expect(page.entryKey).toBe('e')
    expect(page.counters[0].perKey).toBe('x')
    expect(page.decisions[0].personUserId).toBe('u')
    expect(page.history[0].fromStation).toBe('a')
    expect(page.attempts).toBeNull()
    expect(page.cost).toEqual([{ costEur: 1 }])
  })
})

describe('runStatus', () => {
  it('names the Hold reason, the terminal kind, or the visit stage', () => {
    expect(runStatus({ state: 'held', holdReason: 'question' }).key).toBe(
      'runViews.status.hold.question',
    )
    expect(runStatus({ state: 'done', holdReason: null, terminalKind: 'abort' }).key).toBe(
      'runViews.status.abort',
    )
    expect(runStatus({ state: 'done', holdReason: null, terminalKind: 'success' }).key).toBe(
      'runViews.status.success',
    )
    expect(runStatus({ state: 'active', holdReason: null, visitStage: 'acting' }).key).toBe(
      'runViews.status.acting',
    )
    expect(
      runStatus({ state: 'active', holdReason: null, deferralCause: { kind: 'capacity' } }).key,
    ).toBe('runViews.status.deferred')
  })

  it('labels a pg interval by its two largest parts, through the active locale', () => {
    const units: Record<string, string> = {
      'runViews.interval.days': '{n}d',
      'runViews.interval.hours': '{n}h',
      'runViews.interval.minutes': '{n}m',
      'runViews.interval.underMinute': '<1m',
    }
    const t = (key: string, values?: Record<string, unknown>) =>
      (units[key] ?? key).replace('{n}', String(values?.n ?? ''))
    expect(intervalLabel({ days: 2, hours: 3, minutes: 4 }, t)).toBe('2d 3h')
    expect(intervalLabel({ seconds: 5 }, t)).toBe('<1m')
    expect(intervalLabel(null, t)).toBe('')
  })
})
