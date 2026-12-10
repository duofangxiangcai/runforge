import { AuditStore, type AuditEntry } from '../core/audit/audit.store'
import type { Identity } from '../core/governance/identity'
import {
  backendOf,
  buildTrace,
  canViewAllActivity,
  crossLinkFor,
  defaultFrom,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  queryRecords,
  scopeQuery,
  scopeRecords,
  toRecord,
} from './activity'

// A no-pool store holding exactly these rows (the in-process path find() shares its filters with).
function src(entries: AuditEntry[]): AuditStore {
  const store = new AuditStore()
  ;(store as unknown as { entries: AuditEntry[] }).entries = entries
  return store
}

function entry(p: Partial<AuditEntry> & Pick<AuditEntry, 'id' | 'action'>): AuditEntry {
  return {
    at: '2026-06-05T05:00:00.000Z',
    actor: 'wang',
    outcome: 'ok',
    axis: 'connector',
    ...p,
  }
}

function record(p: Partial<AuditEntry> & Pick<AuditEntry, 'id'>): AuditEntry {
  return entry({ action: 'workflow.watch.stale', ...p })
}

// A small cross-axis fixture: a run + the two writes it caused, plus a denied and an unrelated read.
const FIXTURE: AuditEntry[] = [
  entry({
    id: 'aud-1',
    action: 'agent.run',
    axis: 'agent',
    actor: 'becker',
    at: '2026-06-05T05:00:00.000Z',
    runId: 'run-9',
    attribution: { agent: 'mr-reviewer', prompt: 'review', skills: [] },
  }),
  entry({
    id: 'aud-2',
    action: 'mr.comment',
    axis: 'agent',
    actor: 'becker',
    at: '2026-06-05T05:01:00.000Z',
    runId: 'run-9',
    target: 'gitlab:mr/42',
  }),
  entry({
    id: 'aud-3',
    action: 'erpnext.relay.advance',
    axis: 'connector',
    actor: 'becker',
    at: '2026-06-05T05:02:00.000Z',
    runId: 'run-9',
    target: 'erpnext:RELAY-7',
  }),
  entry({
    id: 'aud-4',
    action: 'erpnext.relay.delete',
    axis: 'agent',
    actor: 'wang',
    at: '2026-06-05T04:00:00.000Z',
    outcome: 'denied',
    runId: 'run-8',
  }),
  entry({
    id: 'aud-5',
    action: 'kb.search',
    axis: 'connector',
    actor: 'wang',
    at: '2026-06-01T03:00:00.000Z',
  }),
]

describe('backendOf', () => {
  it('derives the backend from the action namespace, then the target, then core', () => {
    expect(backendOf({ action: 'erpnext.relay.advance' })).toBe('erpnext')
    expect(backendOf({ action: 'mr.comment' })).toBe('mr')
    expect(backendOf({ action: 'run', target: 'gitlab:mr/42' })).toBe('gitlab')
    expect(backendOf({ action: 'run' })).toBe('core')
  })
})

describe('crossLinkFor', () => {
  it('links MR comments, relay tickets and agent runs; nothing else', () => {
    expect(crossLinkFor({ action: 'mr.comment', axis: 'agent' })?.kind).toBe('mr')
    expect(crossLinkFor({ action: 'erpnext.relay.advance', axis: 'connector' })?.kind).toBe(
      'ticket',
    )
    expect(crossLinkFor({ action: 'agent.run', axis: 'agent', runId: 'run-9' })?.kind).toBe('run')
    expect(crossLinkFor({ action: 'kb.search', axis: 'connector' })).toBeNull()
  })
})

describe('toRecord', () => {
  it('projects the entry and surfaces the reason only for a non-ok outcome', () => {
    const ok = toRecord(
      entry({
        id: 'a',
        action: 'mr.comment',
        target: 'gitlab:mr/42',
        detail: { message: 'noise' },
      }),
    )
    expect(ok.summary).toBe('mr.comment → gitlab:mr/42')
    expect(ok.reason).toBeUndefined()
    const failed = toRecord(
      entry({
        id: 'b',
        action: 'agent.run',
        outcome: 'error',
        detail: { message: 'model timeout' },
      }),
    )
    expect(failed.reason).toBe('model timeout')
  })
})

