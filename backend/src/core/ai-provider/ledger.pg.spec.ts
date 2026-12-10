import { pgTestHarness } from '../testing/pg-test-harness'
import { AI_CALL_AGENT_COLUMNS, AI_CALL_INDEXES, AI_CALL_TABLE } from './gateway-ddl'
import { Ledger, type CallRow } from './ledger'

// The ledger's SQL against a real Postgres: sweep, settle-once and retention.
const db = pgTestHarness({ schema: 'ai_ledger_spec' })

const row = (over: Partial<CallRow> = {}): CallRow => ({
  id: crypto.randomUUID(),
  purpose: 'attempt-agent:opencode',
  callerKind: 'attempt',
  callerRef: 'attempt:7',
  requestedModel: 'attempt-agent:opencode',
  callClass: 'batch',
  billing: 'paid',
  ...over,
})

describe('Ledger (Postgres)', () => {
  let a: Ledger
  let b: Ledger
  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    await db.pool.query(AI_CALL_TABLE)
    for (const ddl of AI_CALL_AGENT_COLUMNS) await db.pool.query(ddl)
    for (const ddl of AI_CALL_INDEXES) await db.pool.query(ddl)
    a = new Ledger(db.pool, { holder: 'A', settleRetryDelaysMs: [0, 0] })
    b = new Ledger(db.pool, { holder: 'B', settleRetryDelaysMs: [0, 0] })
  })
  beforeEach(async () => {
    if (db.ok) await db.pool.query('delete from ai_call')
  })
  afterAll(() => db.teardown())

  const outcomes = async () =>
    (await db.pool.query('select id, outcome, cost_source, tokens_counted, cost_usd from ai_call'))
      .rows

  it('sweep books an in-flight row as interrupted at its reservation; a second sweep changes nothing', async () => {
    if (!db.ok) return
    await a.insertInFlight(row(), { tokens: 1000, usd: 0.05, counted: 400 })
    expect(await a.sweep('A', { onlyOtherHolders: false })).toEqual({
      rows: 1,
      tokens: 1000,
      usd: 0.05,
    })
    const [r] = await outcomes()
    expect(r).toMatchObject({
      outcome: 'interrupted',
      cost_source: 'reservation',
      tokens_counted: 400,
    })
    expect(await a.sweep('A', { onlyOtherHolders: false })).toEqual({ rows: 0, tokens: 0, usd: 0 })
  })

  it('onlyOtherHolders leaves own rows in flight', async () => {
    if (!db.ok) return
    const own = row()
    const other = row()
    await a.insertInFlight(own, { tokens: 1, usd: null, counted: 1 })
    await b.insertInFlight(other, { tokens: 1, usd: null, counted: 1 })
    expect((await a.sweep('A', { onlyOtherHolders: true })).rows).toBe(1)
    const by = Object.fromEntries((await outcomes()).map((r) => [r.id, r.outcome]))
    expect(by[own.id]).toBe('in-flight')
    expect(by[other.id]).toBe('interrupted')
  })

  it('settle updates once; a settle after a sweep touches nothing', async () => {
    if (!db.ok) return
    const r = row()
    await a.insertInFlight(r, { tokens: 1, usd: null, counted: 1 })
    await a.sweep('A', { onlyOtherHolders: false })
    await a.settle(r.id, {
      usage: null,
      counted: 9,
      estimated: false,
      costUsd: null,
      costSource: 'unknown',
      outcome: 'ok',
      attempts: 1,
      waitMs: 0,
      durationMs: 1,
    })
    expect((await outcomes())[0]).toMatchObject({ outcome: 'interrupted', tokens_counted: 1 })
  })

  it('retention deletes rows older than 90 days and keeps the rest', async () => {
    if (!db.ok) return
    const old = row()
    const recent = row()
    await a.insertInFlight(old, { tokens: 1, usd: null, counted: 1 })
    await a.insertInFlight(recent, { tokens: 1, usd: null, counted: 1 })
    await db.pool.query(
      `update ai_call set started_at = now() - interval '91 days' where id = $1`,
      [old.id],
    )
    await db.pool.query(
      `update ai_call set started_at = now() - interval '89 days' where id = $1`,
      [recent.id],
    )
    expect(await a.retention()).toBe(1)
    expect((await outcomes()).map((r) => r.id)).toEqual([recent.id])
  })
})
