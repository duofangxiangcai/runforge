// Runnable selfcheck for the runtime shell (needs Postgres). Run from backend/ with required env/DB:
//   cd backend && set -a && . ../infra/pg.env && set +a && \
//   DB_HOST=127.0.0.1 DB_PORT=15433 npx ts-node src/engine/shell/shell.selfcheck.ts
// Works in a throw-away schema (sc_*, withScratchSchema), dropped at the end.
import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import { addSeconds, DbClock, type DbTime } from './clock'
import { DrainLoop, withTransaction } from './drain-loop'
import './engine-common.schema'
import { LoopRegistry } from './loop-registry'
import { applySchemas, registerSchema, schemaOrder } from './schema-registry'
import { notify, WakeHub } from './wake'
import { withScratchSchema } from './scratch-schema'
import { sleep } from '../../core/util/sleep'

async function registryInvariants(): Promise<void> {
  registerSchema({ name: 'sc.b', dependsOn: ['sc.a'], statements: [] })
  registerSchema({ name: 'sc.a', statements: [] })
  const order = schemaOrder(['sc.b']).map((u) => u.name)
  assert.deepEqual(order, ['sc.a', 'sc.b'], 'dependency runs first, only the closure is applied')
  assert.throws(() => registerSchema({ name: 'sc.a', statements: [] }), /registered twice/)
  registerSchema({ name: 'sc.x', dependsOn: ['sc.y'], statements: [] })
  registerSchema({ name: 'sc.y', dependsOn: ['sc.x'], statements: [] })
  assert.throws(() => schemaOrder(['sc.x']), /cycle/)
  registerSchema({ name: 'sc.orphan', dependsOn: ['sc.nope'], statements: [] })
  assert.throws(() => schemaOrder(['sc.orphan']), /unregistered "sc.nope"/)
  assert.throws(() => registerSchema({ name: 'Bad Name', statements: [] }), /must look like/)
}

async function schemaApplies(pool: Pool): Promise<void> {
  const units = ['eng', 'la', 'swp', 'ext.drain', 'cap.waiting']
  assert.deepEqual(await applySchemas(pool, units), units)
  await applySchemas(pool, units) // idempotent: second run is a no-op, never an error
  const run = await pool.query<{ id: string }>(
    `insert into run (ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key,
       visit_seq, state, visit_stage, version, created_by, schema_version)
     values ('T-1', false, 'g/r', 'wf', 1, 's', 'e1', 1, 'active', 'working', 1, 'sc', 1) returning id`,
  )
  const runId = run.rows[0].id
  const ob = `insert into outbox (consumer, kind, subject_kind, subject_id, run_id, entry_key, effect_name,
      payload, on_fail, schema_version) values ('ext','effect','run',$1,$1,'e1','post',$2,'{}',1)
    on conflict (idem_key) do nothing returning id, idem_key`
  const first = await pool.query(ob, [runId, '{}'])
  const again = await pool.query(ob, [runId, '{"other":1}'])
  assert.equal(first.rowCount, 1)
  assert.equal(again.rowCount, 0, 'same (subject, entryKey, effect, hash) is one outbox row')
  assert.equal(first.rows[0].idem_key, `run:${runId}|e1|post|`)
  await assert.rejects(pool.query('update outbox set payload = $1', ['{}']), /immutable/)
  await assert.rejects(
    pool.query(
      `insert into hold (run_id, entry_key, reason, evidence, release_target, seq, schema_version)
       values ($1, 'e1', 'failure', '{"kind":"x","station":"s"}', '{}', 1, 1)`,
      [runId],
    ),
    /check constraint/,
    'Hold evidence must say more than kind and station',
  )
}

async function clockInvariants(pool: Pool): Promise<void> {
  const clock = new DbClock(pool)
  const a = await clock.now()
  await sleep(20)
  const b = await clock.now()
  assert.ok(Date.parse(b) > Date.parse(a), 'outside a transaction: server wall time advances')
  await withTransaction(pool, async (tx) => {
    const t1 = await clock.now(tx)
    await sleep(20)
    const t2 = await clock.now(tx)
    assert.equal(t1, t2, 'inside a transaction: one transaction time')
  })
  assert.equal(addSeconds('2026-01-01T00:00:00.000Z' as DbTime, 90), '2026-01-01T00:01:30.000Z')
}