describe('queryRecords', () => {
  it('returns records reverse-chronologically and projects them', async () => {
    const page = await queryRecords(src(FIXTURE))
    expect(page.records[0].id).toBe('aud-3') // newest at desc
    expect(page.records[page.records.length - 1].id).toBe('aud-5')
    expect(page.records[0].backend).toBe('erpnext')
  })

  it('filters by axis, backend, outcome and time window', async () => {
    expect((await queryRecords(src(FIXTURE), { axis: 'agent' })).records.map((r) => r.id)).toEqual([
      'aud-2',
      'aud-1',
      'aud-4',
    ])
    expect((await queryRecords(src(FIXTURE), { backend: 'erpnext' })).records).toHaveLength(2)
    expect(
      (await queryRecords(src(FIXTURE), { outcome: 'denied' })).records.map((r) => r.id),
    ).toEqual(['aud-4'])
    expect(
      (await queryRecords(src(FIXTURE), { from: '2026-06-05T00:00:00.000Z' })).records.map(
        (r) => r.id,
      ),
    ).not.toContain('aud-5')
  })

  it('filters by runId', async () => {
    const records = [record({ id: 'a', runId: '12' }), record({ id: 'b', runId: '13' })]
    expect((await queryRecords(src(records), { runId: '12' })).records.map((r) => r.id)).toEqual([
      'a',
    ])
  })

  it('a runId filter narrows a role-scoped query rather than widening it', async () => {
    const records = [record({ id: 'a', runId: '12', actor: 'someone-else' })]
    const scoped = scopeQuery({ runId: '12' }, { username: 'lorin', role: 'developer' })
    expect((await queryRecords(src(records), scoped)).records).toEqual([])
  })

  it('pages with a cursor and reports nextCursor only when more remain', async () => {
    const first = await queryRecords(src(FIXTURE), { limit: 2 })
    expect(first.records.map((r) => r.id)).toEqual(['aud-3', 'aud-2'])
    expect(first.nextCursor).toBe('aud-2')
    const second = await queryRecords(src(FIXTURE), {
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    })
    expect(second.records.map((r) => r.id)).toEqual(['aud-1', 'aud-4'])
    const last = await queryRecords(src(FIXTURE), { limit: 2, cursor: 'aud-4' })
    expect(last.records.map((r) => r.id)).toEqual(['aud-5'])
    expect(last.nextCursor).toBeNull()
  })

  it('defaults the page size', async () => {
    expect((await queryRecords(src(FIXTURE))).records.length).toBeLessThanOrEqual(DEFAULT_LIMIT)
  })

  it('caps a caller-supplied page size at MAX_LIMIT', async () => {
    const store = src(FIXTURE)
    const find = jest.spyOn(store, 'find')
    await queryRecords(store, { limit: 1_000_000 })
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ limit: MAX_LIMIT + 1 }))
  })

  it('answers an empty last page for a cursor that names no record, not page one again', async () => {
    const page = await queryRecords(src(FIXTURE), { limit: 2, cursor: 'aud-999' })
    expect(page).toEqual({ records: [], nextCursor: null })
  })

  it('treats a cursor outside the query scope as unknown', async () => {
    // aud-1 is becker's: a query scoped to wang cannot page from it (nor learn it exists)
    const page = await queryRecords(src(FIXTURE), { actor: 'wang', cursor: 'aud-1' })
    expect(page).toEqual({ records: [], nextCursor: null })
  })
})

describe('buildTrace', () => {
  it('returns the run plus the writes it caused, cause→effect (at asc)', () => {
    const trace = buildTrace(FIXTURE, 'run-9')
    expect(trace.records.map((r) => r.id)).toEqual(['aud-1', 'aud-2', 'aud-3'])
    expect(trace.run?.id).toBe('aud-1')
    expect(trace.run?.attribution?.agent).toBe('mr-reviewer')
  })

  it('orders same-instant rows by id, as the store does', () => {
    const at = '2026-06-05T05:00:00.000Z'
    const rows = [record({ id: 'b', at, runId: 'r' }), record({ id: 'a', at, runId: 'r' })]
    expect(buildTrace(rows, 'r').records.map((r) => r.id)).toEqual(['a', 'b'])
  })

  it('is empty for an unknown correlationId and run is null when none is agent-axis', () => {
    expect(buildTrace(FIXTURE, 'nope').records).toEqual([])
    expect(buildTrace([entry({ id: 'x', action: 'relay.create', runId: 'r' })], 'r').run).toBeNull()
  })
})

describe('role scoping', () => {
  const admin: Identity = { username: 'admin', role: 'Admin', side: 'DE' }
  const deDev: Identity = { username: 'becker', role: 'DE Developer', side: 'DE' }
  const dev: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }

  it('lets the Admin see everyone, scopes every developer to themselves', () => {
    expect(canViewAllActivity(admin.role)).toBe(true)
    expect(canViewAllActivity(deDev.role)).toBe(false)
    expect(canViewAllActivity(dev.role)).toBe(false)
  })

  it('forces a scoped query to the caller (a supplied actor cannot widen it)', () => {
    expect(scopeQuery({ actor: 'becker' }, dev).actor).toBe('wang')
    expect(scopeQuery({ actor: 'becker' }, admin).actor).toBe('becker')
  })

  it('filters trace/detail records to the caller for a scoped role', () => {
    const recs = FIXTURE.map(toRecord)
    expect(scopeRecords(recs, dev).every((r) => r.actor === 'wang')).toBe(true)
    expect(scopeRecords(recs, admin)).toHaveLength(FIXTURE.length)
  })
})

describe('defaultFrom', () => {
  it('subtracts the window in days', () => {
    expect(defaultFrom('2026-06-08T00:00:00.000Z', 7)).toBe('2026-06-01T00:00:00.000Z')
  })
})
