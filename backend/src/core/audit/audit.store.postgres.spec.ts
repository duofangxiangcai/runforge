import { AuditStore } from './audit.store'

// In-process stand-in for a pg Pool that emulates the `audit` table: it stores each INSERT's params
// and returns them (mapped to the table's snake_case columns) on SELECT — enough to prove the
// write-behind persist and the bootstrap hydrate without a live Postgres.
function makeFakePool() {
  const table: unknown[][] = []
  const queries: string[] = []
  const inserts: unknown[][] = [] // params of every insert statement
  return {
    table,
    inserts,
    queries,

    async query(sql: string, params?: unknown[]) {
      const s = sql.trim().toLowerCase()
      queries.push(s.split('\n')[0].trim())
      if (s.startsWith('insert into audit')) inserts.push(params as unknown[])
      if (
        s.startsWith('create table') ||
        s.startsWith('create index') ||
        s.startsWith('alter table audit')
      ) {
        return { rows: [], rowCount: 0 }
      }
      if (s.startsWith('insert into audit')) {
        // `id` is the table's PRIMARY KEY, and the statement carries `on conflict (id) do nothing`.
        // A fake that accepts every row unconditionally cannot see the bug the tests below cover: a
        // duplicate id — two processes each counting `aud-N` from their own zero — looks harmless
        // against it while Postgres is silently dropping one of the rows.
        const all = params as unknown[]
        const inserted: string[] = []
        for (let i = 0; i < all.length; i += 10) {
          const row = all.slice(i, i + 10)
          if (table.some((r) => r[0] === row[0])) continue
          table.push(row)
          inserted.push(row[0] as string)
        }
        return { rows: inserted.map((id) => ({ id })), rowCount: inserted.length }
      }
      // The renumber's high-water read. Kept above the generic `split_part` branch below, which
      // answers queryDurable and would otherwise swallow this one on the shared substring.
      if (s.startsWith('select max(')) {
        const highest = table.reduce((max, r) => {
          const n = Number(/^aud-(\d+)$/.exec(String(r[0]))?.[1] ?? 0)
          return n > max ? n : max
        }, 0)
        return { rows: [{ max: highest === 0 ? null : String(highest) }], rowCount: 1 }
      }
      if (s.startsWith('select 1 from audit')) {
        const [action, target, since] = params as string[]
        const hit = table.some(
          (p) => p[3] === action && p[4] === target && (p[1] as string) >= since,
        )
        return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 }
      }
      const mapped = table.map((p) => ({
        id: p[0],
        at: p[1],
        actor: p[2],
        action: p[3],
        target: p[4],
        outcome: p[5],
        axis: p[6],
        run_id: p[7],
        attribution: p[8] ? JSON.parse(p[8] as string) : null,
        detail: p[9] ? JSON.parse(p[9] as string) : null,
      }))
      // queryDurable()'s pooled path (audit.store.ts): distinguished from hydrate()'s plain
      // `select ... order by at, id` by the `split_part` tiebreak only queryDurable's SQL contains.
      // Real Postgres would apply the WHERE/ORDER BY/LIMIT the SQL text specifies; this fake pool has
      // no SQL engine, so it re-derives the same predicate/order/limit from the query's own params —
      // the same shape of concession `select 1 from audit` above already makes for existsSince(). This
      // pins the tie-break and filter behaviour of the JS glue around the query; it cannot prove the
      // Postgres-specific SQL syntax itself (the `split_part(...)::bigint` cast) executes as intended —
      // that needs a real database, which this file does not have (see the report's disclosed gap).
      if (s.startsWith('select') && s.includes('order by at desc')) {
        const values = (params ?? []) as unknown[]
        let idx = 0
        const actions = s.includes('action = any($') ? (values[idx++] as string[]) : null
        const runId = s.includes('run_id = $') ? (values[idx++] as string) : undefined
        const since = s.includes('at >= $') ? (values[idx++] as string) : undefined
        const limit = values[values.length - 1] as number
        const seqOf = (id: unknown): number => Number(/^aud-(\d+)$/.exec(String(id))?.[1] ?? 0)
        const rows = mapped
          .filter(
            (r) =>
              (!actions || actions.includes(r.action as string)) &&
              (runId === undefined || r.run_id === runId) &&
              (since === undefined || (r.at as string) >= since),
          )
          .sort((a, b) =>
            a.at === b.at
              ? seqOf(b.id) - seqOf(a.id)
              : (a.at as string) < (b.at as string)
                ? 1
                : -1,
          )
          .slice(0, limit)
        return { rows, rowCount: rows.length }
      }
      if (s.startsWith('select')) {
        return { rows: mapped, rowCount: mapped.length }
      }
      throw new Error(`unexpected query: ${sql}`)
    },
  }
}

