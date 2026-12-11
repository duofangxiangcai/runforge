// Runnable selfcheck for HAC (pure admit pipeline + the DB invariants HI-1..HI-3, idempotency,
// quorum, D-02 (2)). Run from backend/ with required env/DB:
//   cd backend && set -a && . ../infra/pg.env && set +a && \
//   DB_HOST=127.0.0.1 DB_PORT=15433 npx ts-node --transpile-only src/engine/hac/hac.selfcheck.ts
// Works in a throw-away schema (sc_*), dropped at the end. ENG is a fake that honours the
// ReconcileOptions.onDecision contract (record inside the move tx).
// Invariants covered (HAC component file):
//   admit pipeline (pure): role / station / axis checks in order, refusal kinds and HTTP status mapping
//   HI-1..HI-3: every action recorded once inside the move transaction (onDecision), idempotent by request
//     id, refusals recorded; quorum; D-02 (2)
//   start probe, SAT actions, manual axis (claim / release, auto stations have none)
// Read views (the HAC read side, not an action invariant) are checked last before the manual axis.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import '../../edges/hlt/hlt.schema'
import '../../edges/sto/sto.schema'
import { applySchemas, withTransaction } from '../shell'
import '../shell/engine-common.schema'
import { withScratchSchema } from '../shell/scratch-schema'
import '../../runtime/mgw/mgw.schema'
import '../../visit/jdg/jdg.schema'
import '../../visit/vex/vex.schema'
import { admit, allowedHere, defaultRoles, type AdmitFacts } from './admit'
import type { MoveResult, ReconcileOptions, RunEnginePort } from './hac.ports'
import './hac.schema'
import {
  httpStatusOf,
  type ActionRequest,
  type ActionResponse,
  type ServerPrincipal,
} from './hac.types'
import { HacTerminals } from './hac-terminal'
import { HacViews } from './hac.views'
import { HumanActionsService } from './human-actions.service'

const who = (
  userId: string,
  roles: ServerPrincipal['accountRoles'] = ['Developer'],
  bot = false,
): ServerPrincipal => ({
  userId,
  email: `${userId}@x.test`,
  accountRoles: roles,
  bot,
  active: true,
})
const facts = (p: Partial<AdmitFacts> = {}): AdmitFacts => ({
  versionOk: true,
  versionText: 'stale',
  state: [],
  roles: null,
  policy: null,
  signersResolvable: true,
  executors: [],
  questions: null,
  openFindingRefs: [],
  boundTo: [],
  admitRule: [],
  specific: [],
  ...p,
})
const policy = {
  signers: ['accountRole:Developer'],
  quorum: 1,
  excludeExecutor: true,
  excludeBot: true,
  override: false,
}

