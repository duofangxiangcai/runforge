// SWP selfcheck (needs Postgres). Run from backend/ with required env/DB:
//   cd backend && set -a && . ../infra/pg.env && set +a && \
//   DB_HOST=127.0.0.1 DB_PORT=15433 npx ts-node --transpile-only src/engine/swp/swp.selfcheck.ts
// Own throw-away schema (sc_*), dropped at the end. Covers: attemptSignal table (K-276), outcome order
// and eventKeys, three-valued rules (SI-4), webhook verification (D-13.2, SI-10) and dedupe /
// high-water (T6), the outcome high-water never passing a deferred outcome (fix-4), and the slot of
// an ended Run living until its Effects settle (fix-1).
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import type { Pool } from 'pg'
import { WebhookVerifier } from '../../edges/ext/drain/webhook-verifier'
import '../../edges/ext/drain/drain.schema'
import { makeFactBag, type PluginHost } from '../../visit/ph'
import type { MoveRequest, MoveResult } from '../eng/eng.types'
import { applySchemas } from '../shell'
import '../shell/engine-common.schema'
import { withScratchSchema } from '../shell/scratch-schema'
import { attemptSignal, effectOutcomes, evalRuleExpr, type EffectOutcomeView } from './signals'
import { SweepService } from './sweep.service'
import type { SweepEngine } from './swp.types'
import { ingestWebhook } from './webhook-ingest'
import './swp.schema'

function pure(): void {
  const v = { entryKey: 'r/2', dispatches: true, dispatchGen: 3, dispatchedGen: 2 }
  assert.deepEqual(attemptSignal([], v), { kind: 'dispatch', eventKey: 'dispatch:r/2:3' })
  assert.deepEqual(
    attemptSignal([], { ...v, dispatchedGen: 3 }),
    { kind: 'none' },
    'same generation is never dispatched twice',
  )
  assert.deepEqual(attemptSignal([], { ...v, dispatches: false }), { kind: 'none' })
  const row = (state: string, entry_key = 'r/2') => ({
    attempt_id: 'a',
    entry_key,
    unit: null,
    state,
  })
  for (const s of ['queued', 'provisioning', 'running', 'collected', 'gating'])
    assert.equal(attemptSignal([row(s)], v).kind, 'none', s)
  const sent = { ...v, dispatchedGen: 3 }
  assert.equal(attemptSignal([row('passed'), row('passed')], sent).kind, 'completed')
  assert.equal(attemptSignal([row('failed')], sent).kind, 'none', 'failed rows are VEX-internal')
  // FIX-CORE 3: a deferred resume (gen not dispatched) is re-dispatched although the Visit has ended Attempt rows.
  assert.deepEqual(attemptSignal([row('failed')], v), {
    kind: 'dispatch',
    eventKey: 'dispatch:r/2:3',
  })
  assert.equal(attemptSignal([row('abandoned'), row('passed')], v).kind, 'dispatch')
  assert.equal(
    attemptSignal([row('running', 'r/1')], v).kind,
    'dispatch',
    'rows of an older Visit do not count',
  )

  const o = (id: number): EffectOutcomeView => ({
    id,
    outbox_id: 7,
    run_id: 'x',
    outcome: 'applied',
    failure_reason: null,
    needs_rebase: false,
    last_error: null,
    evidence: null,
    try: 1,
  })
  const moves = effectOutcomes([o(12), o(3), o(10)], 'member')
  assert.deepEqual(
    moves.map((m) => m.eventKey),
    ['outcome:3', 'outcome:10', 'outcome:12'],
    'id order, one key per row',
  )
  assert.ok(
    moves.every((m) => m.runId === 'member'),
    'plan rows reach the member Run',
  )

  // A failed fact makes a rule unknown; `not` over unknown must not turn true (SI-4).
  const ph = {
    evalRule: (id: string) =>
      id.endsWith('/fails')
        ? { kind: 'failed' as const, fact: 'core.run@1', reason: { element: 'x', name: 'y' } }
        : { kind: 'value' as const, value: true },
  } as unknown as Pick<PluginHost, 'evalRule'>
  const bag = makeFactBag([])
  assert.equal(evalRuleExpr(ph, { not: { plugin: 'pkd/rule/fails' } }, bag), false)
  assert.equal(
    evalRuleExpr(ph, { any: [{ plugin: 'pkd/rule/fails' }, { plugin: 'pkd/rule/ok' }] }, bag),
    true,
  )
  assert.equal(
    evalRuleExpr(ph, { all: [{ plugin: 'pkd/rule/fails' }, { plugin: 'pkd/rule/ok' }] }, bag),
    false,
  )
}