describe('AuditStore (Postgres write-behind)', () => {
  it('mirrors an append into memory synchronously and write-behinds it to Postgres', async () => {
    const pool = makeFakePool()
    const store = new AuditStore(pool as never)

    const rec = store.append({ actor: 'wang', action: 'kb.search', outcome: 'ok', runId: 'r1' })
    expect(pool.table).toHaveLength(0) // not inserted yet: the write is behind
    expect(await store.find()).toHaveLength(1) // ...but a read flushes first, so it is visible

    await store.flush()
    expect(pool.queries.filter((q) => q.startsWith('insert into audit'))).toHaveLength(1)
    expect(pool.table[0][0]).toBe(rec.id) // the persisted row carries the assigned id
  })

  it('flushes a burst of appends as one multi-row insert', async () => {
    const pool = makeFakePool()
    const store = new AuditStore(pool as never)
    for (let i = 0; i < 25; i += 1) store.append({ actor: 'a', action: `x.${i}`, outcome: 'ok' })
    await store.flush()
    expect(pool.inserts).toHaveLength(1)
    expect(pool.inserts[0]).toHaveLength(250)
    expect(pool.table).toHaveLength(25)
  })

  it('creates the table at bootstrap and continues ids after the max without loading rows', async () => {
    const pool = makeFakePool()
    // Two rows as if persisted by a prior run.
    pool.table.push([
      'aud-1',
      '2026-01-01T00:00:00.000Z',
      'x',
      'a',
      null,
      'ok',
      'connector',
      null,
      null,
      null,
    ])
    pool.table.push([
      'aud-2',
      '2026-01-02T00:00:00.000Z',
      'y',
      'b',
      null,
      'ok',
      'agent',
      null,
      null,
      null,
    ])

    const store = new AuditStore(pool as never)
    await store.onApplicationBootstrap()

    expect(pool.queries.some((q) => q.startsWith('create table'))).toBe(true)
    expect(pool.queries.some((q) => q.includes('select id, at, actor'))).toBe(false) // no table load
    expect(store.append({ actor: 'z', action: 'c', outcome: 'ok' }).id).toBe('aud-3')
  })

  it('round-trips attribution + detail through the table as JSON', async () => {
    const pool = makeFakePool()
    const store = new AuditStore(pool as never)
    store.append({
      actor: 'a',
      action: 'run',
      outcome: 'ok',
      axis: 'agent',
      attribution: { agent: 'g', prompt: 'p', skills: ['s'] },
      detail: { k: 1 },
    })
    await store.flush()

    const reloaded = new AuditStore(pool as never)
    await reloaded.onApplicationBootstrap()
    const [e] = await reloaded.find()
    expect(e.attribution).toEqual({ agent: 'g', prompt: 'p', skills: ['s'] })
    expect(e.detail).toEqual({ k: 1 })
  })
})