function pureInvariants(): void {
  const req: ActionRequest = { action: 'accept', target: { run: 'r', entryKey: 'e' }, reason: ' ' }
  // fixed order: first failure decides, every failure recorded
  const r1 = admit(req, who('a'), facts({ versionOk: false }))
  assert.equal(r1.kind, 'refuse')
  if (r1.kind === 'refuse') {
    assert.equal(r1.refusal.kind, 'reasonMissing')
    assert.deepEqual(
      r1.checks.map((c) => c.kind),
      ['reasonMissing', 'staleEntryKey'],
    )
  }
  const ok = { ...req, reason: 'looks right' }
  const kindOf = (r: ReturnType<typeof admit>): string =>
    r.kind === 'refuse' ? r.refusal.kind : r.kind
  assert.equal(kindOf(admit(ok, who('a'), facts({ versionOk: false }))), 'staleEntryKey')
  assert.equal(kindOf(admit(ok, who('v', ['Viewer']), facts({ policy }))), 'notASigner')
  assert.equal(
    kindOf(admit(ok, who('a'), facts({ policy, executors: ['user:a'] }))),
    'signerIsExecutor',
  )
  assert.equal(
    kindOf(admit(ok, who('bot-1', ['Developer'], true), facts({ policy }))),
    'signerIsBot',
  )
  assert.equal(
    kindOf(admit(ok, who('bot-1', ['Developer'], true), facts())),
    'signerIsBot',
    'no policy: a bot still cannot decide',
  )
  assert.equal(
    kindOf(admit(ok, who('a'), facts({ policy, signersResolvable: false }))),
    'notASigner',
  )
  assert.equal(
    kindOf(admit(ok, who('a'), facts({ roles: { required: ['Admin'] } }))),
    'accountRole',
  )
  assert.equal(
    kindOf(
      admit(ok, who('a'), facts({ roles: { required: ['Admin'], orPrincipals: ['user:a'] } })),
    ),
    'admit',
  )
  // HI-6 answers iff question
  const resume: ActionRequest = {
    action: 'resume',
    target: { run: 'r', entryKey: 'e' },
    reason: 'x',
  }
  assert.equal(kindOf(admit(resume, who('a'), facts({ questions: ['q1'] }))), 'answerRequired')
  assert.equal(
    kindOf(admit({ ...resume, answers: { q1: 'y' } }, who('a'), facts())),
    'answerNotAllowed',
  )
  assert.equal(
    kindOf(admit({ ...resume, answers: { q9: 'y' } }, who('a'), facts({ questions: ['q1'] }))),
    'answerNotAllowed',
  )
  assert.equal(
    kindOf(
      admit({ ...resume, answers: { q1: 'y' } }, who('a'), facts({ questions: ['q1', 'q2'] })),
    ),
    'partial',
  )
  assert.equal(
    kindOf(
      admit(
        { ...resume, answers: { q1: 'y', q2: 'z' } },
        who('a'),
        facts({ questions: ['q1', 'q2'] }),
      ),
    ),
    'admit',
  )
  // check 7
  assert.equal(kindOf(admit({ ...ok, override: true }, who('a'), facts({ policy }))), 'admitRule')
  assert.equal(
    kindOf(
      admit(
        { ...ok, findingRulings: [{ findingRef: 'f9', ruling: 'valid' }] },
        who('a'),
        facts({ openFindingRefs: ['f1'] }),
      ),
    ),
    'findingUnknown',
  )
  // quorum
  assert.equal(
    kindOf(
      admit(ok, who('a'), facts({ policy, quorum: { need: 2, have: 0, alreadySigned: false } })),
    ),
    'partial',
  )
  assert.equal(
    kindOf(
      admit(ok, who('a'), facts({ policy, quorum: { need: 2, have: 1, alreadySigned: false } })),
    ),
    'admit',
  )
  assert.equal(
    kindOf(
      admit(ok, who('a'), facts({ policy, quorum: { need: 2, have: 1, alreadySigned: true } })),
    ),
    'notASigner',
  )
  // check 3
  const d = {
    policyActions: null,
    interventions: ['kill', 'stop'],
    planScopedAct: false,
    fanoutContext: false,
  }
  const acting = { state: 'held' as const, visitStage: 'acting' as const, planId: null }
  assert.equal(allowedHere('stop', acting, null, d)[0]?.kind, 'actionNotAllowedHere')
  assert.deepEqual(allowedHere('kill', acting, null, d), [])
  const working = { ...acting, visitStage: 'working' as const }
  assert.equal(allowedHere('accept', working, null, d)[0]?.kind, 'gateClosed')
  assert.equal(
    allowedHere('advance', working, null, d)[0]?.kind,
    'actionNotAllowedHere',
    'undeclared intervention',
  )
  assert.equal(
    allowedHere('accept', working, { reason: 'stopped' }, d)[0]?.kind,
    'actionNotAllowedHere',
  )
  assert.equal(
    allowedHere(
      'accept',
      { ...working, planId: 'p' },
      { reason: 'decision', gate: 'g' },
      { ...d, planScopedAct: true },
    )[0]?.kind,
    'planConflict',
  )
  assert.equal(
    allowedHere('accept', { ...working, state: 'done' }, { reason: 'decision' }, d)[0]?.kind,
    'actionNotAllowedHere',
  )
  assert.deepEqual(defaultRoles('resume', { reason: 'failure', evidence: { owner: ['user:o'] } }), {
    required: ['Admin', 'Operator'],
    orPrincipals: ['user:o'],
  })
  assert.deepEqual(defaultRoles('resume', { reason: 'limit', evidence: { budget: 'cost' } }), {
    required: ['Admin'],
  })
  // FIX-CORE 9: Hold(question) is answered by its requester or an Operator / Admin, never by anyone
  assert.deepEqual(
    defaultRoles('resume', { reason: 'question', evidence: { requester: 'user:req' } }),
    { required: ['Admin', 'Operator'], orPrincipals: ['user:req'] },
  )
  assert.deepEqual(defaultRoles('resume', { reason: 'question', evidence: {} }), {
    required: ['Admin', 'Operator'],
    orPrincipals: [],
  })
  // HTTP mapping
  const ref = (kind: string): ActionResponse => ({
    result: 'refused',
    refusalRecordId: 'x',
    kind: kind as never,
    text: '',
  })
  assert.equal(httpStatusOf(ref('casLost')), 409)
  assert.equal(httpStatusOf(ref('signerIsBot')), 403)
  assert.equal(httpStatusOf(ref('reasonMissing')), 422)
  assert.equal(httpStatusOf({ result: 'recorded', actionRecordId: 'x' }), 200)
}

// --------------------------------------------------------------------------- DB part

const humanPolicy = {
  evidence: 'inApp',
  signers: ['accountRole:Developer'],
  quorum: 2,
  excludeExecutor: true,
  excludeBot: true,
  override: false,
  detached: false,
  actions: { accept: {}, sendback: {}, comment: {} },
}
const resolved = {
  ref: { name: 'wf', version: 1 },
  ticket: { kind: 'real' },
  stations: [
    {
      id: 's1',
      owner: [],
      inputs: [],
      effects: [],
      ledgers: [],
      phases: [{ gates: [{ id: 'g1', kind: 'human', human: humanPolicy }] }],
    },
  ],
  effects: [],
  manualIntervention: {
    policy: { ...humanPolicy, quorum: 1, signers: ['accountRole:Developer', 'accountRole:Admin'] },
    fanout: 'self',
    kill: {},
    stop: {},
  },
  holdRelease: { policies: {}, targets: [], deadline: {} },
}
const fakeWfr = {
  get: async () => resolved,
  active: async () => resolved,
  hasStation: async () => true,
  list: async () => [],
}
const fakePh = { ruleFactBag: () => ({}), evalRule: () => ({ kind: 'value', value: true }) }

type Script = (
  tx: Parameters<NonNullable<ReconcileOptions['onDecision']>>[0],
) => Promise<MoveResult>
class FakeEng {
  next: { decide: boolean; then: Script } = {
    decide: true,
    then: async () => ({
      kind: 'released',
      target: { kind: 'originalVisit' },
      outbox: [],
      stage: 'working',
    }),
  }
  calls: unknown[] = []
  constructor(private readonly pool: Pool) {}
  async reconcile(
    req: { runId: string; entryKey?: string },
    opts?: ReconcileOptions,
  ): Promise<MoveResult> {
    this.calls.push(req)
    const step = this.next
    return withTransaction(this.pool, async (tx) => {
      if (step.decide && opts?.onDecision) {
        await opts.onDecision(tx, {
          runId: req.runId,
          entryKey: req.entryKey ?? '',
          kind: 'release',
          eventKey: null,
          fromStation: 's1',
          toStation: 's1',
          result: 'released',
        })
      }
      return step.then(tx)
    })
  }
}

