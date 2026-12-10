import { Ledger, LedgerUnavailable, type CallRow, type SettleResult } from './ledger'

// A small in-memory stand-in for the `ai_call` statements the ledger issues. The real SQL runs in
// ledger.pg.spec.ts; here the ledger's own logic is under test.
interface Row {
  id: string
  requested_model: string
  caller_ref: string
  outcome: string
  detail: string | null
  tokens_counted?: number
}
function fakePool(opts: { failInserts?: boolean; failSettles?: number } = {}) {
  const rows = new Map<string, Row>()
  let settleFailures = opts.failSettles ?? 0
  const calls: { sql: string; params: unknown[] }[] = []
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params })
    if (sql.startsWith('insert into ai_call')) {
      if (opts.failInserts) throw new Error('connection refused')
      rows.set(params[0] as string, {
        id: params[0] as string,
        caller_ref: params[2] as string,
        requested_model: params[8] as string,
        outcome: params[12] as string,
        detail: params[14] as string | null,
      })
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('update ai_call set duration_ms')) {
      if (settleFailures > 0) {
        settleFailures--
        throw new Error('timeout')
      }
      const r = rows.get(params[0] as string)
      if (!r || r.outcome !== 'in-flight') return { rows: [], rowCount: 0 }
      r.outcome = params[12] as string
      r.detail = params[14] as string | null
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('update ai_call set detail')) {
      rows.get(params[0] as string)!.detail = params[1] as string
      return { rows: [], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  })
  return { rows, calls, query: query as never }
}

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
const settled = (over: Partial<SettleResult> = {}): SettleResult => ({
  usage: { in: 10, out: 5, cached: 0 },
  counted: 15,
  estimated: false,
  costUsd: 0.01,
  costSource: 'reported',
  outcome: 'ok',
  attempts: 1,
  waitMs: 0,
  durationMs: 12,
  ...over,
})
const reservation = { tokens: 1000, usd: 0.05, counted: 400 }
const ledger = (
  pool: ReturnType<typeof fakePool>,
  o: Partial<ConstructorParameters<typeof Ledger>[1]> = {},
) => new Ledger(pool as never, { holder: 'h1', settleRetryDelaysMs: [0, 0], ...o })

