// EXT.drain selfcheck (needs Postgres). Run from backend/ with required env/DB:
//   cd backend && set -a && . ../infra/pg.env && set +a && \
//   DB_HOST=127.0.0.1 DB_PORT=15433 npx ts-node --transpile-only src/edges/ext/drain/drain.selfcheck.ts
// Own throw-away schema (sc_*), dropped at the end. Fake Effector through a fake PH. Covers:
// staleness drops a left Visit and a cancelled Run but never an ended Run (K-229); unknown →
// confirming → read-back, never a blind rewrite (K-222); inFlight at startup → confirming; a retry
// waits until ENG consumed the previous outcome (EI-18); credential/scope refusals hold at once
// (K-226); version-mismatch is not a failure (K-224); breaker open parks without a try (P11).
import assert from 'node:assert/strict'
import '../../../engine/eng/eng.schema'
import { applySchemas } from '../../../engine/shell'
import '../../../engine/shell/engine-common.schema'
import { withScratchSchema } from '../../../engine/shell/scratch-schema'
import type { ConfirmResult, EffectResult, HostFailed } from '../../../visit/ph'
import { TICKET_PROJECTION } from '../effectors/core-effectors'
import { effectContextLoader } from '../effectors/effect-context'
import { EffectDrainer, type DrainPh } from './effect-drainer'
import './drain.schema'

const PLUGIN = 'pkd/effector/fake'
const NOTIFY_PLUGIN = 'pkd/effector/fake-notify'

type Script = { apply: Array<EffectResult | HostFailed>; confirm: ConfirmResult[] }

function fakePh(
  script: Script,
  calls: { apply: number; confirm: number; last?: { id: string; params: Record<string, unknown> } },
): DrainPh {
  const plugin = {
    manifest: { slot: 'Effector', ports: ['gitHost.write'], confirm: true },
    confirm: () => undefined,
    apply: () => undefined,
  }
  const notifyPlugin = {
    manifest: { slot: 'Effector', ports: ['notify.send'], confirm: false },
    apply: () => undefined,
  }
  return {
    entry: (id: string) =>
      id === PLUGIN || id === TICKET_PROJECTION.manifest.id
        ? ({ plugin } as never)
        : id === NOTIFY_PLUGIN
          ? ({ plugin: notifyPlugin } as never)
          : null,
    reason: (r: { name: string }) =>
      ({ persistence: r.name === 'transient' ? 'transient' : 'permanent' }) as never,
    invokeEffector: async (id: string, req: { params: Record<string, unknown> }) => {
      calls.apply++
      calls.last = { id, params: req.params }
      return script.apply.shift() ?? { kind: 'done', externalRef: 'x' }
    },
    confirmEffect: async () => {
      calls.confirm++
      return script.confirm.shift() ?? { kind: 'unreadable', detail: { message: 'no script' } }
    },
  } as unknown as DrainPh
}