async function dbInvariants(pool: Pool): Promise<void> {
  await applySchemas(pool, ['hac.views'])
  await applySchemas(pool, ['hac.views']) // idempotent
  const eng = new FakeEng(pool)
  const cfg = { get: (k: string) => (k === 'hac.act.syncWaitS' ? '1' : undefined) }
  const hac = new HumanActionsService(
    pool,
    fakeWfr as never,
    fakePh as never,
    { ledgerReadView: () => ({}) } as never,
    {} as never,
    cfg as never,
    new HacTerminals(),
    eng as unknown as RunEnginePort,
  )
  const { rows } = await pool.query<{ id: string }>(
    `insert into run (ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key,
       visit_seq, state, visit_stage, version, created_by, schema_version)
     values ('T-1', false, 'g/r', 'wf', 1, 's1', 'e1', 1, 'held', 'working', 7, 'sc', 1) returning id`,
  )
  const runId = rows[0].id
  const hold = await pool.query<{ id: string }>(
    `insert into hold (run_id, entry_key, reason, evidence, release_target, seq, schema_version)
     values ($1, 'e1', 'decision', '{"kind":"humanGate","station":"s1","gate":"g1","entryKey":"e1"}', '{"kind":"originalVisit"}', 1, 1)
     returning id`,
    [runId],
  )
  const holdId = hold.rows[0].id
  const accept = (reason = 'ok', entryKey = 'e1'): ActionRequest => ({
    action: 'accept',
    target: { run: runId, entryKey },
    reason,
  })
  const count = async (sql: string, p: unknown[] = []): Promise<number> =>
    Number((await pool.query(sql, p)).rows[0].n)
  const runVersion = async (): Promise<string> =>
    (await pool.query(`select version from run where id = $1`, [runId])).rows[0].version

  // HI-3 + idempotency: refusal recorded, run unchanged, replay returns the stored response once.
  const k1 = randomUUID()
  const r1 = await hac.act(accept(''), who('dev1'), k1)
  assert.equal(r1.result, 'refused')
  assert.equal(r1.result === 'refused' && r1.kind, 'reasonMissing')
  assert.deepEqual(
    await hac.act(accept(''), who('dev1'), k1),
    r1,
    'same Idempotency-Key returns the first response',
  )
  assert.equal(await count(`select count(*) n from refusal_record`), 1)
  assert.equal(await runVersion(), '7')
  assert.equal(eng.calls.length, 0, 'HI-1: nothing moves before admit')

  const stale = await hac.act(accept('ok', 'e0'), who('dev1'), randomUUID())
  assert.equal(stale.result === 'refused' && stale.kind, 'staleEntryKey')
  assert.equal(httpStatusOf(stale), 409)
  const viewer = await hac.act(accept(), who('v', ['Viewer']), randomUUID())
  assert.equal(viewer.result === 'refused' && viewer.kind, 'notASigner')
  assert.equal(httpStatusOf(viewer), 403)
  const bot = await hac.act(accept(), who('ci-bot', ['Developer'], true), randomUUID())
  assert.equal(bot.result === 'refused' && bot.kind, 'signerIsBot')

  // quorum 2: first signature is recorded (no move), a second by the same person is refused.
  const s1 = await hac.act(accept(), who('dev1'), randomUUID())
  assert.deepEqual(s1.result === 'recorded' && s1.quorum, { have: 1, need: 2 })
  assert.equal(eng.calls.length, 0)
  const again = await hac.act(accept(), who('dev1'), randomUUID())
  assert.equal(again.result === 'refused' && again.kind, 'notASigner')

  // ENG loses the CAS → casLost, no decision record.
  eng.next = { decide: false, then: async () => ({ kind: 'versionConflict' }) }
  const kCas = randomUUID()
  const cas = await hac.act(accept(), who('dev2'), kCas)
  assert.equal(cas.result === 'refused' && cas.kind, 'casLost')
  assert.equal(await count(`select count(*) n from action_record where idem_key = $1`, [kCas]), 0)

  // D-02 (2): failure after onDecision inside the move tx → record and move both rolled back; refusal recorded.
  eng.next = {
    decide: true,
    then: async () => {
      throw new Error('injected after record')
    },
  }
  const kFail = randomUUID()
  const failed = await hac.act(accept(), who('dev2'), kFail)
  assert.equal(failed.result === 'refused' && failed.kind, 'effectRefused')
  assert.equal(await count(`select count(*) n from action_record where idem_key = $1`, [kFail]), 0)
  assert.equal(await count(`select count(*) n from refusal_record where idem_key = $1`, [kFail]), 1)

  // fix-6 R2-2: deferred by an outranking Hold → deferred, refusal kind deferredByHold, no record.
  eng.next = {
    decide: false,
    then: async () => ({
      kind: 'deferred',
      cause: { kind: 'openHold', holdId, reason: 'failure' },
    }),
  }
  const kDef = randomUUID()
  const def = await hac.act(accept(), who('dev2'), kDef)
  assert.equal(def.result, 'deferred')
  assert.equal(httpStatusOf(def), 409)
  assert.equal(
    await count(
      `select count(*) n from refusal_record where idem_key = $1 and kind = 'deferredByHold'`,
      [kDef],
    ),
    1,
  )
  assert.equal(await count(`select count(*) n from action_record where idem_key = $1`, [kDef]), 0)

  // HI-2: second signer decides; the decision record is written inside the move tx with the quorum.
  eng.next = {
    decide: true,
    then: async () => ({
      kind: 'released',
      target: { kind: 'originalVisit' },
      outbox: [],
      stage: 'working',
    }),
  }
  const kOk = randomUUID()
  const ok = await hac.act(accept(), who('dev2'), kOk)
  assert.equal(ok.result, 'applied')
  const rec = await pool.query(
    `select kind, applied, quorum, hold_id, hold_since from action_record where idem_key = $1`,
    [kOk],
  )
  assert.equal(rec.rows[0].kind, 'decision')
  assert.equal(rec.rows[0].applied, true)
  assert.equal(rec.rows[0].quorum.signerRecordIds.length, 1)
  assert.equal(rec.rows[0].hold_id, holdId)
  assert.ok(rec.rows[0].hold_since, 'hold_since copied from the hold row')
  const call = eng.calls.at(-1) as { kind: string; by: { principal: string }; eventKey: string }
  assert.equal(call.kind, 'release')
  assert.equal(call.by.principal, 'user:dev2', 'HI-4: server-side principal')
  assert.equal(call.eventKey, `human:${kOk}`)
  const ar = (call as unknown as { actionRecord: Record<string, unknown> }).actionRecord
  assert.ok(
    ar && 'boundFacts' in ar && 'boundTo' in ar && ar.reason === 'ok',
    'A-5: release carries the record content (boundFacts) for act Effects',
  )

  // A repeat after a crash between commit and response: ENG says duplicate → the existing record.
  eng.next = { decide: false, then: async () => ({ kind: 'noop', why: 'duplicateEventKey' }) }
  await pool.query(`delete from action_idempotency where idem_key = $1`, [kOk])
  const replay = await hac.act(accept(), who('dev2'), kOk)
  assert.equal(
    replay.result === 'applied' && replay.actionRecordId,
    ok.result === 'applied' && ok.actionRecordId,
  )

  // Append-only records.
  await assert.rejects(pool.query(`update action_record set reason = 'x'`), /append-only/)
  await assert.rejects(pool.query(`update refusal_record set text = 'x'`), /append-only/)
  await assert.rejects(
    pool.query(`insert into action_record (person_user_id, person_account_roles, action, kind, applied, reason, schema_version)
                values ('u', '{}', 'comment', 'comment', false, '   ', 1)`),
    /check constraint/,
  )

  // Visit acting: stop refused, kill passes admit.
  await pool.query(`update hold set released_at = now() where id = $1`, [holdId])
  await pool.query(`update run set visit_stage = 'acting', state = 'active' where id = $1`, [runId])
  const stop = await hac.act(
    { action: 'stop', target: { run: runId, entryKey: 'e1' }, reason: 'halt' },
    who('dev1'),
    randomUUID(),
  )
  assert.equal(stop.result === 'refused' && stop.kind, 'actionNotAllowedHere')
  eng.next = {
    decide: true,
    then: async () => ({ kind: 'moved', toStation: 's1', entryKey: 'e2', outbox: [] }),
  }
  const kill = await hac.act(
    { action: 'kill', target: { run: runId, entryKey: 'e1' }, reason: 'abandon' },
    who('dev1'),
    randomUUID(),
  )
  assert.equal(kill.result, 'applied')

  // FIX-CORE 2: raiseCostBudget — Admin only, a cost Hold(limit) only, args.limit required; ENG gets the release
  //   with costLimit (LA raises the budget inside the move tx, before decide reads costExhausted)
  {
    const { rows: cr } = await pool.query<{ id: string }>(
      `insert into run (ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key,
         visit_seq, state, visit_stage, version, created_by, schema_version)
       values ('T-cost', false, 'g/r', 'wf', 1, 's1', 'ec', 1, 'held', 'working', 1, 'sc', 1) returning id`,
    )
    const costRun = cr[0].id
    await pool.query(
      `insert into hold (run_id, entry_key, reason, evidence, release_target, seq, schema_version)
       values ($1, 'ec', 'limit', '{"kind":"cost","budget":"cost","station":"s1","entryKey":"ec"}', '{"kind":"originalVisit"}', 1, 1)`,
      [costRun],
    )
    const raise = (args?: Record<string, unknown>): ActionRequest => ({
      action: 'raiseCostBudget',
      target: { run: costRun, entryKey: 'ec' },
      reason: 'budget approved',
      ...(args ? { args } : {}),
    })
    const dev = await hac.act(raise({ limit: 50 }), who('dev1'), randomUUID())
    assert.equal(dev.result === 'refused' && dev.kind, 'accountRole', 'FIX-CORE 2: Admin only')
    const noLimit = await hac.act(raise(), who('adm', ['Admin']), randomUUID())
    assert.equal(
      noLimit.result === 'refused' && noLimit.kind,
      'actionNotAllowedHere',
      'FIX-CORE 2: args.limit required',
    )
    const noReason = await hac.act(
      { ...raise({ limit: 50 }), reason: '' },
      who('adm', ['Admin']),
      randomUUID(),
    )
    assert.equal(noReason.result === 'refused' && noReason.kind, 'reasonMissing')
    eng.calls.length = 0
    eng.next = {
      decide: true,
      then: async () => ({
        kind: 'released',
        target: { kind: 'originalVisit' },
        outbox: [],
        stage: 'working',
      }),
    }
    const ok = await hac.act(raise({ limit: 50 }), who('adm', ['Admin']), randomUUID())
    assert.equal(ok.result, 'applied', JSON.stringify(ok))
    const mv = eng.calls[0] as { kind: string; costLimit?: number; by: { principal: string } }
    assert.deepEqual(
      [mv.kind, mv.costLimit, mv.by.principal],
      ['release', 50, 'user:adm'],
      'FIX-CORE 2: release carries costLimit',
    )
    assert.equal(
      await count(
        `select count(*) n from action_record where run_id = $1 and action = 'raiseCostBudget' and applied`,
        [costRun],
      ),
      1,
    )
    // a non-cost Hold refuses it
    await pool.query(
      `update hold set evidence = '{"kind":"counter","counter":{"event":"agent-failure","perKey":"u","value":3,"limit":3},"station":"s1","entryKey":"ec"}' where run_id = $1`,
      [costRun],
    )
    const notCost = await hac.act(raise({ limit: 50 }), who('adm', ['Admin']), randomUUID())
    assert.equal(notCost.result === 'refused' && notCost.kind, 'actionNotAllowedHere')
  }

  // FIX-CORE 9: operator.reversePseudonym — Admin only, reason required; the original is in the response only, never
  //   in the action record or the idempotency replay
  {
    const reversals: Array<{ actor: string; reason: string }> = []
    const hac2 = new HumanActionsService(
      pool,
      fakeWfr as never,
      fakePh as never,
      { ledgerReadView: () => ({}) } as never,
      {} as never,
      cfg as never,
      new HacTerminals(),
      eng as unknown as RunEnginePort,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        reversePseudonym: async (r: { actor: string; reason: string }) => (
          reversals.push(r),
          'bob@example.org'
        ),
      } as never,
    )
    const rev = (reason: string): ActionRequest => ({
      action: 'operator.reversePseudonym',
      target: { pseudonym: { ticketId: 'T-1', pseudonym: 'P-EMAIL-1' } },
      reason,
    })
    const devR = await hac2.act(rev('need it'), who('dev1'), randomUUID())
    assert.equal(devR.result === 'refused' && devR.kind, 'accountRole')
    const noR = await hac2.act(rev(''), who('adm', ['Admin']), randomUUID())
    assert.equal(noR.result === 'refused' && noR.kind, 'reasonMissing')
    const kRev = randomUUID()
    const okR = await hac2.act(rev('GDPR request #7'), who('adm', ['Admin']), kRev)
    assert.equal(
      okR.result === 'applied' && (okR.move as { original: string }).original,
      'bob@example.org',
    )
    assert.deepEqual(reversals, [
      { ticketId: 'T-1', pseudonym: 'P-EMAIL-1', actor: 'user:adm', reason: 'GDPR request #7' },
    ])
    const stored = JSON.stringify(
      (await pool.query(`select response from action_idempotency where idem_key = $1`, [kRev]))
        .rows[0].response,
    )
    assert.ok(!stored.includes('bob@example.org'), 'PII not in the replay store')
    assert.ok(
      !JSON.stringify(
        (await pool.query(`select move_result from action_record where idem_key = $1`, [kRev]))
          .rows[0],
      ).includes('bob@example.org'),
      'PII not in the record',
    )
  }

  // Views (HI-11: no workflow_version join).
  const list = await pool.query(`select * from hac_run_list_v where run_id = $1`, [runId])
  assert.equal(list.rows[0].workflow_ref, 'wf@1')
  assert.equal(
    (await pool.query(`select * from hac_run_page_v where run_id = $1`, [runId])).rowCount,
    1,
  )
  assert.equal((await pool.query(`select * from human_sendback_view`)).rowCount, 0)
  assert.ok((await pool.query(`select * from hac_board_v`)).rowCount! >= 1)
  await pool.query(`select * from hac_pending_item_v`)
}