describe('Ledger', () => {
  it('books 200 concurrent mixed calls as 200 rows, none left in-flight', async () => {
    const pool = fakePool()
    const l = ledger(pool)
    await Promise.all(
      Array.from({ length: 200 }, async (_, i) => {
        const r = row()
        if (i % 3 === 0) return l.refuse(r, 'budget-day')
        await l.insertInFlight(r, reservation)
        await l.settle(r.id, settled({ outcome: i % 2 ? 'ok' : 'error' }))
      }),
    )
    expect(pool.rows.size).toBe(200)
    expect([...pool.rows.values()].filter((r) => r.outcome === 'in-flight')).toHaveLength(0)
  })

  it('insert writes the agent id and version from the row, null without them', async () => {
    const pool = fakePool()
    const l = ledger(pool)
    await l.insertInFlight(row({ agentId: 'agent:doc-review', agentVersion: 'v-1' }), reservation)
    await l.insertInFlight(row(), reservation)
    const [withAgent, without] = pool.calls.filter((c) => c.sql.startsWith('insert into ai_call'))
    expect(withAgent.sql).toContain('agent_id, agent_version')
    expect(withAgent.params.slice(19)).toEqual(['agent:doc-review', 'v-1'])
    expect(without.params.slice(19)).toEqual([null, null])
  })

  it('settle touches the row once: the UPDATE is conditioned on in-flight', async () => {
    const pool = fakePool()
    const l = ledger(pool)
    const r = row()
    await l.insertInFlight(r, reservation)
    await l.settle(r.id, settled({ detail: 'first' }))
    await l.settle(r.id, settled({ outcome: 'error', detail: 'second' }))
    expect(pool.rows.get(r.id)).toMatchObject({ outcome: 'ok', detail: 'first' })
    expect(pool.calls.at(-1)!.sql).toContain(`outcome = 'in-flight'`)
  })

  it('an insert failure throws LedgerUnavailable and leaves a ring entry', async () => {
    const l = ledger(fakePool({ failInserts: true }))
    await expect(l.insertInFlight(row(), reservation)).rejects.toBeInstanceOf(LedgerUnavailable)
    expect(l.ring()).toHaveLength(1)
    expect(l.ring()[0]).toMatchObject({ code: 'ledger-unavailable', written: false })
  })

  it('a refusal whose INSERT fails does not throw and is flagged unwritten in the ring', async () => {
    const l = ledger(fakePool({ failInserts: true }))
    await l.refuse(row(), 'token-invalid')
    expect(l.ring()[0]).toMatchObject({ code: 'token-invalid', written: false })
  })

  it('retries a failed settle, then leaves the row in-flight after 3 failures', async () => {
    const ok = fakePool({ failSettles: 2 })
    const l1 = ledger(ok)
    const r1 = row()
    await l1.insertInFlight(r1, reservation)
    await l1.settle(r1.id, settled())
    expect(ok.rows.get(r1.id)!.outcome).toBe('ok')

    const bad = fakePool({ failSettles: 3 })
    const l2 = ledger(bad)
    const r2 = row()
    await l2.insertInFlight(r2, reservation)
    await expect(l2.settle(r2.id, settled())).resolves.toBeUndefined()
    expect(bad.rows.get(r2.id)!.outcome).toBe('in-flight')
  })

  it('sweep passes the holder and the own-rows switch to one statement', async () => {
    const pool = fakePool()
    await ledger(pool).sweep('h1', { onlyOtherHolders: true })
    const { sql, params } = pool.calls.at(-1)!
    expect(params).toEqual(['h1', true])
    expect(sql).toContain(`cost_source = 'reservation'`)
    expect(sql).toContain('tokens_counted = reserved_counted')
    expect(sql).toContain(`where outcome = 'in-flight'`)
  })

  it('sweep sums what it booked', async () => {
    const pool = {
      query: jest.fn(async () => ({
        rows: [
          { reserved_tokens: '1000', reserved_usd: '0.05' },
          { reserved_tokens: '500', reserved_usd: null },
        ],
      })),
    }
    const l = new Ledger(pool as never, { holder: 'h1' })
    expect(await l.sweep('h1', { onlyOtherHolders: false })).toEqual({
      rows: 2,
      tokens: 1500,
      usd: 0.05,
    })
  })

  it('coalesces 1 000 refusals of one key within 10 s into one row whose count is 1 000', async () => {
    const pool = fakePool()
    const l = ledger(pool)
    await Promise.all(
      Array.from({ length: 1000 }, () => l.refuse(row(), 'token-scope', 'x', 'tok1:token-scope')),
    )
    await l.flush()
    expect(pool.rows.size).toBeLessThanOrEqual(2)
    const sum = [...pool.rows.values()].reduce((n, r) => n + (JSON.parse(r.detail!).count ?? 1), 0)
    expect(sum).toBe(1000)
    expect(l.ring()).toHaveLength(1)
    expect(l.ring()[0].count).toBe(1000)
  })

  it('opens a second row once the window has passed', async () => {
    let t = 0
    const pool = fakePool()
    const l = ledger(pool, { now: () => t })
    await l.refuse(row(), 'budget-attempt', undefined, 'k')
    await l.refuse(row(), 'budget-attempt', undefined, 'k')
    t = 10_001
    await l.refuse(row(), 'budget-attempt', undefined, 'k')
    await l.flush()
    expect(pool.rows.size).toBe(2)
    const counts = [...pool.rows.values()].map((r) => JSON.parse(r.detail!).count).sort()
    expect(counts).toEqual([1, 2])
  })

  it('different keys do not share a window', async () => {
    const pool = fakePool()
    const l = ledger(pool)
    await l.refuse(row(), 'token-scope', undefined, 'a:token-scope')
    await l.refuse(row(), 'token-scope', undefined, 'b:token-scope')
    await l.flush()
    expect(pool.rows.size).toBe(2)
  })

  it('stores other for a token in model, and keeps a purpose id or a known alias', async () => {
    const pool = fakePool()
    const l = ledger(pool, { aliases: new Set(['inner-review']) })
    const secret = 'aiw1.payload.mac'
    const a = row({ requestedModel: secret })
    const b = row({ requestedModel: 'attempt-agent:opencode' })
    const c = row({ requestedModel: 'inner-review' })
    for (const r of [a, b, c]) await l.insertInFlight(r, reservation)
    expect(pool.rows.get(a.id)!.requested_model).toBe('other')
    expect(pool.rows.get(b.id)!.requested_model).toBe('attempt-agent:opencode')
    expect(pool.rows.get(c.id)!.requested_model).toBe('inner-review')
  })

  it('redacts configured secrets from detail and caller_ref, then truncates to 300', async () => {
    const pool = fakePool()
    const l = ledger(pool, { secrets: () => ['sekret-value-123'] })
    const r = row({ callerRef: 'lane:sekret-value-123' })
    await l.insertInFlight(r, reservation)
    await l.settle(
      r.id,
      settled({ outcome: 'error', detail: `bad sekret-value-123 ${'x'.repeat(400)}` }),
    )
    const stored = pool.rows.get(r.id)!
    expect(stored.caller_ref).not.toContain('sekret-value-123')
    expect(stored.detail).not.toContain('sekret-value-123')
    expect(stored.detail!.length).toBeLessThanOrEqual(300)
  })

  it('redacts a gateway token from detail and caller_ref with no configured secrets (I-19)', async () => {
    const token = `aiw1.eyJrIjoiYXR0ZW1wdCJ9.${'f'.repeat(64)}`
    const pool = fakePool()
    const l = ledger(pool)
    const r = row({ callerRef: `lane ${token}` })
    await l.insertInFlight(r, reservation)
    await l.settle(r.id, settled({ outcome: 'error', detail: `echoed ${token}` }))
    await l.refuse(row({ callerRef: token }), 'token-scope', `presented ${token}`)
    for (const stored of pool.rows.values()) {
      expect(JSON.stringify(stored)).not.toContain('aiw1.')
    }
    expect(JSON.stringify(l.ring())).not.toContain('aiw1.')
  })

  it('keeps the ring to the last 200 refusals', async () => {
    const l = ledger(fakePool())
    for (let i = 0; i < 250; i++) await l.refuse(row({ callerRef: `c${i}` }), 'rate-limited')
    expect(l.ring()).toHaveLength(200)
    expect(l.ring()[0].callerRef).toBe('c50')
  })
})