async function main(): Promise<void> {
  await withScratchSchema(async (pool) => {
    await applySchemas(pool, ['ext.drain.x', 'eng.views'])
    const script: Script = { apply: [], confirm: [] }
    const calls: {
      apply: number
      confirm: number
      last?: { id: string; params: Record<string, unknown> }
    } = { apply: 0, confirm: 0 }
    let breaker: 'closed' | 'open' = 'closed'
    const d = new EffectDrainer(
      {
        pool,
        ph: fakePh(script, calls),
        wrapper: { breakerState: () => ({ state: breaker, since: '' as never }) },
        notifyPort: null,
        context: effectContextLoader(pool, null, JSON.stringify({ 'g/r': 'main' })),
        hlt: null,
        loops: null,
      },
      { tickS: 0, transientFirstS: 0 },
    )

    const run = async (state: 'active' | 'done' | 'cancelled', entry = 'e1') =>
      (
        await pool.query<{ id: string }>(
          `insert into run (ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key, visit_seq,
                            state, visit_stage, version, created_by, schema_version, terminal_kind)
           values ('T-' || gen_random_uuid(), true, 'g/r', 'wf', 1, 's', $2, 1, $1, 'working', 1, 'sc', 1, $3) returning id`,
          [state, entry, state === 'done' ? 'success' : null],
        )
      ).rows[0].id
    let seq = 0
    const effect = async (runId: string, entry: string, name: string) =>
      (
        await pool.query<{ id: string }>(
          `insert into outbox (consumer, kind, subject_kind, subject_id, run_id, entry_key, effect_name, payload, on_fail, schema_version)
           values ('ext', 'effect', 'run', $1, $1, $2, $3, $4, '{}', 1) returning id`,
          [runId, entry, name, JSON.stringify({ effector: { plugin: PLUGIN } })],
        )
      ).rows[0].id
    const exec = async (id: string) =>
      (
        await pool.query<{ state: string; tries: number; last_outcome_id: string | null }>(
          `select state, tries, last_outcome_id from effect_execution where id = $1`,
          [id],
        )
      ).rows[0]
    const outs = async (id: string) =>
      (
        await pool.query<{ id: string; kind: string; evidence: Record<string, unknown> }>(
          `select id, kind, evidence from effect_outcome where execution_id = $1 order by id`,
          [id],
        )
      ).rows
    const consume = (runId: string, outcomeId: string) =>
      pool.query(
        `insert into run_history (run_id, seq, event_key, kind, schema_version) values ($1, $2, $3, 'effectOutcome', 1)`,
        [runId, ++seq, `outcome:${outcomeId}`],
      )

    // Staleness: left Visit and cancelled Run dropped; an ended Run's Effect still runs.
    const active = await run('active', 'e2')
    const left = await effect(active, 'e1', 'left')
    const cancelledRun = await run('cancelled')
    const cancelled = await effect(cancelledRun, 'e1', 'c')
    const ended = await effect(await run('done'), 'e1', 'projection')
    await d.tick()
    assert.equal((await exec(left)).state, 'dropped')
    assert.equal((await outs(left))[0].kind, 'dropped')
    assert.equal((await exec(cancelled)).state, 'dropped')
    assert.equal((await exec(ended)).state, 'done', 'an ended Run alone is not stale')
    assert.equal(calls.apply, 1)

    // unknown → confirming (no outcome) → read-back applied → done; the write ran once.
    const r1 = await run('active')
    const e1 = await effect(r1, 'e1', 'publish')
    script.apply.push({ kind: 'unknown', detail: { message: 'timeout' } })
    script.confirm.push(
      { kind: 'unreadable', detail: { message: 'gitlab down' } },
      { kind: 'applied', externalRef: 'mr!1' },
    )
    calls.apply = 0
    await d.tick()
    const s1 = await exec(e1)
    assert.equal(s1.state, 'done')
    assert.equal(calls.apply, 1, 'never rewritten blind while the result is unknown')
    assert.equal(calls.confirm, 2, 'an unreadable read-back retries the confirm, not the write')
    const o1 = await outs(e1)
    assert.equal(o1.length, 1)
    assert.equal(o1[0].evidence.confirmedByReadBack, true)

    // Crash after the claim: inFlight at startup → confirming; notApplied → transient; the retry
    // waits until ENG consumed that outcome.
    const r2 = await run('active')
    const e2 = await effect(r2, 'e1', 'merge')
    await d.tick() // done (default script) — reset it to simulate the crash window instead
    await pool.query(`update effect_execution set state = 'inFlight', tries = 1 where id = $1`, [
      e2,
    ])
    await pool.query(`delete from effect_outcome where execution_id = $1`, [e2])
    await pool.query(`update effect_execution set last_outcome_id = null where id = $1`, [e2])
    assert.equal(await d.resumeInFlightAtStartup(), 1)
    assert.equal((await exec(e2)).state, 'confirming')
    script.confirm.push({ kind: 'notApplied' })
    calls.apply = 0
    await d.tick()
    let s2 = await exec(e2)
    assert.equal(s2.state, 'pending')
    assert.equal((await outs(e2)).at(-1)?.kind, 'transient')
    await d.tick()
    assert.equal(calls.apply, 0, 'no new try before ENG consumed the transient outcome')
    await consume(r2, s2.last_outcome_id!)
    await d.tick()
    s2 = await exec(e2)
    assert.equal(calls.apply, 1)
    assert.equal(s2.state, 'done')
    assert.equal(s2.tries, 2, 'one execution row, retried in place')

    // FIX-CORE 8k: an inFlight row past its lease (claimer gone, no restart) is reclaimed like at startup: the next tick
    // reads it back (confirming), never rewrites blind; a live inFlight row (lease not expired) is left alone.
    {
      const r3 = await run('active')
      const e3 = await effect(r3, 'e1', 'merge')
      await d.tick()
      const s3 = await exec(e3)
      if (s3.last_outcome_id) await consume(r3, s3.last_outcome_id) // ENG counted the earlier try
      await pool.query(
        `update effect_execution set state = 'inFlight', attempt_token = gen_random_uuid(), next_attempt_at = now() + interval '1 hour' where id = $1`,
        [e3],
      )
      await d.tick()
      assert.equal((await exec(e3)).state, 'inFlight', 'a live lease is not taken')
      await pool.query(
        `update effect_execution set next_attempt_at = now() - interval '1 second' where id = $1`,
        [e3],
      )
      script.confirm.push({ kind: 'applied', externalRef: 'mr!3' })
      calls.apply = 0
      await d.tick()
      await d.tick()
      assert.equal(calls.apply, 0, 'FIX-CORE 8k: expired inFlight read back, not rewritten')
      assert.equal((await exec(e3)).state, 'done')
    }

    // holdAtOnce for the standard scope refusal; version-mismatch is not a failure.
    const r3 = await run('active')
    const e3 = await effect(r3, 'e1', 'push')
    script.apply.push({
      kind: 'failed',
      reason: 'scope-refused',
      reasonRef: { element: PLUGIN, name: 'scope-refused' },
      detail: { message: 'repo outside scope' },
    } as HostFailed)
    const e4 = await effect(r3, 'e1', 'undraft')
    script.apply.push({ kind: 'expectMismatch', observed: 'sha2' })
    await d.tick()
    assert.equal((await exec(e3)).state, 'held')
    assert.equal((await outs(e3))[0].kind, 'holdAtOnce')
    assert.equal((await exec(e4)).state, 'pending')
    assert.equal((await outs(e4))[0].kind, 'mismatch')

    // Breaker open: parked, no try, no outcome.
    breaker = 'open'
    const e5 = await effect(await run('active'), 'e1', 'comment')
    calls.apply = 0
    await d.tick()
    assert.equal(calls.apply, 0)
    assert.equal((await exec(e5)).state, 'pending')
    assert.equal((await outs(e5)).length, 0)

    // Operator: resolved externally writes applied-by-operator once.
    assert.equal(await d.markResolvedExternally(e5, 'user:op', 'merged by hand'), 'ok')
    assert.equal((await outs(e5))[0].kind, 'applied-by-operator')
    assert.equal(await d.markResolvedExternally(e5, 'user:op', 'again'), 'stale')
    // ENG's ticket projection rows run through EXT's core/effector/ticket-projection with the Run
    // context merged in; a timeout is confirmed by read-back, never re-projected blind.
    breaker = 'closed'
    const rp = await run('done')
    const proj = (
      await pool.query<{ id: string }>(
        `insert into outbox (consumer, kind, subject_kind, subject_id, run_id, entry_key, effect_name, artifact_hash, payload, on_fail, schema_version)
         values ('ext', 'effect', 'run', $1, $1, 'e1', 'ticket-projection', 'p1', $2, '"ignore"', 1) returning id`,
        [rp, JSON.stringify({ projection: { ticketRef: 'HD-1', state: 'Done', round: 3 } })],
      )
    ).rows[0].id
    script.apply.push({ kind: 'unknown', detail: { message: 'timeout' } })
    script.confirm.push({ kind: 'applied', externalRef: 'ticket:HD-1:Done' })
    calls.apply = 0
    calls.confirm = 0
    await d.tick()
    assert.equal(calls.last?.id, TICKET_PROJECTION.manifest.id)
    assert.deepEqual(calls.last?.params.projection, { ticketRef: 'HD-1', state: 'Done', round: 3 })
    const runCtx = calls.last?.params.run as Record<string, unknown>
    assert.equal(runCtx.repo, 'g/r')
    assert.equal(runCtx.targetBranch, 'main', 'target branch from WORKFLOW_TARGET_REF_MAP')
    assert.ok(String(runCtx.ticket).startsWith('T-'))
    assert.equal(calls.apply, 1, 'projected once, terminal entry of an ended Run')
    assert.equal(calls.confirm, 1)
    assert.equal((await exec(proj)).state, 'done')
    assert.equal((await outs(proj))[0].evidence.confirmedByReadBack, true)

    // onHold Effect: params.hold carries the Hold question (artifact_hash = hold id).
    const rh = await run('active')
    const hold = (
      await pool.query<{ id: string }>(
        `insert into hold (run_id, entry_key, reason, evidence, release_target, seq, schema_version)
         values ($1, 'e1', 'question', $2, '{}', 1, 1) returning id`,
        [
          rh,
          JSON.stringify({
            kind: 'question',
            station: 's',
            questions: [{ id: 'q1', fingerprint: 'f', text: 'Which DB?' }],
          }),
        ],
      )
    ).rows[0].id
    await pool.query(
      `insert into outbox (consumer, kind, subject_kind, subject_id, run_id, entry_key, effect_name, artifact_hash, payload, on_fail, schema_version)
       values ('ext', 'effect', 'run', $1, $1, 'e1', 'ask', $2, $3, '{}', 1)`,
      [
        rh,
        hold,
        JSON.stringify({
          effector: { plugin: PLUGIN },
          when: { onHold: 'question' },
          params: { run: { repo: 'forged' } },
        }),
      ],
    )
    await d.tick()
    assert.deepEqual(calls.last?.params.hold, {
      id: hold,
      reason: 'question',
      question: 'Which DB?',
    })
    assert.equal(
      (calls.last?.params.run as Record<string, unknown>).repo,
      'g/r',
      'server context wins over declared params',
    )

    // A notify-only Effector needs no confirm (at least once, channel dedupe); not a contract violation.
    const rn = await run('active')
    const nId = (
      await pool.query<{ id: string }>(
        `insert into outbox (consumer, kind, subject_kind, subject_id, run_id, entry_key, effect_name, payload, on_fail, schema_version)
         values ('ext', 'effect', 'run', $1, $1, 'e1', 'tell', $2, '{}', 1) returning id`,
        [rn, JSON.stringify({ effector: { plugin: NOTIFY_PLUGIN } })],
      )
    ).rows[0].id
    await d.tick()
    assert.equal((await exec(nId)).state, 'done')

    console.log('drain selfcheck OK')
  })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