function verifier(): WebhookVerifier {
  const secrets: Record<string, string> = { gitlab: 'gl-secret-0123', erpnext: 'erp-secret-0123' }
  const v = new WebhookVerifier((s) => secrets[s])
  const body = Buffer.from('{"a":1}')
  assert.deepEqual(v.verify('gitlab', { 'x-gitlab-token': 'wrong-secret00' }, body), {
    ok: false,
    reason: 'mismatch',
  })
  assert.deepEqual(v.verify('gitlab', {}, body), { ok: false, reason: 'missing' })
  assert.deepEqual(
    v.verify('jira', { 'x-hub-signature': 'sha256=00' }, body),
    { ok: false, reason: 'missing' },
    'unset secret denies',
  )
  const ok = v.verify(
    'gitlab',
    { 'x-gitlab-token': 'gl-secret-0123', 'x-gitlab-event-uuid': 'u1', 'idempotency-key': 'k1' },
    body,
  )
  assert.deepEqual(ok, { ok: true, dedupeKey: 'k1' }, 'Idempotency-Key wins over the event UUID')
  const sig = createHmac('sha256', 'erp-secret-0123').update(body).digest('base64')
  assert.equal(v.verify('erpnext', { 'x-frappe-webhook-signature': sig }, body).ok, true)
  assert.equal(
    v.verify('erpnext', { 'x-frappe-webhook-signature': sig }, Buffer.from('{"a":2}')).ok,
    false,
    'HMAC over the exact bytes',
  )
  return v
}

async function insertRun(
  pool: Pool,
  repo: string,
  state: 'active' | 'done' = 'active',
): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `insert into run (ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key, visit_seq,
                      state, visit_stage, version, created_by, schema_version, terminal_kind)
     values ('T-' || gen_random_uuid(), true, $1, 'wf', 1, 's', 'e1', 1, $2, 'working', 1, 'sc', 1, $3) returning id`,
    [repo, state, state === 'done' ? 'success' : null],
  )
  return rows[0].id
}

