import type { Pool } from 'pg'
import { AuditStore } from '../audit/audit.store'
import { pgTestHarness } from '../testing/pg-test-harness'

// Indexes and the audit `seq` column added for the hot predicates (perf review F1 / F4). Real
// Postgres: what is pinned is catalog state and an ORDER BY result, which a fake pool cannot show.
const db = pgTestHarness({ schema: 'perf_indexes_spec' })

describe('perf indexes', () => {
  let pool: Pool
  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    pool = db.pool
  })
  afterAll(async () => {
    await db.teardown()
  })

  const indexNames = async (): Promise<string[]> => {
    const { rows } = await pool.query<{ indexname: string }>(
      `select indexname from pg_indexes where schemaname = current_schema()`,
    )
    return rows.map((r) => r.indexname)
  }

  describe('audit', () => {
    beforeEach(async () => {
      if (db.ok) await pool.query('drop table if exists audit')
    })

    it('backfills seq on a pre-existing table and creates the indexes', async () => {
      if (!db.ok) return
      // The table as deployed before this change: no seq column.
      await pool.query(
        `create table audit (id text primary key, at text not null, actor text not null,
           action text not null, target text, outcome text not null, axis text not null,
           run_id text, attribution jsonb, detail jsonb)`,
      )
      await pool.query(
        `insert into audit (id, at, actor, action, outcome, axis) values
           ('aud-9', 't1', 'a', 'x', 'ok', 'ax'), ('aud-10', 't1', 'a', 'x', 'ok', 'ax')`,
      )
      await new AuditStore(pool).onApplicationBootstrap()
      const { rows } = await pool.query(`select id, seq::int as seq from audit order by seq`)
      expect(rows).toEqual([
        { id: 'aud-9', seq: 9 },
        { id: 'aud-10', seq: 10 },
      ])
      expect(await indexNames()).toEqual(
        expect.arrayContaining(['audit_run_at_seq', 'audit_at_seq']),
      )
    })

    it('queryDurable keeps newest-first with the numeric tiebreak on an exact `at` tie', async () => {
      if (!db.ok) return
      const store = new AuditStore(pool)
      await store.onApplicationBootstrap()
      const at = '2026-10-10T00:00:00.000Z'
      for (let i = 0; i < 11; i += 1) {
        await pool.query(
          `insert into audit (id, at, actor, action, outcome, axis, run_id)
           values ($1, $2, 'a', 'x', 'ok', 'ax', 'r1')`,
          [`aud-${i + 1}`, at],
        )
      }
      const byRun = await store.queryDurable({ actions: [], runId: 'r1', limit: 3 })
      expect(byRun.map((e) => e.id)).toEqual(['aud-11', 'aud-10', 'aud-9'])
      const all = await store.queryDurable({ actions: ['x'], limit: 2 })
      expect(all.map((e) => e.id)).toEqual(['aud-11', 'aud-10'])
    })
  })
})
