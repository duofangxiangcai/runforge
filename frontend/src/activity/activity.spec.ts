import { describe, expect, it } from 'vitest'
import {
  backendOf,
  buildTrace,
  canViewAllActivity,
  crossLinkFor,
  defaultFrom,
  DEFAULT_LIMIT,
  outcomeTag,
  queryRecords,
} from './activity'
import type { ActivityRecord } from './contract'

function rec(p: Partial<ActivityRecord> & Pick<ActivityRecord, 'id' | 'action'>): ActivityRecord {
  return {
    at: '2026-06-05T05:00:00.000Z',
    actor: 'wang',
    outcome: 'ok',
    axis: 'connector',
    backend: backendOf(p.action, p.target),
    summary: p.action,
    crossLink: null,
    ...p,
  }
}

const FIXTURE: ActivityRecord[] = [
  rec({
    id: 'aud-1',
    action: 'agent.run',
    axis: 'agent',
    actor: 'becker',
    at: '2026-06-05T05:00:00.000Z',
    runId: 'run-9',
  }),
  rec({
    id: 'aud-2',
    action: 'mr.comment',
    axis: 'agent',
    actor: 'becker',
    at: '2026-06-05T05:01:00.000Z',
    runId: 'run-9',
    target: 'gitlab:mr/42',
  }),
  rec({
    id: 'aud-3',
    action: 'erpnext.relay.advance',
    axis: 'connector',
    actor: 'becker',
    at: '2026-06-05T05:02:00.000Z',
    runId: 'run-9',
    target: 'erpnext:RELAY-7',
  }),
  rec({
    id: 'aud-4',
    action: 'erpnext.relay.delete',
    axis: 'agent',
    actor: 'wang',
    at: '2026-06-05T04:00:00.000Z',
    outcome: 'denied',
    runId: 'run-8',
  }),
  rec({
    id: 'aud-5',
    action: 'kb.search',
    axis: 'connector',
    actor: 'wang',
    at: '2026-06-01T03:00:00.000Z',
  }),
]

describe('backendOf', () => {
  it('derives the backend from the action namespace, then the target, then core', () => {
    expect(backendOf('erpnext.relay.advance')).toBe('erpnext')
    expect(backendOf('run', 'gitlab:mr/42')).toBe('gitlab')
    expect(backendOf('run')).toBe('core')
  })
})

describe('crossLinkFor', () => {
  it('links MR comments and relay tickets; nothing else', () => {
    expect(crossLinkFor({ action: 'mr.comment', axis: 'agent' })?.to).toBe('/mr')
    expect(crossLinkFor({ action: 'erpnext.relay.advance', axis: 'connector' })?.to).toBe(
      '/pipeline/tickets',
    )
    // Agent runs no longer cross-link: the /agents page is hidden from the converged UI.
    expect(crossLinkFor({ action: 'agent.run', axis: 'agent', runId: 'run-9' })).toBeNull()
    expect(crossLinkFor({ action: 'kb.search', axis: 'connector' })).toBeNull()
  })
})

describe('queryRecords', () => {
  it('returns records reverse-chronologically', () => {
    const page = queryRecords(FIXTURE)
    expect(page.records.map((r) => r.id)).toEqual(['aud-3', 'aud-2', 'aud-1', 'aud-4', 'aud-5'])
  })

  it('filters by axis, backend, outcome and time window', () => {
    expect(queryRecords(FIXTURE, { axis: 'agent' }).records.map((r) => r.id)).toEqual([
      'aud-2',
      'aud-1',
      'aud-4',
    ])
    expect(queryRecords(FIXTURE, { backend: 'erpnext' }).records).toHaveLength(2)
    expect(queryRecords(FIXTURE, { outcome: 'denied' }).records.map((r) => r.id)).toEqual(['aud-4'])
    expect(
      queryRecords(FIXTURE, { from: '2026-06-05T00:00:00.000Z' }).records.map((r) => r.id),
    ).not.toContain('aud-5')
  })

  it('filters by runId', () => {
    expect(queryRecords(FIXTURE, { runId: 'run-9' }).records.map((r) => r.id)).toEqual([
      'aud-3',
      'aud-2',
      'aud-1',
    ])
  })

  it('pages with a cursor and reports nextCursor only when more remain', () => {
    const first = queryRecords(FIXTURE, { limit: 2 })
    expect(first.records.map((r) => r.id)).toEqual(['aud-3', 'aud-2'])
    expect(first.nextCursor).toBe('aud-2')
    const second = queryRecords(FIXTURE, { limit: 2, cursor: 'aud-2' })
    expect(second.records.map((r) => r.id)).toEqual(['aud-1', 'aud-4'])
    expect(queryRecords(FIXTURE, { limit: 2, cursor: 'aud-4' }).nextCursor).toBeNull()
  })

  it('caps to the default page size', () => {
    expect(queryRecords(FIXTURE).records.length).toBeLessThanOrEqual(DEFAULT_LIMIT)
  })
})

describe('buildTrace', () => {
  it('returns the run plus the writes it caused, cause→effect (at asc)', () => {
    const trace = buildTrace(FIXTURE, 'run-9')
    expect(trace.records.map((r) => r.id)).toEqual(['aud-1', 'aud-2', 'aud-3'])
    expect(trace.run?.id).toBe('aud-1')
  })

  it('is empty for an unknown correlationId', () => {
    expect(buildTrace(FIXTURE, 'nope').records).toEqual([])
  })
})

describe('canViewAllActivity', () => {
  it('admits the Admin role and rejects every developer', () => {
    expect(canViewAllActivity('Admin')).toBe(true)
    expect(canViewAllActivity('DE Developer')).toBe(false)
    expect(canViewAllActivity('CN Developer')).toBe(false)
    expect(canViewAllActivity(undefined)).toBe(false)
  })
})

describe('defaultFrom + outcomeTag', () => {
  it('subtracts the window and maps outcomes to tag types', () => {
    expect(defaultFrom('2026-06-08T00:00:00.000Z', 7)).toBe('2026-06-01T00:00:00.000Z')
    expect(outcomeTag.ok).toBe('success')
    expect(outcomeTag.denied).toBe('danger')
    expect(outcomeTag.error).toBe('warning')
  })
})
