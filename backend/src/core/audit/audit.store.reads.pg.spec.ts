import type { Pool } from 'pg'
import { pgTestHarness } from '../testing/pg-test-harness'
import { AuditStore, backendOf } from './audit.store'

// Real Postgres: the reads page, filter and aggregate in SQL, so only a database can say the SQL
// (keyset predicate, backend expression, rollups) agrees with the in-process path.
const db = pgTestHarness({ schema: 'audit_store_reads_spec' })

describe('AuditStore reads come from Postgres', () => {
  let pool: Pool
  let store: AuditStore

  beforeAll(async () => {
    await db.setup()
    if (db.ok) pool = db.pool
  })
  afterAll(async () => {
    await db.teardown()
  })
  beforeEach(async () => {
    if (!db.ok) return
    await pool.query('drop table if exists audit')
    store = new AuditStore(pool)
    await store.onApplicationBootstrap()
  })

  const at = (n: number) => `2026-06-0${n}T00:00:00.000Z`

  it('sees a governed write immediately, before the write-behind has run', async () => {
    if (!db.ok) return
    const rec = store.append({ actor: 'a', action: 'kb.read', outcome: 'ok' })
    const [hit] = await store.find({ id: rec.id })
    expect(hit?.action).toBe('kb.read')
  })

  it('pages recent order by keyset cursor, ties broken by id desc, with no row twice or lost', async () => {
    if (!db.ok) return
    for (let i = 1; i <= 7; i += 1) {
      store.append({ actor: 'a', action: 'x.y', outcome: 'ok', at: at(i % 3 === 0 ? 1 : 2) })
    }
    const seen: string[] = []
    let after: string | undefined
    for (;;) {
      const page = await store.find({ order: 'recent', limit: 3, after })
      if (page.length === 0) break
      seen.push(...page.map((e) => e.id))
      after = page[page.length - 1].id
    }
    expect(seen).toHaveLength(7)
    expect(new Set(seen).size).toBe(7)
    // at desc then id desc as text: the 2026-06-02 rows first, aud-7 before aud-1.
    expect(seen).toEqual(['aud-7', 'aud-5', 'aud-4', 'aud-2', 'aud-1', 'aud-6', 'aud-3'])
  })

  it('reads the newest rows of several correlation ids in one query, each capped on its own', async () => {
    if (!db.ok) return
    for (let i = 1; i <= 3; i += 1) {
      store.append({
        actor: 'a',
        action: 'kb.search',
        outcome: 'ok',
        runId: 'attempt:1',
        at: at(i),
      })
    }
    store.append({ actor: 'a', action: 'kb.read', outcome: 'ok', runId: 'attempt:2', at: at(4) })
    store.append({ actor: 'a', action: 'kb.read', outcome: 'ok', runId: 'other', at: at(5) })
    await store.flush()

    const out = await store.queryDurableForRuns(['attempt:1', 'attempt:2', 'attempt:3'], 2)
    expect(out.get('attempt:1')?.map((e) => e.at)).toEqual([at(3), at(2)])
    expect(out.get('attempt:2')?.map((e) => e.action)).toEqual(['kb.read'])
    expect(out.get('attempt:3')).toEqual([])
  })

  it('filters by backend with the same rule as backendOf', async () => {
    if (!db.ok) return
    const inputs = [
      { action: 'erpnext.relay.advance' },
      { action: 'run', target: 'GitLab:mr/42' },
      { action: 'run', target: 'plain' },
      { action: '.odd', target: 'x/y' },
    ]
    for (const i of inputs) store.append({ actor: 'a', outcome: 'ok', ...i })
    for (const backend of ['erpnext', 'gitlab', 'core', 'x']) {
      const rows = await store.find({ backend })
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.every((r) => backendOf(r) === backend)).toBe(true)
    }
  })

  it('rolls attribution and policy findings up in SQL', async () => {
    if (!db.ok) return
    const att = { agent: 'bot', prompt: 'p', skills: [] }
    store.append({ actor: 'a', action: 'mr.comment', outcome: 'ok', runId: 'r1', attribution: att })
    store.append({ actor: 'a', action: 'mr.comment', outcome: 'ok', runId: 'r1', attribution: att })
    store.append({ actor: 'a', action: 'mr.read', outcome: 'ok', runId: 'r2', attribution: att })
    store.append({ actor: 'a', action: 'x.del', outcome: 'denied' })
    store.append({ actor: 'a', action: 'x.del', outcome: 'denied' })
    const r = await store.rollup({})
    expect(r.attribution).toEqual([{ agent: 'bot', runs: 2, writes: 2 }])
    expect(r.policy).toEqual([{ outcome: 'denied', count: 2, actions: ['x.del'] }])
  })

  it('boot reads only the id sequence, not the table', async () => {
    if (!db.ok) return
    store.append({ actor: 'a', action: 'x.y', outcome: 'ok' })
    await store.flush()
    const spy = jest.spyOn(pool, 'query')
    const next = new AuditStore(pool)
    await next.onApplicationBootstrap()
    const selects = spy.mock.calls
      .map((c) => String(c[0]).toLowerCase())
      .filter((q) => q.includes('select'))
    expect(selects).toHaveLength(1)
    expect(selects[0]).toContain('max(')
    expect(next.append({ actor: 'a', action: 'x.y', outcome: 'ok' }).id).toBe('aud-2')
  })
})