describe('existsSince (REQ-0034)', () => {
  const filter = {
    action: 'workflow.watch.stale',
    target: 'jobrun:42:human_review',
    since: '2026-07-29T00:00:00.000Z',
  }

  it('returns false with no pool and nothing appended', async () => {
    const store = new AuditStore()
    await expect(store.existsSince(filter)).resolves.toBe(false)
  })

  it('finds a matching in-memory row when no pool is configured', async () => {
    const store = new AuditStore()
    store.append({
      actor: 'workflow-watcher-bot',
      action: filter.action,
      target: filter.target,
      outcome: 'ok',
      at: '2026-07-29T06:00:00.000Z',
    })
    await expect(store.existsSince(filter)).resolves.toBe(true)
  })

  // Pins the "inclusive lower bound" semantic `AuditExistsFilter.since` documents. This matters for
  // the `stale` de-duplication key specifically: `since = startOfUtcDay(now)` and a row stamped
  // exactly `00:00:00.000Z` — the first possible notice of the new UTC day — is exactly this
  // equality case, not just an adjacent boundary.
  it('finds a row whose `at` exactly equals `since`', async () => {
    const store = new AuditStore()
    store.append({
      actor: 'workflow-watcher-bot',
      action: filter.action,
      target: filter.target,
      outcome: 'ok',
      at: filter.since,
    })
    await expect(store.existsSince(filter)).resolves.toBe(true)
  })

  it('ignores a row that is older than `since`', async () => {
    const store = new AuditStore()
    store.append({
      actor: 'workflow-watcher-bot',
      action: filter.action,
      target: filter.target,
      outcome: 'ok',
      at: '2026-07-28T23:59:59.999Z',
    })
    await expect(store.existsSince(filter)).resolves.toBe(false)
  })

  it('ignores a row with a different target', async () => {
    const store = new AuditStore()
    store.append({
      actor: 'workflow-watcher-bot',
      action: filter.action,
      target: 'jobrun:99:human_review',
      outcome: 'ok',
      at: '2026-07-29T06:00:00.000Z',
    })
    await expect(store.existsSince(filter)).resolves.toBe(false)
  })

  // The whole point of this method. `list()` reads the in-memory mirror, which is hydrated once at
  // bootstrap — so a mirror-based check answers "did THIS process emit it since IT started", which
  // is not the question. This asserts the durable store is consulted: the row exists in the table
  // but was never appended through this instance, so only a real query can find it.
  it('queries the durable table, not the in-memory mirror', async () => {
    const pool = makeFakePool()
    pool.table.push([
      'aud-1',
      '2026-07-29T06:00:00.000Z',
      'workflow-watcher-bot',
      filter.action,
      filter.target,
      'ok',
      'connector',
      '42',
      null,
      null,
    ])
    const store = new AuditStore(pool as never)
    await expect(store.existsSince(filter)).resolves.toBe(true)
  })
})