// Start admit pre-fetches the Input facts its admit Rules read, in probe mode, through the entry
// station's Source (PKT: toolchain start needs "this repository has no binding" as an absent fact).
async function startProbe(pool: Pool): Promise<void> {
  const FACT = 'test.binding@1'
  const SOURCE = 'test/source/binding'
  const seen: Array<Record<string, unknown>> = []
  let bound = false
  const ph = {
    entry: (id: string) =>
      id === 'test/rule/unbound'
        ? { plugin: { manifest: { factsIn: [FACT, 'core.run@1'] } } }
        : null,
    producerOf: (fact: string, sources: string[]) =>
      fact === FACT && sources.includes(SOURCE) ? SOURCE : null,
    invokeSource: async (_id: string, req: { params: Record<string, unknown> }) => {
      seen.push(req.params)
      return bound
        ? { state: 'content', type: FACT, value: { profile: 'p' } }
        : req.params.mode === 'probe'
          ? { state: 'absent', type: FACT, why: 'no-binding' }
          : { state: 'failed', type: FACT }
    },
    ruleFactBag: (rf: unknown) => rf,
    evalRule: (_id: string, bag: { inputs?: Record<string, { state: string; why?: string }> }) => {
      const f = bag.inputs?.[FACT]
      return { kind: 'value', value: f?.state === 'absent' && f.why === 'no-binding' }
    },
  }
  const v = {
    ...resolved,
    ticket: { kind: 'synthetic' },
    start: {
      admit: [{ plugin: 'test/rule/unbound' }],
      entry: 's1',
      accountRoles: ['Admin', 'Operator'],
    },
    stations: [
      {
        ...resolved.stations[0],
        inputs: [{ name: 'binding', source: { plugin: SOURCE, params: { keep: 1 } } }],
      },
    ],
  }
  const wfr = { ...fakeWfr, active: async () => v }
  const created: unknown[] = []
  const eng = {
    createRun: async (req: unknown, opts: ReconcileOptions) => {
      created.push(req)
      const runId = randomUUID()
      await withTransaction(pool, (tx) =>
        opts.onDecision!(tx, {
          runId,
          entryKey: 'e1',
          kind: 'createRun',
          eventKey: null,
          fromStation: '',
          toStation: 's1',
          result: 'moved',
        }),
      )
      return { kind: 'created', runId, entryKey: 'e1' }
    },
  }
  const hac = new HumanActionsService(
    pool,
    wfr as never,
    ph as never,
    { ledgerReadView: () => ({}) } as never,
    {} as never,
    { get: () => undefined } as never,
    new HacTerminals(),
    eng as unknown as RunEnginePort,
  )
  const start = (): ActionRequest => ({
    action: 'start',
    target: { start: { workflow: 'wf', repo: 'g/new' } },
    reason: 'onboard repo',
  })
  const ok = await hac.act(start(), who('op', ['Operator']), randomUUID())
  assert.equal(ok.result, 'applied', JSON.stringify(ok))
  assert.deepEqual(
    seen[0],
    { keep: 1, mode: 'probe', repo: 'g/new' },
    'probe mode + declared params + target repo',
  )
  assert.equal(created.length, 1)
  const rec = await pool.query(`select kind, applied, station from action_record where id = $1`, [
    ok.result === 'applied' && ok.actionRecordId,
  ])
  assert.equal(rec.rows[0].station, 's1')

  bound = true
  const refused = await hac.act(start(), who('op', ['Operator']), randomUUID())
  assert.equal(
    refused.result === 'refused' && refused.kind,
    'admitRule',
    'a bound repository is refused',
  )
  assert.equal(created.length, 1, 'nothing created on refusal')
  const dev = await hac.act(start(), who('dev'), randomUUID())
  assert.equal(dev.result === 'refused' && dev.kind, 'accountRole')
}

