// LA selfcheck. Run from backend/ with required env/DB: cd backend && set -a && . ./.env && set +a &&
//   npx ts-node --transpile-only src/engine/la/la.selfcheck.ts
// Everything runs in one transaction that is rolled back; only the schema units are applied for real.
import { randomUUID } from 'node:crypto'
import { strict as assert } from 'node:assert'
import { Pool } from 'pg'
import { applySchemas } from '../shell'
import { LoopAccounting, resolveCounterTable } from './loop-accounting'
import type { ChargeContext, CounterCharge } from './la.types'
import './la.schema'

async function main(): Promise<void> {
  // a throwaway schema, dropped at the end: nothing is left in the app schema
  const schema = `sc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    options: `-c search_path=${schema}`,
  })
  await pool.query(`create schema if not exists "${schema}"`)
  await applySchemas(pool, ['la.ext'])
  const la = new LoopAccounting(pool, { remindTimezone: 'Asia/Shanghai' })
  const tx = await pool.connect()
  try {
    await tx.query('begin')
    const { rows } = await tx.query<{ id: string }>(
      `insert into run (ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key,
                        visit_seq, state, visit_stage, version, created_by, schema_version)
       values ('SELFCHECK-LA', true, 'r', 'w', 1, 's-a', 'e1', 1, 'active', 'working', 1, 'selfcheck', 1)
       returning id`,
    )
    const runId = rows[0].id
    const ctx: ChargeContext = {
      runId,
      station: 's-a',
      entryKey: 'e1',
      version: 'w@1',
      counterTable: resolveCounterTable([{ event: 'downstream-sendback', chain: ['s-b', 's-a'] }]),
      hasGatingHumanGate: true,
      hasDetachedHumanGate: false,
      effectOnFail: 'escalate',
    }
    const ch = (c: Partial<CounterCharge> & Pick<CounterCharge, 'event'>): CounterCharge => ({
      per: 'unit',
      perKey: 's-a/u1',
      ...c,
    })

    // agent-failure Limit 3: third consecutive red reaches; infra class is skipped (neither counts nor resets).
    for (const n of [1, 2])
      assert.equal(
        (await la.charge(tx, [ch({ event: 'agent-failure' })], ctx)).reached,
        undefined,
        `af ${n}`,
      )
    const skipped = await la.charge(
      tx,
      [ch({ event: 'agent-failure', failureClass: 'infra' })],
      ctx,
    )
    assert.equal(skipped.rows[0].op, 'skip')
    const third = await la.charge(tx, [ch({ event: 'agent-failure' })], ctx)
    assert.deepEqual(third.reached?.target, { kind: 'hold', reason: 'decision' })
    // LI-2: preview writes nothing.
    const before = await tx.query(
      `select raw from counter where run_id = $1 and event = 'agent-failure'`,
      [runId],
    )
    await la.preview(tx, [ch({ event: 'agent-failure' })], [], ctx)
    const after = await tx.query(
      `select raw from counter where run_id = $1 and event = 'agent-failure'`,
      [runId],
    )
    assert.equal(after.rows[0].raw, before.rows[0].raw)
    // 'accepted' resets the consecutive window.
    const acc = await la.charge(tx, [], ctx, [{ cause: 'accepted' }])
    assert.ok(acc.rows.some((r) => r.op === 'reset' && r.key.event === 'agent-failure'))

    // downstream-sendback per chain Limit 2 (repeat event): two re-dos taken, the third escalates, not counted.
    const ds = ch({ event: 'downstream-sendback', per: 'chain' })
    assert.equal((await la.charge(tx, [ds], ctx)).reached, undefined)
    assert.equal((await la.charge(tx, [ds], ctx)).reached, undefined)
    const ds3 = await la.charge(tx, [ds], ctx)
    assert.equal(ds3.reached?.counter.event, 'downstream-sendback')
    assert.equal(ds3.rows[0].after, 2)
    // send-back out of the chain / re-entry keep it; entryFromOtherStation never resets a chain key.
    await la.charge(tx, [], ctx, [
      { cause: 'entryFromOtherStation' },
      { cause: 'forwardExit', from: 's-a', to: 's-b' },
    ])
    const kept = await tx.query(`select raw from counter where run_id = $1 and per = 'chain'`, [
      runId,
    ])
    assert.equal(kept.rows[0].raw, 2)
    // leaving the chain forwards resets it (LI-5).
    await la.charge(tx, [], ctx, [{ cause: 'forwardExit', from: 's-a', to: 's-c' }])
    const reset = await tx.query(`select raw from counter where run_id = $1 and per = 'chain'`, [
      runId,
    ])
    assert.equal(reset.rows[0].raw, 0)

    // escalation free 1, Limit 2: the third report reaches.
    const es = ch({ event: 'escalation' })
    assert.equal((await la.charge(tx, [es], ctx)).reached, undefined)
    assert.equal((await la.charge(tx, [es], ctx)).reached, undefined)
    assert.ok((await la.charge(tx, [es], ctx)).reached)

    // clarification: a re-asked question neither counts nor escalates (LI-5b); per run scope counts too.
    const cl = ch({ event: 'clarification', dedupeKey: 'q-1' })
    assert.equal((await la.charge(tx, [cl], ctx)).rows.filter((r) => r.op === 'inc').length, 2)
    assert.equal((await la.charge(tx, [cl], ctx)).rows[0].op, 'dedupeHit')

    // infra loop -> Hold(failure); effect-retry -> the Effect's onFail; inner-revision -> outer gate.
    const ir = ch({ event: 'infra-retry' })
    await la.charge(tx, [ir], ctx)
    assert.deepEqual((await la.charge(tx, [ir], ctx)).reached?.target, {
      kind: 'hold',
      reason: 'failure',
    })
    assert.deepEqual(la.destination('effect', ctx), { kind: 'effectOnFail', onFail: 'escalate' })
    assert.deepEqual(
      la.destination('author', { ...ctx, hasGatingHumanGate: false, hasDetachedHumanGate: true }),
      {
        kind: 'pendingItem',
      },
    )

    // Budgets (LI-6): tokens breach -> budget-kill; breached stays breached; cost exhausted for ENG.
    const scope = { kind: 'attempt' as const, attemptKey: 'a1', runId }
    await la.setBudget(tx, { scope, kind: 'tokens', limit: 100 })
    assert.equal(
      (await la.checkBudget(tx, { scope, kind: 'tokens', used: 90, estimate: 5 })).kind,
      'allow',
    )
    const br = await la.checkBudget(tx, { scope, kind: 'tokens', used: 90, estimate: 20 })
    assert.deepEqual(br, {
      kind: 'breach',
      budget: 'tokens',
      rule: 'abandonAndEscalate',
      counter: 'budget-kill',
    })
    assert.equal(
      (await la.checkBudget(tx, { scope, kind: 'tokens', used: 0, estimate: 1 })).kind,
      'breach',
    )
    const runScope = { kind: 'run' as const, runId }
    await la.setBudget(tx, { scope: runScope, kind: 'cost', limit: 2 })
    assert.equal(await la.costExhausted(tx, runId), false)
    await la.checkBudget(tx, { scope: runScope, kind: 'cost', used: 2, estimate: 1 })
    assert.equal(await la.costExhausted(tx, runId), true)
    await la.raiseCostBudget(tx, runId, 10, 'admin')
    assert.equal(await la.costExhausted(tx, runId), false)
    // FIX-CORE 2 (HAC raiseCostBudget): the raise records who raised it and the new limit; a later breach above it re-holds
    const raised = (
      await tx.query<{ limit_value: string; raised_by: string }>(
        `select limit_value, raised_by from budget_meter where scope_kind = 'run' and scope_key = $1 and kind = 'cost'`,
        [runId],
      )
    ).rows[0]
    assert.deepEqual([Number(raised.limit_value), raised.raised_by], [10, 'admin'])
    await la.checkBudget(tx, { scope: runScope, kind: 'cost', used: 10, estimate: 1 })
    assert.equal(await la.costExhausted(tx, runId), true, 'the raised limit is enforced again')
    assert.equal(
      la.durationOverrun({
        firstKillInSegment: true,
        unitBranchHasCommits: true,
        outageOverlap: true,
      }),
      'infra',
    )
    assert.equal(
      la.durationOverrun({
        firstKillInSegment: true,
        unitBranchHasCommits: true,
        outageOverlap: false,
      }),
      'continueOnce',
    )
    assert.equal(
      la.durationOverrun({
        firstKillInSegment: false,
        unitBranchHasCommits: true,
        outageOverlap: false,
      }),
      'escalate',
    )

    // Deadlines (LI-8): two Holds of one Run due the same day -> one notification; dispose never moves.
    const d1 = await la.scheduleDeadline(tx, {
      runId,
      subject: { kind: 'hold', holdId: 'h1' },
      after: '0 seconds',
      onExpire: 'remind',
      audience: ['owner'],
    })
    const d2 = await la.scheduleDeadline(tx, {
      runId,
      subject: { kind: 'hold', holdId: 'h2' },
      after: '0 seconds',
      onExpire: 'remind',
      audience: ['owner'],
    })
    assert.deepEqual(await la.fire(tx, d1), { notify: true, audience: ['owner'] })
    assert.deepEqual(await la.fire(tx, d2), { notify: false, audience: ['owner'] })
    const st = await tx.query(`select state from deadline where id = $1`, [d2])
    assert.equal(st.rows[0].state, 'suppressed')
    const d3 = await la.scheduleDeadline(tx, {
      runId: null,
      subject: { kind: 'pendingItem', id: 'p1' },
      after: '0 seconds',
      onExpire: 'dispose',
      dispose: 'dropPendingItem',
      audience: [],
    })
    assert.deepEqual(await la.fire(tx, d3), { dispose: 'dropPendingItem' })
    assert.equal(await la.cancelDeadlines(tx, { kind: 'hold', holdId: 'h1' }), 1)
    const ev = await tx.query(`select count(*)::int as n from counter_event where run_id = $1`, [
      runId,
    ])
    assert.ok(ev.rows[0].n > 0)
    console.log('LA selfcheck OK')
  } finally {
    await tx.query('rollback')
    tx.release()
    await pool.query(`drop schema if exists "${schema}" cascade`).catch(() => undefined)
    await pool.end()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