// Promoted deferred minor (Task 2's ledger): `queryDurable`'s pooled path had zero coverage — the
// `order by at desc, (split_part(id, '-', 2))::bigint desc` tiebreak (commit 4ef2a79) had only ever
// run against the in-memory mirror. These pin the pooled path's own filter/order/limit behaviour
// through the fake pool's queryDurable-aware branch (see makeFakePool() above) — a genuine gap this
// file cannot close on its own: it has no real Postgres connection (unlike, e.g.,
// job-run.repo.spec.ts's `describe('JobRunRepo (real Postgres)', …)`), so the actual SQL syntax (the
// `split_part(...)::bigint` cast) is still unverified against a real database. See the final-fix
// report for the disclosure.
describe('queryDurable (Postgres pooled path)', () => {
  function row(
    id: string,
    at: string,
    action = 'workflow.watch.stale',
    runId: string | null = null,
  ): unknown[] {
    return [
      id,
      at,
      'workflow-watcher-bot',
      action,
      'jobrun:1:qa',
      'ok',
      'connector',
      runId,
      null,
      null,
    ]
  }

  it('mirrors an empty store (no pool) trivially: queries the pool, not the in-memory mirror', async () => {
    const pool = makeFakePool()
    pool.table.push(row('aud-1', '2026-07-29T06:00:00.000Z'))
    const store = new AuditStore(pool as never)
    const result = await store.queryDurable({ actions: ['workflow.watch.stale'], limit: 500 })
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe('aud-1')
  })

  // The reason the SQL orders on the numeric `aud-N` suffix rather than `id` as text: 'aud-9' >
  // 'aud-10' lexicographically, which would put the OLDER row first on a tie. This is the exact
  // scenario the in-memory mirror's own tiebreak test already pins (audit.store.spec.ts) — this test
  // is its pooled-path counterpart.
  it('on an exact `at` tie, orders the numerically newest aud-N id first (not text order)', async () => {
    const pool = makeFakePool()
    pool.table.push(row('aud-1', '2026-07-29T00:00:00.000Z'))
    pool.table.push(row('aud-9', '2026-07-30T00:00:00.000Z'))
    pool.table.push(row('aud-10', '2026-07-30T00:00:00.000Z'))
    const store = new AuditStore(pool as never)

    const result = await store.queryDurable({ actions: ['workflow.watch.stale'], limit: 500 })
    expect(result.map((e) => e.id)).toEqual(['aud-10', 'aud-9', 'aud-1'])
  })

  it('filters by action, runId and since together through the pooled path, and honours limit', async () => {
    const pool = makeFakePool()
    // Matches action + runId, but predates `since` — excluded.
    pool.table.push(row('aud-1', '2026-07-29T00:00:00.000Z', 'workflow.watch.stale', '7'))
    // Matches runId + since, but the wrong action — excluded.
    pool.table.push(row('aud-2', '2026-07-30T00:00:00.000Z', 'workflow.watch.blocked', '7'))
    // Matches action + since, but the wrong runId — excluded.
    pool.table.push(row('aud-3', '2026-07-30T01:00:00.000Z', 'workflow.watch.stale', '9'))
    // The only row matching all three.
    pool.table.push(row('aud-4', '2026-07-30T02:00:00.000Z', 'workflow.watch.stale', '7'))
    const store = new AuditStore(pool as never)

    const result = await store.queryDurable({
      actions: ['workflow.watch.stale'],
      runId: '7',
      since: '2026-07-29T12:00:00.000Z',
      limit: 500,
    })
    expect(result.map((e) => e.id)).toEqual(['aud-4'])
  })

  it('honours the caller-supplied limit through the pooled path', async () => {
    const pool = makeFakePool()
    pool.table.push(row('aud-1', '2026-07-30T00:00:00.000Z'))
    pool.table.push(row('aud-2', '2026-07-30T01:00:00.000Z'))
    pool.table.push(row('aud-3', '2026-07-30T02:00:00.000Z'))
    const store = new AuditStore(pool as never)

    const result = await store.queryDurable({ actions: ['workflow.watch.stale'], limit: 2 })
    expect(result).toHaveLength(2)
    // Newest-first: aud-3 then aud-2, not the oldest two.
    expect(result.map((e) => e.id)).toEqual(['aud-3', 'aud-2'])
  })
})