// SAT kill switch and advisor decision go through /api/actions: Admin-only switch, recorded as kind switch.
async function satActions(pool: Pool): Promise<void> {
  await pool.query(`create table if not exists sat_switch (service text primary key)`)
  await pool.query(`insert into sat_switch values ('advisor') on conflict do nothing`)
  const sets: unknown[] = []
  const switches = { set: async (...a: unknown[]) => void sets.push(a) }
  let version = 3
  const advisor = {
    decide: async (_id: string, _d: string, _by: string, expect: number) =>
      expect === version ? (version++, 'ok' as const) : ('stale' as const),
  }
  const hac = new HumanActionsService(
    pool,
    fakeWfr as never,
    fakePh as never,
    { ledgerReadView: () => ({}) } as never,
    {} as never,
    { get: () => undefined } as never,
    new HacTerminals(),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    switches,
    advisor,
  )
  const sw = (on: boolean, service = 'advisor'): ActionRequest => ({
    action: on ? 'satSwitch.on' : 'satSwitch.off',
    target: { satSwitch: service },
    reason: 'incident',
  })
  const dev = await hac.act(sw(false), who('dev'), randomUUID())
  assert.equal(dev.result === 'refused' && dev.kind, 'accountRole')
  assert.equal(sets.length, 0)
  const unknown = await hac.act(sw(false, 'nope'), who('adm', ['Admin']), randomUUID())
  assert.equal(unknown.result, 'refused')
  const k = randomUUID()
  const off = await hac.act(sw(false), who('adm', ['Admin']), k)
  assert.equal(off.result, 'applied', JSON.stringify(off))
  assert.deepEqual(sets, [['advisor', false, 'user:adm', 'incident']])
  const rec = await pool.query(
    `select kind, action, ledger_ref, reason from action_record where idem_key = $1`,
    [k],
  )
  assert.equal(rec.rows[0].kind, 'switch')
  assert.equal(rec.rows[0].action, 'satSwitch.off')
  assert.deepEqual(rec.rows[0].ledger_ref, { satSwitch: 'advisor' })
  const sid = randomUUID()
  const acc = await hac.act(
    { action: 'advisor.accept', target: { suggestion: sid, version: 3 }, reason: 'useful' },
    who('dev'),
    randomUUID(),
  )
  assert.equal(acc.result, 'applied')
  const staleAcc = await hac.act(
    { action: 'advisor.reject', target: { suggestion: sid, version: 3 }, reason: 'late' },
    who('dev'),
    randomUUID(),
  )
  assert.equal(staleAcc.result === 'refused' && staleAcc.kind, 'versionConflict')
}

