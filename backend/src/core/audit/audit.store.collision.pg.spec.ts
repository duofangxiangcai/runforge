import type { Pool } from 'pg'
import { pgTestHarness } from '../testing/pg-test-harness'
import { AuditStore } from './audit.store'

// Real Postgres, deliberately: what this spec pins is the behaviour of a UNIQUE PRIMARY KEY under a
// second writer, plus the `split_part(id, '-', 2)::bigint` cast the renumber reads the high-water
// mark with. The fake pool in audit.store.postgres.spec.ts has no SQL engine and says so in its own
// comment — it cannot refuse a duplicate id, so the bug this file covers is invisible there.
//
// On CI a failed connection throws (no false green), locally with no database every test
// early-returns; the shared harness owns that posture.

const SCHEMA = 'audit_store_collision_spec'
const db = pgTestHarness({ schema: SCHEMA })

function entry(action: string) {
  return { actor: 'alice', action, target: 'thing', outcome: 'ok' as const }
}

describe('AuditStore id collision between two processes', () => {
  let pool: Pool

  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    pool = db.pool
  })

  afterAll(async () => {
    await db.teardown()
  })

  beforeEach(async () => {
    if (db.ok) await pool.query('drop table if exists audit')
  })

  // Two AuditStores over one table is exactly a two-replica deployment: each owns its own `seq`,
  // so both reach for `aud-1`. Before the renumber, the second row hit `on conflict (id) do
  // nothing` and was gone — no error, no log line, nothing to notice.
  it('keeps the second process’s row instead of letting the conflict swallow it', async () => {
    if (!db.ok) return
    const first = new AuditStore(pool)
    const second = new AuditStore(pool)
    await first.onApplicationBootstrap()
    await second.onApplicationBootstrap()

    const a = first.append(entry('relay.write'))
    await first.flush()
    const b = second.append(entry('approval.decide'))
    await second.flush()

    expect(a.id).toBe('aud-1')
    // Renumbered past what the table already held, and the caller's own entry says so — it is the
    // same object the mirror holds, so the two cannot disagree about which row this is.
    expect(b.id).toBe('aud-2')
    const rows = await pool.query('select id, action from audit order by id')
    expect(rows.rows.map((r) => r.action).sort()).toEqual(['approval.decide', 'relay.write'])
  })

  // The high-water mark is read with a numeric cast, not a text compare: at ten rows `max(id)` as
  // text answers `aud-9`, and every renumber after that would collide all over again.
  it('renumbers past ten rows rather than stopping at aud-9', async () => {
    if (!db.ok) return
    const writer = new AuditStore(pool)
    await writer.onApplicationBootstrap()
    for (let i = 0; i < 11; i += 1) writer.append(entry(`write-${i}`))
    await writer.flush()

    // A store whose counter is behind the table is exactly the replica that started before those
    // rows were written. It reaches for `aud-1` and has to climb past `aud-11`, which a text
    // compare would report as `aud-9`.
    const behind = new AuditStore(pool)
    await behind.onApplicationBootstrap()
    ;(behind as unknown as { seq: number }).seq = 0

    const late = behind.append(entry('late'))
    await behind.flush()
    expect(Number(/^aud-(\d+)$/.exec(late.id)?.[1])).toBe(12)
    const row = await pool.query('select action from audit where id = $1', [late.id])
    expect(row.rows[0]?.action).toBe('late')
  })
})