// §3.1 of the branch handoff: the write-side sanitiser landed in `1a8c216` and only ever runs on rows
// THIS build appends. Every row already in the table was written before it, and both read paths out of
// Postgres go through `toEntry` — `hydrate()` into the mirror that `list()` (and therefore
// `activity.ts`, and therefore `GET /api/activity/record/:id` and `/trace/:id`) serves, and
// `queryDurable()` straight off the table. A human ruling chose read-side erasure over a backfill, so
// these rows are inserted the way a PRIOR BUILD would have: straight into the table, never through
// `append()`.
describe('AuditStore — two writers over one table', () => {
  // `aud-N` comes from a counter each process owns, so two replicas both reach for `aud-1`.
  // Without the renumber, `on conflict (id) do nothing` swallows the loser whole: no error, no log
  // line, and an audit record simply absent from the log of record.
  it('keeps the second writer’s row rather than letting the conflict swallow it', async () => {
    const pool = makeFakePool()
    const first = new AuditStore(pool as never)
    const second = new AuditStore(pool as never)

    const a = first.append({ actor: 'alice', action: 'relay.write', outcome: 'ok' })
    await first.flush()
    const b = second.append({ actor: 'bob', action: 'approval.decide', outcome: 'ok' })
    await second.flush()

    expect(a.id).toBe('aud-1')
    // Renumbered past what the table already held. The caller's entry is the same object the
    // mirror holds, so the id it reports and the id that was stored cannot disagree.
    expect(b.id).toBe('aud-2')
    expect(pool.table.map((r) => r[3]).sort()).toEqual(['approval.decide', 'relay.write'])
  })

  // The high-water mark is read with a numeric cast for the same reason the ordering is: at ten
  // rows a text `max(id)` answers 'aud-9', and every renumber after that collides again.
  it('climbs past ten rows rather than stopping at aud-9', async () => {
    const pool = makeFakePool()
    const ahead = new AuditStore(pool as never)
    for (let i = 0; i < 11; i += 1) ahead.append({ actor: 'a', action: `w${i}`, outcome: 'ok' })
    await ahead.flush()

    // A writer whose counter is behind the table: exactly the replica that started before those
    // rows were written.
    const behind = new AuditStore(pool as never)
    const late = behind.append({ actor: 'b', action: 'late', outcome: 'ok' })
    await behind.flush()

    expect(late.id).toBe('aud-12')
    expect(pool.table.some((r) => r[0] === 'aud-12' && r[3] === 'late')).toBe(true)
  })

  // The comparison reads the RAW row, not the scrubbed projection. `detail` is redacted on the way
  // out (sanitizeStoredDetail), so comparing against a scrubbed read would make every record
  // carrying a credential look like a stranger's and duplicate it on the next retry — the exact
  // failure the comparison exists to prevent, reintroduced by the tidier-looking implementation.
  it('recognises its own retried row even when the stored detail was scrubbed', async () => {
    const pool = makeFakePool()
    const store = new AuditStore(pool as never)
    const only = store.append({
      actor: 'demo-admin',
      action: 'ticket.relay',
      outcome: 'error',
      detail: { message: 'Frappe: token glpat-AAAABBBBCCCCDDDDEEEE rejected' },
    })
    await store.flush()
    await (store as unknown as { persist(r: unknown): Promise<void> }).persist(only)
    expect(pool.table).toHaveLength(1)
    expect(only.id).toBe('aud-1')
  })

  // Idempotence is why the statement keeps `on conflict do nothing`: a write-behind retried on the
  // SAME record must not produce a second row. Only a DIFFERENT record wearing a taken id renumbers.
  it('does not duplicate a record whose own write is retried', async () => {
    const pool = makeFakePool()
    const store = new AuditStore(pool as never)
    const only = store.append({ actor: 'alice', action: 'relay.write', outcome: 'ok' })
    await store.flush()
    await (store as unknown as { persist(r: unknown): Promise<void> }).persist(only)
    expect(pool.table).toHaveLength(1)
    expect(only.id).toBe('aud-1')
  })
})