// BE-VIEWS: the read views over other owners' tables (Ledgers, Verdicts, Panel audit, Journal,
// transcript, spend per Attempt) and the open Hold's boundTo as the Run page shows it, which must be
// exactly what check 8 then accepts.
async function readViews(pool: Pool): Promise<void> {
  await applySchemas(pool, ['hac.views', 'ext.drain', 'jdg', 'vex', 'mgw'])
  const bound = { ...humanPolicy, quorum: 1, boundTo: { station: 's1', type: 'spec' } }
  const wfr = {
    ...fakeWfr,
    get: async () => ({
      ...resolved,
      stations: [
        {
          ...resolved.stations[0],
          phases: [{ gates: [{ id: 'g2', kind: 'human', human: bound }] }],
        },
      ],
    }),
  }
  const eng = new FakeEng(pool)
  const cfg = { get: (k: string) => (k === 'hac.act.syncWaitS' ? '1' : undefined) }
  const hac = new HumanActionsService(
    pool,
    wfr as never,
    fakePh as never,
    { ledgerReadView: () => ({}) } as never,
    {} as never,
    cfg as never,
    new HacTerminals(),
    eng as unknown as RunEnginePort,
  )
  const got: string[] = []
  const views = new HacViews(
    pool,
    wfr as never,
    {
      get: async (id: string) => {
        got.push(id)
        return { kind: 'absent', why: 'lost' }
      },
    } as never,
  )
  const runId = (
    await pool.query<{ id: string }>(
      `insert into run (ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key,
       visit_seq, state, visit_stage, version, created_by, schema_version)
     values ('T-2', false, 'g/r', 'wf', 1, 's1', 'e1', 1, 'held', 'working', 1, 'sc', 1) returning id`,
    )
  ).rows[0].id
  assert.equal(await hac.shownBoundTo(runId), null, 'no open Hold → no boundTo')
  await pool.query(
    `insert into hold (run_id, entry_key, reason, evidence, release_target, seq, schema_version)
     values ($1, 'e1', 'decision', '{"kind":"humanGate","station":"s1","gate":"g2","entryKey":"e1"}', '{"kind":"originalVisit"}', 1, 1)`,
    [runId],
  )
  await pool.query(
    `insert into artifact (run_id, phase, name, class, path, sha256, size, state, station, type)
     values ($1, 'p', 'spec.md', 'deliverable', 'a/old', 'h-old', 1, 'stored', 's1', 'spec')`,
    [runId],
  )
  await pool.query(
    `insert into artifact (run_id, phase, name, class, path, sha256, size, state, station, type, created_at)
     values ($1, 'p', 'spec.md', 'deliverable', 'a/new', 'h-new', 1, 'stored', 's1', 'spec', now() + interval '1 second')`,
    [runId],
  )
  const shown = await hac.shownBoundTo(runId)
  assert.deepEqual(
    shown,
    { artifact: 'h-new' },
    'the newest stored Artifact of the bound station/type',
  )
  const decide = (args?: Record<string, unknown>): ActionRequest => ({
    action: 'accept',
    target: { run: runId, entryKey: 'e1' },
    reason: 'ok',
    ...(args ? { args } : {}),
  })
  const without = await hac.act(decide(), who('dev9'), randomUUID())
  assert.equal(
    without.result === 'refused' && without.kind,
    'boundToChanged',
    'no args.boundTo → boundToChanged',
  )
  const withShown = await hac.act(decide({ boundTo: shown }), who('dev9'), randomUUID())
  assert.equal(withShown.result, 'applied', 'what the page showed passes check 8')

  const attemptId = randomUUID()
  await pool.query(
    `insert into attempt (id, run_id, entry_key, station, phase, unit, unit_key, n, state, worker, size, declaration_snapshot, ref_kind)
     values ($1, $2, 'e1', 's1', 'p', 'u', 'u', 1, 'passed', true, 'light', '{}', 'branch')`,
    [attemptId, runId],
  )
  await pool.query(
    `insert into usage_log (purpose, run_id, attempt_id, agent_id, agent_version, tokens_in, tokens_out, cost, outcome, correlation_id)
     values ('p', $1, $2, 'a', '1', 10, 5, 0.25, 'ok', 'c'), ('p', $1, $2, 'a', '1', 1, 1, 0.5, 'ok', 'c')`,
    [runId, attemptId],
  )
  await pool.query(
    `insert into journal (run_id, seq, entry_key, attempt_id, kind, body) values ($1, 2, 'e1', $2, 'failure', '{"x":2}'), ($1, 1, 'e1', null, 'plan', '{"x":1}')`,
    [runId, attemptId],
  )
  await pool.query(
    `insert into verdict (verdict_key, run_id, gate_id, image, tree_hash, tree_scope, outcome, produced_by) values ('k1', $1, 'g-check', 'img', 't', 'whole', 'passed', $2)`,
    [runId, attemptId],
  )
  await pool.query(
    `insert into verdict_unkeyed (run_id, chain_id, gate_id, attempt_id, outcome) values ($1, 'c1', 'g2', $2, 'red')`,
    [runId, attemptId],
  )
  await pool.query(
    `insert into gate_audit (attempt_id, run_id, gate_id, event) values ($1, $2, 'g-panel', 'laneRepaired')`,
    [attemptId, runId],
  )
  await pool.query(
    `insert into panel_state (chain_id, run_id, entry_key, gate_id, lanes_run, round_no) values ('c1', $1, 'e1', 'g-panel', '{l1}', 1)`,
    [runId],
  )
  await pool.query(
    `insert into panel_lane_result (chain_id, round_no, lane, try, status) values ('c1', 1, 'l1', 1, 'verdict'), ('c1', 1, 'l1', 2, 'noVerdict')`,
  )
  await pool.query(
    `insert into ledger_entry (ledger, owner_station, key, version, state, payload, schema_version, written_by_station, run_id)
     values ('quarantine', 's1', 'k', 1, 'open', '{}', 1, 's1', $1), ('docs', 's6', 'k', 1, 'cleared', '{}', 1, 's6', null)`,
    [runId],
  )
  await pool.query(
    `insert into artifact (run_id, attempt_id, phase, name, class, path, sha256, size, state)
     values ($1, $2, 'p', 'transcript.jsonl', 'transcript', 'a/t', 'h-t', 1, 'stored') returning id`,
    [runId, attemptId],
  )

  const page = (await views.runPage(runId)) as {
    usage: Array<{ attempt_id: string; tokens_in: string; cost: string }>
  }
  assert.equal(page.usage.length, 1)
  assert.equal(page.usage[0].attempt_id, attemptId)
  assert.equal(Number(page.usage[0].tokens_in), 11)
  assert.equal(Number(page.usage[0].cost), 0.75)
  const verdicts = (await views.verdicts(runId)) as Array<{ kind: string; gate_id: string }>
  assert.deepEqual(verdicts.map((v) => v.kind).sort(), ['keyed', 'unkeyed'])
  const audit = (await views.gateAudit(attemptId)) as {
    audit: unknown[]
    panels: Array<{ chain_id: string; lanes: unknown[] }>
  }
  assert.equal(audit.audit.length, 1)
  assert.equal(audit.panels.length, 1)
  assert.equal(audit.panels[0].lanes.length, 2)
  assert.equal(await views.gateAudit(randomUUID()), null)
  const journal = (await views.journal(runId)) as Array<{ seq: string }>
  assert.deepEqual(
    journal.map((j) => Number(j.seq)),
    [1, 2],
    'Journal in order',
  )
  assert.equal(((await views.ledgers({})) as unknown[]).length, 2)
  assert.equal(
    ((await views.ledgers({ name: 'quarantine', state: 'open' })) as unknown[]).length,
    1,
  )
  assert.equal(((await views.ledgers({ station: 's6' })) as unknown[]).length, 1)
  await views.transcript(attemptId)
  assert.equal(got.length, 1, 'transcript read through STO get')
  assert.equal((await views.transcript(randomUUID())).kind, 'absent')
}