async function webhooks(pool: Pool, v: WebhookVerifier): Promise<void> {
  const runId = await insertRun(pool, 'grp/app')
  await pool.query(
    `insert into sweep_slot (slot_key, run_id, next_due_at) values ($1, $2, now() + interval '1 hour')`,
    [`run:${runId}`, runId],
  )
  const mr = (updated: string) =>
    Buffer.from(
      JSON.stringify({
        object_kind: 'merge_request',
        project: { path_with_namespace: 'grp/app' },
        object_attributes: { iid: 5, updated_at: updated },
      }),
    )
  const count = async () =>
    (await pool.query<{ n: number }>(`select count(*)::int as n from webhook_inbox`)).rows[0].n

  assert.equal(
    (
      await ingestWebhook(
        pool,
        v,
        'gitlab',
        { 'x-gitlab-token': 'nope-nope-nope' },
        mr('2026-11-29T10:00:00Z'),
      )
    ).status,
    401,
  )
  assert.equal(await count(), 0, 'SI-10: nothing inserted without a verified token')

  const h = (key: string, uuid: string) => ({
    'x-gitlab-token': 'gl-secret-0123',
    'idempotency-key': key,
    'x-gitlab-event-uuid': uuid,
  })
  const first = await ingestWebhook(pool, v, 'gitlab', h('k-1', 'u-1'), mr('2026-11-29T10:00:00Z'))
  assert.equal(first.status, 202)
  assert.equal(
    (await pool.query(`select wake from sweep_slot where run_id = $1`, [runId])).rows[0].wake,
    true,
    'matching slot woken',
  )
  assert.equal(
    (await ingestWebhook(pool, v, 'gitlab', h('k-1', 'u-2'), mr('2026-11-29T10:00:01Z'))).status,
    200,
    'resend with a new UUID is a duplicate',
  )
  assert.equal(
    (await ingestWebhook(pool, v, 'gitlab', h('k-2', 'u-3'), mr('2026-11-29T09:59:00Z'))).status,
    200,
    'older delivery refused (high-water)',
  )
  assert.equal(await count(), 1)
  assert.equal(
    (await ingestWebhook(pool, v, 'gitlab', h('k-3', 'u-4'), mr('2026-11-29T10:05:00Z'))).status,
    202,
    'newer version accepted',
  )
  assert.equal(await count(), 2)
  assert.equal(
    (await ingestWebhook(pool, v, 'gitlab', h('k-4', 'u-5'), Buffer.from('not json'))).status,
    400,
  )
}

async function outcomes(pool: Pool): Promise<void> {
  const runId = await insertRun(pool, 'grp/ended', 'done')
  const slotKey = `run:${runId}`
  await pool.query(`insert into sweep_slot (slot_key, run_id) values ($1, $2)`, [slotKey, runId])
  const ob = async (name: string) =>
    (
      await pool.query<{ id: string }>(
        `insert into outbox (consumer, kind, subject_kind, subject_id, run_id, entry_key, effect_name, payload, on_fail, schema_version)
         values ('ext', 'effect', 'run', $1, $1, 'e1', $2, '{}', '{}', 1) returning id`,
        [runId, name],
      )
    ).rows[0].id
  const out: string[] = []
  for (const name of ['a', 'b']) {
    const id = await ob(name)
    await pool.query(
      `insert into effect_execution (id, idem_key, bound, kind, subject_kind, subject_id, entry_key, effect_name, breaker_subject, state, schema_version)
       select id, idem_key, bound, kind, subject_kind, subject_id, entry_key, effect_name, 'none', 'done', 1 from outbox where id = $1`,
      [id],
    )
    out.push(
      (
        await pool.query<{ id: string }>(
          `insert into effect_outcome (execution_id, kind, try) values ($1, 'applied', 1) returning id`,
          [id],
        )
      ).rows[0].id,
    )
  }
  const calls: MoveRequest[] = []
  let answer: MoveResult = { kind: 'recorded' }
  const engine: SweepEngine = {
    reconcile: async (m) => {
      calls.push(m)
      return m.kind === 'effectOutcome' && m.outcomeId === Number(out[0])
        ? answer
        : { kind: 'recorded' }
    },
    createRun: async () => ({ kind: 'workflowNotRegistered' }),
  }
  const s = new SweepService({
    pool,
    ph: {} as PluginHost,
    wfr: {} as never,
    engine,
    la: null,
    hlt: null,
    tickets: null,
    loops: null,
    wake: null,
  })
  const slot = async () =>
    (
      await pool.query(
        `select slot_key, run_id, wake, outcome_hw, no_progress_since from sweep_slot where slot_key = $1`,
        [slotKey],
      )
    ).rows[0]
  const hw = async () => Number((await slot())?.outcome_hw)

  answer = { kind: 'deferred', cause: { kind: 'openHold', holdId: 'h', reason: 'failure' } }
  await s.runRound(await slot(), runId, new AbortController().signal)
  assert.deepEqual(
    calls.map((c) => c.eventKey),
    [`outcome:${out[0]}`, `outcome:${out[1]}`],
    'ended Run still settles its Effects, in id order',
  )
  assert.equal(await hw(), 0, 'high-water never passes an outcome answered deferred{openHold}')

  answer = { kind: 'recorded' }
  calls.length = 0
  await s.runRound(await slot(), runId, new AbortController().signal)
  assert.equal(calls.length, 2, 're-delivered after the deferral')
  assert.equal(await hw(), Number(out[1]))
  assert.ok(await slot(), 'slot lives while outcomes are unconsumed')

  for (const [i, id] of out.entries()) {
    await pool.query(
      `insert into run_history (run_id, seq, event_key, kind, schema_version) values ($1, $2, $3, 'effectOutcome', 1)`,
      [runId, i + 1, `outcome:${id}`],
    )
  }
  calls.length = 0
  const end = await s.runRound(await slot(), runId, new AbortController().signal)
  assert.equal(calls.length, 0, 'consumed outcomes are not delivered again')
  assert.equal(end.kind, 'deleted', 'ended Run with settled Effects loses its slot')
}