function watchdogInvariants(): void {
  let t = 0
  const reg = new LoopRegistry(() => t)
  reg.registerLoop('l', 10, true)
  t = 29_000
  assert.equal(reg.snapshot()[0].lateBy, 0, 'within 3× interval')
  t = 31_000
  assert.equal(reg.snapshot()[0].lateBy, 1_000, 'past 3× interval')
  reg.tick('l')
  assert.equal(reg.snapshot()[0].lateBy, 0)
  assert.throws(() => reg.tick('nope'), /before registerLoop/)
}

async function drainInvariants(pool: Pool): Promise<void> {
  await pool.query('create table sc_queue (id serial primary key, done_by text)')
  await pool.query('insert into sc_queue (done_by) select null from generate_series(1, 200)')
  const loops = new LoopRegistry()
  const handled: number[] = []
  const step = (who: string) => async (): Promise<number> =>
    withTransaction(pool, async (tx) => {
      const rows = await tx.query<{ id: number }>(
        'select id from sc_queue where done_by is null order by id limit 7 for update skip locked',
      )
      for (const r of rows.rows) {
        handled.push(r.id)
        await tx.query('update sc_queue set done_by = $2 where id = $1', [r.id, who])
      }
      await sleep(2)
      return rows.rowCount ?? 0
    })
  const a = new DrainLoop(
    { name: 'sc.a', intervalS: 60, liveness: true, step: step('a') },
    loops,
    null,
  )
  const b = new DrainLoop(
    { name: 'sc.b', intervalS: 60, liveness: true, step: step('b') },
    loops,
    null,
  )
  loops.registerLoop('sc.a', 60, true)
  loops.registerLoop('sc.b', 60, true)
  const [na, nb] = await Promise.all([a.tick(), b.tick()])
  assert.equal(na + nb, 200, 'two concurrent drains handle every row')
  assert.equal(new Set(handled).size, 200, 'SKIP LOCKED: no row handled twice')
  assert.ok(na > 0 && nb > 0, 'both drains took work')

  // A throwing step is retried next tick, never crashes the loop.
  let calls = 0
  const flaky = new DrainLoop(
    {
      name: 'sc.flaky',
      intervalS: 60,
      liveness: false,
      step: async () => {
        calls++
        if (calls === 1) throw new Error('boom')
        return 0
      },
    },
    loops,
    null,
  )
  loops.registerLoop('sc.flaky', 60, false)
  assert.equal(await flaky.tick(), 0)
  assert.match(flaky.lastError ?? '', /boom/)
  await flaky.tick()
  assert.equal(flaky.lastError, null)

  // NOTIFY wakes a sleeping loop long before its 60 s interval; a rolled-back NOTIFY never arrives.
  const hub = new WakeHub(pool)
  let woke = 0
  const waker = new DrainLoop(
    {
      name: 'sc.wake',
      intervalS: 60,
      liveness: true,
      wakeChannels: ['sc_wake'],
      step: async () => (woke++, 0),
    },
    loops,
    hub,
  )
  await waker.start()
  await sleep(200)
  const before = woke
  await withTransaction(pool, async (tx) => {
    await notify(tx, 'sc_wake', 'x')
    throw new Error('rollback')
  }).catch(() => undefined)
  await sleep(300)
  assert.equal(woke, before, 'rolled-back NOTIFY is never delivered')
  await withTransaction(pool, (tx) => notify(tx, 'sc_wake', 'y'))
  for (let i = 0; i < 50 && woke === before; i++) await sleep(20)
  assert.ok(woke > before, 'committed NOTIFY wakes the loop')
  await waker.stop()
  await hub.onModuleDestroy()
}

async function main(): Promise<void> {
  await registryInvariants()
  watchdogInvariants()
  await withScratchSchema(async (scoped) => {
    await schemaApplies(scoped)
    await clockInvariants(scoped)
    await drainInvariants(scoped)
  })
  console.log('shell selfcheck OK')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