// VEX §9.12 through HAC: manual.claim / manual.done / manual.revoke reach VEX with the admitted record's id;
// the claim's env values come back once and are never stored; only a manual station, its owner or Admin.
async function manualActions(pool: Pool): Promise<void> {
  const v = {
    ...resolved,
    stations: [{ ...resolved.stations[0], mode: 'manual', owner: ['user:owner'] }],
  }
  const wfr = { ...fakeWfr, get: async () => v }
  const seen: Array<{ op: string; attemptId: string; actionRecordId: string }> = []
  let axis = 'humanAtWork'
  const vex = {
    resolveRoute: async () => ({ ok: false, refusal: { kind: 'stale' } }),
    prepareRejudge: async () => ({ ok: false, why: 'n/a' }),
    claimManual: async (r: { attemptId: string; actionRecordId: string }) => {
      seen.push({ op: 'claim', ...r })
      return axis === 'humanAtWork'
        ? {
            attemptId: r.attemptId,
            env: { SECRET_ENV: 'value-1' },
            spec: { s: 1 },
            windowUntil: '2030-01-01T00:00:00Z',
          }
        : { refused: 'not-claimable' }
    },
    manualDone: async (r: { attemptId: string; actionRecordId: string }) => (
      seen.push({ op: 'done', ...r }),
      axis === 'humanAtWork' ? ((axis = 'done'), { ok: true }) : { ok: false, why: axis }
    ),
    revokeClaim: async (r: { attemptId: string; actionRecordId: string }) => (
      seen.push({ op: 'revoke', ...r }),
      { ok: axis === 'humanAtWork', why: axis }
    ),
  }
  const hac = new HumanActionsService(
    pool,
    wfr as never,
    fakePh as never,
    { ledgerReadView: () => ({}) } as never,
    {} as never,
    { get: () => undefined } as never,
    new HacTerminals(),
    new FakeEng(pool) as unknown as RunEnginePort,
    vex as never,
  )
  const runId = (
    await pool.query<{ id: string }>(
      `insert into run (ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key,
       visit_seq, state, visit_stage, version, created_by, schema_version)
     values ('T-M', false, 'g/r', 'wf', 1, 's1', 'e1', 1, 'active', 'working', 1, 'sc', 1) returning id`,
    )
  ).rows[0].id
  const attemptId = randomUUID()
  await pool.query(
    `insert into attempt (id, run_id, entry_key, station, phase, unit, unit_key, n, state, worker, size, declaration_snapshot, ref_kind, manual_state)
     values ($1, $2, 'e1', 's1', 'p', 'p/-', '-', 1, 'running', true, 'light', '{}', 'change', 'humanAtWork')`,
    [attemptId, runId],
  )
  const act = (
    action: 'manual.claim' | 'manual.done' | 'manual.revoke',
    args: Record<string, unknown> = { attemptId },
  ): ActionRequest => ({
    action,
    target: { run: runId, entryKey: 'e1' },
    reason: 'taking it over',
    args,
  })

  const dev = await hac.act(act('manual.claim'), who('dev'), randomUUID())
  assert.equal(dev.result === 'refused' && dev.kind, 'accountRole', 'neither owner nor Admin')
  const other = await hac.act(
    act('manual.claim', { attemptId: randomUUID() }),
    who('owner'),
    randomUUID(),
  )
  assert.equal(other.result, 'refused', 'an Attempt of another Visit')
  const claim = await hac.act(act('manual.claim'), who('owner'), randomUUID())
  assert.equal(claim.result, 'applied', JSON.stringify(claim))
  if (claim.result !== 'applied') return
  assert.deepEqual(
    (claim.move as { env: Record<string, string> }).env,
    { SECRET_ENV: 'value-1' },
    'env values returned once',
  )
  assert.equal(
    seen[0].actionRecordId,
    claim.actionRecordId,
    'VEX stores the admitted record id (K-077)',
  )
  const stored = await pool.query(
    `select kind, move_result::text as m from action_record where id = $1`,
    [claim.actionRecordId],
  )
  assert.equal(stored.rows[0].kind, 'intervention')
  assert.ok(!stored.rows[0].m.includes('value-1'), 'env values never stored')
  const done = await hac.act(act('manual.done'), who('adm', ['Admin']), randomUUID())
  assert.equal(done.result, 'applied')
  assert.equal(seen.at(-1)?.op, 'done')
  assert.equal(seen.at(-1)?.actionRecordId, done.result === 'applied' && done.actionRecordId)
  const again = await hac.act(act('manual.done'), who('owner'), randomUUID())
  assert.equal(again.result, 'refused', 'done twice: VEX refuses, HAC records the refusal')
  const revoke = await hac.act(act('manual.revoke'), who('owner'), randomUUID())
  assert.equal(revoke.result, 'refused')
  const auto = new HumanActionsService(
    pool,
    fakeWfr as never,
    fakePh as never,
    { ledgerReadView: () => ({}) } as never,
    {} as never,
    { get: () => undefined } as never,
    new HacTerminals(),
    new FakeEng(pool) as unknown as RunEnginePort,
    vex as never,
  )
  const notManual = await auto.act(act('manual.claim'), who('adm', ['Admin']), randomUUID())
  assert.equal(
    notManual.result === 'refused' && notManual.kind,
    'actionNotAllowedHere',
    'an auto station has no manual axis',
  )
}

async function main(): Promise<void> {
  pureInvariants()
  await withScratchSchema(async (pool) => {
    await dbInvariants(pool)
    await startProbe(pool)
    await satActions(pool)
    await readViews(pool)
    await manualActions(pool)
  })
  console.log('hac selfcheck OK')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