describe('AuditStore — pre-existing rows are scrubbed on the way out', () => {
  const RAW = 'Frappe: token glpat-AAAABBBBCCCCDDDDEEEE for lorin.luo@example.com rejected'
  const priorRow = (id: string, detail: unknown): unknown[] => [
    id,
    '2026-01-01T00:00:00.000Z',
    'demo-admin',
    'ticket.relay',
    'HD-1',
    'error',
    'connector',
    'run-1',
    null,
    JSON.stringify(detail),
  ]

  it('scrubs a credential and an address a prior build persisted, on hydrate', async () => {
    const pool = makeFakePool()
    pool.table.push(priorRow('aud-1', { message: RAW, errorClass: 'HttpError' }))

    const store = new AuditStore(pool as never)
    await store.onApplicationBootstrap()

    const detail = (await store.find())[0].detail
    expect(String(detail?.message)).not.toContain('glpat-AAAABBBBCCCCDDDDEEEE')
    expect(String(detail?.message)).not.toContain('lorin.luo@example.com')
    // The part that says what happened survives — an audit row nobody can read is not the goal.
    expect(String(detail?.message)).toContain('Frappe')
    expect(detail?.errorClass).toBe('HttpError')
  })

  it('bounds a prior row that persisted an entire document body, on hydrate', async () => {
    const pool = makeFakePool()
    pool.table.push(priorRow('aud-1', { message: 'body ' + 'x'.repeat(9000) }))

    const store = new AuditStore(pool as never)
    await store.onApplicationBootstrap()

    const detail = (await store.find())[0].detail
    expect(String(detail?.message).length).toBeLessThan(300)
    expect(detail?.truncated).toBe(true)
    expect(detail?.originalLength).toBe(9005)
  })

  it('scrubs on the queryDurable path too, which never touches the mirror', async () => {
    const pool = makeFakePool()
    pool.table.push(priorRow('aud-1', { message: RAW }))

    // No bootstrap on purpose: queryDurable reads the table directly, so a fix applied only to
    // hydrate would leave this path serving the raw bytes.
    const store = new AuditStore(pool as never)
    const rows = await store.queryDurable({ actions: ['ticket.relay'] })

    expect(rows).toHaveLength(1)
    expect(String(rows[0].detail?.message)).not.toContain('glpat-AAAABBBBCCCCDDDDEEEE')
    expect(String(rows[0].detail?.message)).not.toContain('lorin.luo@example.com')
  })

  it('leaves a prior row that needs no change byte-identical', async () => {
    const pool = makeFakePool()
    const clean = { message: 'gate refused: 0 commits', errorClass: 'GateError' }
    pool.table.push(priorRow('aud-1', clean))

    const store = new AuditStore(pool as never)
    await store.onApplicationBootstrap()

    expect((await store.find())[0].detail).toEqual(clean)
  })

  it('survives a round trip through the table without re-truncating its own output', async () => {
    // The idempotence property, end to end: a row this build wrote (already sanitised, already
    // marked) must come back out unchanged, because nothing on the read path can tell its vintage.
    const pool = makeFakePool()
    const store = new AuditStore(pool as never)
    store.append({
      actor: 'a',
      action: 'x',
      outcome: 'error',
      detail: { message: 'q'.repeat(9000) },
    })
    await store.flush()

    const first = new AuditStore(pool as never)
    await first.onApplicationBootstrap()
    const second = new AuditStore(pool as never)
    await second.onApplicationBootstrap()

    const [a] = await first.find()
    const [b] = await second.find()
    expect(b.detail).toEqual(a.detail)
    expect(String(b.detail?.message).match(/…\[truncated\]/g)).toHaveLength(1)
  })

  it('writes the rows of a failed batch insert one by one, and a bad row costs only itself', async () => {
    const pool = makeFakePool()
    const real = pool.query.bind(pool)
    // The multi-row insert always fails; a single-row insert fails for the row whose actor is "bad".
    pool.query = async (sql: string, params?: unknown[]) => {
      if (sql.trim().toLowerCase().startsWith('insert into audit')) {
        if ((params ?? []).length > 10) throw new Error('batch rejected')
        if (params?.[2] === 'bad') throw new Error('unsupported Unicode escape')
      }
      return real(sql, params)
    }
    const store = new AuditStore(pool as never)
    const a = store.append({ actor: 'a', action: 'x', outcome: 'ok' })
    store.append({ actor: 'bad', action: 'x', outcome: 'ok' })
    const c = store.append({ actor: 'c', action: 'x', outcome: 'ok' })
    await store.flush()
    expect(pool.table.map((r) => r[0])).toEqual([a.id, c.id])
  })
})
