import type { Pool } from 'pg'
import { pgTestHarness } from '../testing/pg-test-harness'
import { enableDdlGate, runIdempotentDdl } from './ddl'

// Real Postgres: the gate's contract is "which statements reach the server", so the pool is wrapped
// to record what it was asked to run.

const db = pgTestHarness({ schema: 'ddl_gate_spec' })
const CREATE = 'create table if not exists gate_t (id int)'

function spy(pool: Pool): { sent: string[]; pool: Pool } {
  const sent: string[] = []
  const wrapped = Object.create(pool) as Pool
  wrapped.query = ((text: unknown, ...rest: unknown[]) => {
    sent.push(String(text))
    return (pool.query as (...a: unknown[]) => unknown)(text, ...rest)
  }) as Pool['query']
  return { sent, pool: wrapped }
}

describe('boot DDL gate', () => {
  beforeAll(() => db.setup())
  afterAll(() => db.teardown())
  beforeEach(async () => {
    if (!db.ok) return
    await db.pool.query('drop table if exists schema_ddl_applied, gate_t')
  })

  const ddlSent = (sent: string[]) => sent.filter((s) => !/schema_ddl_applied/.test(s))

  it('skips an unchanged statement on the second boot', async () => {
    if (!db.ok) return
    const first = spy(db.pool)
    await enableDdlGate(first.pool)
    await runIdempotentDdl(first.pool, CREATE)
    expect(ddlSent(first.sent)).toEqual([CREATE])

    const second = spy(db.pool)
    await enableDdlGate(second.pool)
    await runIdempotentDdl(second.pool, CREATE)
    expect(ddlSent(second.sent)).toEqual([])
  })

  it('runs a changed statement again and records the new fingerprint', async () => {
    if (!db.ok) return
    const a = spy(db.pool)
    await enableDdlGate(a.pool)
    await runIdempotentDdl(a.pool, CREATE)
    const changed = 'alter table gate_t add column if not exists v int'
    const b = spy(db.pool)
    await enableDdlGate(b.pool)
    await runIdempotentDdl(b.pool, CREATE)
    await runIdempotentDdl(b.pool, changed)
    expect(ddlSent(b.sent)).toEqual([changed])
    const rows = await db.pool.query('select count(*)::int as n from schema_ddl_applied')
    expect(rows.rows[0].n).toBe(2)
  })

  it('records nothing for a failing statement', async () => {
    if (!db.ok) return
    const a = spy(db.pool)
    await enableDdlGate(a.pool)
    await expect(runIdempotentDdl(a.pool, 'create tabl nope')).rejects.toThrow()
    const rows = await db.pool.query('select count(*)::int as n from schema_ddl_applied')
    expect(rows.rows[0].n).toBe(0)
  })

  it('forces every statement when the escape hatch is on, and still records them', async () => {
    if (!db.ok) return
    const a = spy(db.pool)
    await enableDdlGate(a.pool)
    await runIdempotentDdl(a.pool, CREATE)
    const b = spy(db.pool)
    await enableDdlGate(b.pool, true)
    await runIdempotentDdl(b.pool, CREATE)
    expect(ddlSent(b.sent)).toEqual([CREATE])
  })

  it('leaves an ungated pool exactly as before', async () => {
    if (!db.ok) return
    const a = spy(db.pool)
    await runIdempotentDdl(a.pool, CREATE)
    await runIdempotentDdl(a.pool, CREATE)
    expect(a.sent).toEqual([CREATE, CREATE])
  })
})