// Intake: a ticket is keyed by `key` (PKD intake-tickets) and the admit Rule sees the facts it declares,
// read by their producer for the ticket's repo (default: repo-has-binding reads the runtime binding).
async function intake(pool: Pool): Promise<void> {
  const created: Array<{ ref: string; repo: string }> = []
  const asked: string[] = []
  const ph = {
    invokeSource: async (id: string, req: { params: { repo?: string } }) => {
      if (id === 'x/source/intake')
        return {
          state: 'content',
          type: 'x.ticket@1',
          value: [
            { key: 'T-1', repo: 'g/bound' },
            { key: 'T-2', repo: 'g/unbound' },
          ],
        }
      asked.push(`${id}:${req.params.repo}`)
      return req.params.repo === 'g/bound'
        ? { state: 'content', type: 'x.binding@1', value: { active: true } }
        : { state: 'absent', type: 'x.binding@1', why: 'none' }
    },
    entry: (id: string) =>
      id === 'x/rule/has-binding' ? { plugin: { manifest: { factsIn: ['x.binding@1'] } } } : null,
    producerOf: (fact: string) => (fact === 'x.binding@1' ? 'x/source/binding' : null),
    evalRule: (_id: string, bag: { get(t: string): { state: string } }) => ({
      kind: 'value',
      value: bag.get('x.binding@1').state === 'content',
    }),
  }
  const v = {
    start: {
      by: 'intake',
      intake: { source: { plugin: 'x/source/intake' }, repoFrom: 'ticket' },
      admit: [{ plugin: 'x/rule/has-binding' }],
      entry: 'e',
    },
    stations: [{ id: 'e', inputs: [] }],
  }
  const engine: SweepEngine = {
    reconcile: async () => ({ kind: 'recorded' }),
    createRun: async (r: { ticket: { ref: string }; repo: string }) => (
      created.push({ ref: r.ticket.ref, repo: r.repo }),
      { kind: 'workflowNotRegistered' }
    ),
  } as never
  const s = new SweepService({
    pool,
    ph: ph as never,
    wfr: { active: async () => v } as never,
    engine,
    la: null,
    hlt: null,
    tickets: null,
    loops: null,
    wake: null,
  })
  await s.intakeRound({ slot_key: 'intake:wf' } as never, new AbortController().signal)
  assert.deepEqual(
    asked,
    ['x/source/binding:g/bound', 'x/source/binding:g/unbound'],
    'admit facts read per ticket repo',
  )
  assert.deepEqual(
    created,
    [{ ref: 'T-1', repo: 'g/bound' }],
    'ticket keyed by `key`; unbound repo not admitted',
  )
}

async function main(): Promise<void> {
  pure()
  const v = verifier()
  await withScratchSchema(async (pool) => {
    await applySchemas(pool, ['swp.views', 'ext.drain.x'])
    await webhooks(pool, v)
    await outcomes(pool)
    await intake(pool)
  })
  console.log('swp selfcheck OK')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
