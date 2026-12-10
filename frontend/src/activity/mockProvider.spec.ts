import { describe, expect, it } from 'vitest'
import { MockActivityService } from './mockProvider'

describe('MockActivityService (the demo audit feed)', () => {
  const svc = new MockActivityService()

  it('serves a reverse-chronological, paged page of records', async () => {
    const page = await svc.getRecords({ limit: 5 })
    expect(page.records).toHaveLength(5)
    // newest first
    expect(page.records[0].at >= page.records[4].at).toBe(true)
    expect(page.nextCursor).not.toBeNull()
  })

  it('pages forward with the cursor', async () => {
    const first = await svc.getRecords({ limit: 4 })
    const second = await svc.getRecords({ limit: 4, cursor: first.nextCursor ?? undefined })
    const overlap = second.records.filter((r) => first.records.some((f) => f.id === r.id))
    expect(overlap).toHaveLength(0)
  })

  it('filters by axis and outcome', async () => {
    const denied = await svc.getRecords({ outcome: 'denied' })
    expect(denied.records.length).toBeGreaterThan(0)
    expect(denied.records.every((r) => r.outcome === 'denied')).toBe(true)
    const agent = await svc.getRecords({ axis: 'agent', limit: 50 })
    expect(agent.records.every((r) => r.axis === 'agent')).toBe(true)
  })

  it('expands a run into the writes it caused, with the run record present', async () => {
    const trace = await svc.getTrace('run-301')
    expect(trace.records.length).toBeGreaterThanOrEqual(2)
    expect(trace.run?.attribution?.agent).toBe('mr-reviewer')
    // ordered cause→effect (at asc)
    expect(trace.records[0].action).toBe('agent.run')
  })

  it('returns a single record by id and throws for an unknown id', async () => {
    const rec = await svc.getRecord('aud-307')
    expect(rec.outcome).toBe('denied')
    expect(rec.crossLink?.kind).toBe('ticket')
    await expect(svc.getRecord('nope')).rejects.toThrow()
  })
})
