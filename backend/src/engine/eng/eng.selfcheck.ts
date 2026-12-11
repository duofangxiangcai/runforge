// ENG selfcheck: reconcile invariants, FF-26 (move-transaction order), NEW-R3-2/3/8, FF-13 (SIGKILL
// mid-move, simplified). Runs in a throw-away schema (sc_*, withScratchSchema) dropped at the end. Run from backend/ with required env/DB:
//   cd backend && set -a && . ./.env && set +a && npx ts-node --transpile-only src/engine/eng/eng.selfcheck.ts
// Invariants covered (ENG component file): createRun idempotency / stale, in-tx internal Effect + outbox in
//   FF-26 step order, effect-retry Limit -> Hold(failure), NEW-R3-2/3/8, onFail ignore, dispatchHold defer,
//   kill fan-out, FF-13 (SIGKILL mid-move commits nothing), PendingItem Deadline, hold-evidence refs, Plan relay.
// Miscellaneous (metrics text, views readable) sit at the end of scenario().
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { ArtifactStore } from '../../edges/sto/artifact.store'
import { LedgerStore } from '../../edges/sto/ledger.store'
import { PluginHost, registerPlugin } from '../../visit/ph'
import '../../visit/ph/core-plugins'
import type { EffectorPlugin, PluginId } from '../../visit/ph/sdk'
import { LoopAccounting } from '../la/loop-accounting'
import '../la/la.schema'
import { applySchemas } from '../shell'
import { selfcheckDbConfig, withScratchSchema } from '../shell/scratch-schema'
import type { ResolvedWorkflow } from '../wfr/resolved'
import '../wfr/wfr.schema'
import './eng.schema'
import type { MoveResult, RunRow } from './eng.types'
import type { LedgerWritePort } from './internal-effect'
import { STEP_ORDER } from './move-plan'
import './repeat-rules'
import { RunEngine, type WfrPort } from './run-engine'

const FAIL = { on: false }
const LEDGER_FX = 'sc-eng/effector/ledger' as PluginId
const EXT_FX = 'sc-eng/effector/ext' as PluginId

registerPlugin<EffectorPlugin>({
  manifest: {
    id: LEDGER_FX,
    slot: 'Effector',
    contractMajor: 1,
    owner: 'sc',
    describe: 'selfcheck ledger write',
    failureReasons: [],
    ports: ['ledger.write'],
    confirm: false,
    expect: false,
  },
  async apply(req, ports) {
    if (FAIL.on) return { kind: 'refused', message: 'selfcheck refusal', needsRebase: false }
    if (process.env.ENG_SC_SLOW) {
      process.stdout.write('IN_TX\n')
      await new Promise((r) => setTimeout(r, 60_000))
    }
    const w = await (ports['ledger.write'] as LedgerWritePort).write({
      ledger: 'sc-ledger',
      keyParts: { k: req.idempotencyKey.slice(-40) },
      payload: { ok: 1 },
      schemaVersion: 1,
      expect: null,
    })
    return w.outcome === 'written'
      ? { kind: 'done', externalRef: w.key }
      : { kind: 'expectMismatch', observed: String(w.current?.version ?? 'absent') }
  },
})
registerPlugin<EffectorPlugin>({
  manifest: {
    id: EXT_FX,
    slot: 'Effector',
    contractMajor: 1,
    owner: 'sc',
    describe: 'selfcheck external',
    failureReasons: [],
    ports: ['ticket.write'],
    confirm: false,
    expect: false,
  },
  async apply() {
    return { kind: 'done', externalRef: 'x' }
  },
})

const PLAN_FX = 'sc-eng/effector/plan' as PluginId
registerPlugin<EffectorPlugin>({
  manifest: {
    id: PLAN_FX,
    slot: 'Effector',
    contractMajor: 1,
    owner: 'sc',
    describe: 'selfcheck create-plan',
    failureReasons: [],
    ports: ['ledger.write'],
    confirm: false,
    expect: true,
  },
  async apply(req, ports) {
    const w = await (ports['ledger.write'] as LedgerWritePort).write({
      ledger: 'plan',
      keyParts: {},
      schemaVersion: 1,
      expect: req.expectVersion,
      payload: {
        groups: [
          { order: 1, repo: 'r1', modules: ['m1'] },
          { order: 2, repo: 'r2', modules: ['m2'], after: [1] },
        ],
      },
    })
    return w.outcome === 'written'
      ? { kind: 'done', externalRef: w.key, version: String(w.version) }
      : { kind: 'expectMismatch', observed: String(w.current?.version ?? 'absent') }
  },
})

/** Multi-repo toy: p0 (create-plan onAccept) → lead (planLead, no Visit); members start at m1 and merge at done. */
function planWorkflow(name: string): ResolvedWorkflow {
  const base = toyWorkflow(name) as unknown as Record<string, unknown>
  return {
    ...base,
    stationRoles: [
      { name: 'work', traits: {} },
      { name: 'lead', traits: { capabilities: ['planLead'] } },
      { name: 'done', traits: { terminal: 'success' } },
    ],
    stations: [
      stationOf('p0', 'work', {
        effects: [fx('mk-plan', PLAN_FX, 'onAccept', 'internal', 'escalate')],
      }),
      stationOf('lead', 'lead'),
      stationOf('m1', 'work'),
      stationOf('end', 'done'),
    ],
    start: { by: 'human', admit: [], entry: 'p0', repoBinding: 'absent' },
    signals: ['go', 'accepted', 'ended', 'plan-member-moved'].map((n) => ({
      name: n,
      emitter: 'engine',
      unmatched: n === 'plan-member-moved' ? 'record' : 'hold',
    })),
    transitions: [
      { from: 'p0', signal: 'accepted', to: 'lead', origin: 'declared' },
      { from: 'm1', signal: 'go', to: 'end', origin: 'declared' },
      { from: 'lead', signal: 'sendback', to: 'p0', origin: 'manualIntervention' },
    ],
    multiRepo: {
      createdBy: 'mk-plan',
      repoSetBy: 'mk-repos',
      memberWorkflow: 'self',
      memberEntry: 'm1',
      mergedAt: 'end',
      relay: 'providerFirst',
      onMemberHold: 'leadWaits',
      actions: {
        confirmOrder: {},
        dropGroup: {},
        closePartial: {},
        retryMember: {},
        reselectRepoSet: { target: 'p0' },
      },
    },
    stationIndex: {
      p0: {
        dispatches: true,
        visits: true,
        hasGatingHumanGate: false,
        hasDetachedHumanGate: false,
      },
      lead: {
        dispatches: false,
        visits: false,
        hasGatingHumanGate: false,
        hasDetachedHumanGate: false,
      },
      m1: {
        dispatches: true,
        visits: true,
        hasGatingHumanGate: false,
        hasDetachedHumanGate: false,
      },
      end: {
        dispatches: false,
        visits: false,
        hasGatingHumanGate: false,
        hasDetachedHumanGate: false,
        terminal: 'success',
      },
    },
  } as unknown as ResolvedWorkflow
}

const fx = (
  name: string,
  plugin: PluginId,
  when: unknown,
  target: 'internal' | 'external',
  onFail: string,
) => ({
  name,
  effector: { plugin },
  when,
  scope: 'run',
  confirm: false,
  expect: false,
  target,
  onFail: { default: onFail, byReason: {} },
})
const humanGate = {
  id: 'g-human',
  kind: 'human',
  force: 'gating',
  disclose: false,
  verdictScope: 'tree',
  onAbsent: { default: 'red', byReason: {} },
  human: {
    evidence: 'inApp',
    signers: ['accountRole:Admin'],
    quorum: 1,
    excludeExecutor: true,
    excludeBot: true,
    override: false,
    detached: false,
    actions: { accept: { act: ['act-ext'] } },
  },
}
const stationOf = (id: string, role: string, extra: Record<string, unknown> = {}) => ({
  id,
  role,
  owner: ['accountRole:Admin'],
  mode: 'auto',
  inputs: [],
  composer: { plugin: 'core/composer/all-gating' },
  phases: [
    {
      name: 'p1',
      rank: 1,
      force: 'gating',
      mode: 'stopAtFirstRed',
      safePoint: false,
      background: false,
      gates: [],
      onAbsent: { default: 'red', byReason: {} },
    },
  ],
  effects: [],
  ledgers: [],
  outcomeSignals: { accepted: 'accepted', ended: 'ended' },
  ...extra,
})

function toyWorkflow(name: string): ResolvedWorkflow {
  const a = stationOf('a', 'work', {
    phases: [
      {
        name: 'p1',
        rank: 1,
        force: 'gating',
        mode: 'stopAtFirstRed',
        safePoint: false,
        background: false,
        gates: [humanGate],
        onAbsent: { default: 'red', byReason: {} },
      },
    ],
    effects: [
      fx('led', LEDGER_FX, 'onAccept', 'internal', 'retry'),
      fx('ext', EXT_FX, 'onAccept', 'external', 'escalate'),
      fx('phase-ext', EXT_FX, { onPhase: 'p1' }, 'external', 'escalate'),
      fx('act-ext', EXT_FX, 'onAct', 'external', 'escalate'),
    ],
    ledgers: [
      {
        name: 'sc-ledger',
        key: ['k'],
        read: { plugin: 'core/source/ledger' },
        write: { plugin: LEDGER_FX },
        writers: ['a'],
        edit: humanGate.human,
      },
    ],
  })
  return {
    ref: { name, version: 1 },
    contentHash: 'sc',
    schemaVersion: 1,
    name,
    ticket: { kind: 'real' },
    start: { by: 'human', admit: [], entry: 'a', repoBinding: 'absent' },
    stationRoles: [
      { name: 'work', traits: {} },
      { name: 'done', traits: { terminal: 'success' } },
    ],
    signals: ['go', 'accepted', 'ended', 'human-advanced'].map((n) => ({
      name: n,
      emitter: 'engine',
      unmatched: 'hold',
    })),
    stations: [a, stationOf('b', 'work'), stationOf('end', 'done')],
    transitions: [
      { from: 'a', signal: 'accepted', to: 'b', origin: 'declared' },
      { from: 'b', signal: 'go', to: 'end', origin: 'declared' },
      { from: 'b', signal: 'sendback', to: 'a', origin: 'routing' },
    ],
    effects: [],
    repeats: [],
    counters: [],
    throttles: [],
    config: [],
    manualIntervention: { policy: humanGate.human, fanout: 'self' },
    holdRelease: { targets: [], policies: {}, deadline: {} },
    dispatchHold: { toggle: { accountRoles: ['Admin'] } },
    owner: ['accountRole:Admin'],
    stationIndex: {
      a: { dispatches: true, visits: true, hasGatingHumanGate: true, hasDetachedHumanGate: false },
      b: { dispatches: true, visits: true, hasGatingHumanGate: false, hasDetachedHumanGate: false },
      end: {
        dispatches: false,
        visits: false,
        hasGatingHumanGate: false,
        hasDetachedHumanGate: false,
        terminal: 'success',
      },
    },
    counterTable: {},
    plugins: {},
    agents: {},
  } as unknown as ResolvedWorkflow
}

// Artifact root: a fresh temp dir per selfcheck, handed to the FF-13 child through the env, removed at the end.
let artifactDir = process.env.ENG_SC_ARTIFACTS ?? ''

async function build(pool: Pool, name: string): Promise<RunEngine> {
  const ph = new PluginHost()
  const cat = await ph.loadCatalogue({})
  assert.deepEqual(cat.refused, [], `catalogue refused: ${JSON.stringify(cat.refused)}`)
  const load = async (): Promise<ResolvedWorkflow> => {
    const { rows } = await pool.query<{ resolved: ResolvedWorkflow }>(
      `select resolved from workflow_version where name = $1 and version = 1`,
      [name],
    )
    return rows[0].resolved
  }
  const wfr = {
    get: load,
    active: load,
    preload: async () => undefined,
    hasStation: async (_ref: unknown, s: string) => (await load()).stations.some((x) => x.id === s),
    checkPinned: async () => ({
      checked: [],
      failing: [],
      changed: [],
      uncoveredSchemaVersions: [],
    }),
  } as unknown as WfrPort
  return new RunEngine({
    pool,
    ph,
    la: new LoopAccounting(pool),
    wfr,
    ledger: new LedgerStore(pool),
    artifacts: new ArtifactStore(pool, artifactDir),
    hlt: null,
    remindTimezone: 'Asia/Shanghai',
    multiRepo: true,
  })
}

async function child(schema: string, name: string, runId: string, entryKey: string): Promise<void> {
  const pool = new Pool({ ...selfcheckDbConfig(), options: `-c search_path=${schema}` })
  const eng = await build(pool, name)
  await eng.reconcile({
    kind: 'conclude',
    runId,
    entryKey,
    eventKey: 'ff13-conclude',
    artifacts: [],
  })
  process.stdout.write('COMMITTED\n') // never reached: the parent kills us inside the transaction
}

async function main(): Promise<void> {
  if (process.argv[2] === '--child')
    return child(process.argv[3], process.argv[4], process.argv[5], process.argv[6])
  artifactDir = mkdtempSync(join(tmpdir(), 'eng-selfcheck-'))
  try {
    await withScratchSchema(scenario)
  } finally {
    rmSync(artifactDir, { recursive: true, force: true })
  }
}

async function scenario(pool: Pool, schema: string): Promise<void> {
  const name = 'sc-eng-toy'
  await applySchemas(pool, ['eng.views', 'eng.retention', 'la.ext', 'wfr'])
  await applySchemas(pool, ['eng.views']) // second boot: the view statements are re-runnable
  const v = toyWorkflow(name)
  const src = await pool.query<{ id: string }>(
    `insert into workflow_source (name, origin, body, body_hash, submitted_by, schema_version) values ($1, 'admin', '', 'sc', 'sc', 1) returning id`,
    [name],
  )
  await pool.query(
    `insert into workflow_version (name, version, source_id, state, resolved, schema_version, content_hash, plugin_fingerprints, agent_versions)
     values ($1, 1, $2, 'active', $3, 1, 'sc', '{}', '{}')`,
    [name, src.rows[0].id, JSON.stringify(v)],
  )
  const eng = await build(pool, name)
  const run = async (id: string): Promise<RunRow> =>
    (await pool.query<RunRow>(`select *, version::text as version from run where id = $1`, [id]))
      .rows[0]
  const count = async (sql: string, p: unknown[]): Promise<number> =>
    Number((await pool.query<{ n: string }>(sql, p)).rows[0].n)
  let n = 0
  const newRun = async (): Promise<{ runId: string; entryKey: string }> => {
    const c = await eng.createRun({
      workflow: name,
      ticket: { ref: `T-${++n}` },
      repo: 'r',
      by: { kind: 'human', principal: 'user:sc' },
    })
    assert.equal(c.kind, 'created')
    return c as { runId: string; entryKey: string }
  }
  const expectKind = (r: MoveResult, kind: MoveResult['kind'], msg: string) =>
    assert.equal(r.kind, kind, `${msg}: ${JSON.stringify(r)}`)
  const openHold = async (runId: string) =>
    (
      await pool.query<{ id: string; reason: string; evidence: Record<string, unknown> }>(
        `select id, reason, evidence from hold where run_id = $1 and released_at is null`,
        [runId],
      )
    ).rows[0]
  const human = { kind: 'human' as const, principal: 'user:sc', action: 'resume' }
  const extRow = async (runId: string, effect: string) =>
    Number(
      (
        await pool.query<{ id: string }>(
          `select id from outbox where run_id = $1 and effect_name = $2 order by id desc limit 1`,
          [runId, effect],
        )
      ).rows[0].id,
    )

  // ---- createRun, dispatch, idempotency
  const r1 = await newRun()
  assert.equal(r1.entryKey, `${r1.runId}/1`)
  assert.equal(
    await count(`select count(*) n from outbox where run_id = $1 and kind = 'dispatch'`, [
      r1.runId,
    ]),
    1,
  )
  const dup = await eng.createRun({
    workflow: name,
    ticket: { ref: 'T-1' },
    repo: 'r',
    by: { kind: 'human', principal: 'user:sc' },
  })
  assert.equal(dup.kind, 'activeRunExists') // K-252

  // noTransition: Hold(failure), history row WITHOUT the eventKey (EI-3)
  const nt = await eng.reconcile({
    kind: 'signal',
    runId: r1.runId,
    entryKey: r1.entryKey,
    eventKey: 'nt-1',
    signal: 'go',
    facts: { run: {}, counters: {}, config: {} },
  })
  expectKind(nt, 'noTransition', 'unmatched signal')
  assert.equal(
    await count(`select count(*) n from run_history where run_id = $1 and event_key = 'nt-1'`, [
      r1.runId,
    ]),
    0,
  )
  const stale = await eng.reconcile({
    kind: 'conclude',
    runId: r1.runId,
    entryKey: 'other/9',
    eventKey: 'st-1',
    artifacts: [],
  })
  expectKind(stale, 'staleSignal', 'stale entryKey')
  const h1 = await openHold(r1.runId)
  expectKind(
    await eng.reconcile({
      kind: 'release',
      runId: r1.runId,
      entryKey: r1.entryKey,
      eventKey: 'rel-1',
      holdId: h1.id,
      by: human,
    }),
    'released',
    'resume',
  )
  assert.equal(
    await count(`select count(*) n from outbox where run_id = $1 and kind = 'dispatch'`, [
      r1.runId,
    ]),
    2,
  ) // resume dispatch

  // ---- conclude: in-tx internal Effect + outbox, FF-26 step order
  const c1 = await eng.reconcile({
    kind: 'conclude',
    runId: r1.runId,
    entryKey: r1.entryKey,
    eventKey: 'c-1',
    artifacts: [],
  })
  expectKind(c1, 'recorded', 'conclude with external onAccept')
  const order = eng.lastTrace.map((s) => STEP_ORDER.indexOf(s))
  assert.deepEqual(
    order,
    [...order].sort((x, y) => x - y),
    `steps out of order: ${eng.lastTrace}`,
  )
  assert.ok(eng.lastTrace.indexOf('inTx') < eng.lastTrace.indexOf('outbox'))
  assert.equal(await count(`select count(*) n from ledger_entry where run_id = $1`, [r1.runId]), 1) // written in the move
  let row = await run(r1.runId)
  assert.equal(row.visit_stage, 'effecting')
  assert.equal(row.pending_effects.length, 1)
  expectKind(
    await eng.reconcile({
      kind: 'conclude',
      runId: r1.runId,
      entryKey: r1.entryKey,
      eventKey: 'c-1',
      artifacts: [],
    }),
    'noop',
    'duplicate eventKey',
  )

  const extPayload = (
    await pool.query<{ payload: { params: { run: { repo: string; ticket: string } } } }>(
      `select payload from outbox where run_id = $1 and effect_name = 'ext'`,
      [r1.runId],
    )
  ).rows[0].payload
  assert.deepEqual(
    [extPayload.params.run.repo, extPayload.params.run.ticket],
    ['r', 'T-1'],
    'params.run in the Effect payload',
  )
  // ---- effect-retry: two transients counted, the third reaches the Limit -> Hold(failure){effect}, outbox_cancelled
  const ext1 = await extRow(r1.runId, 'ext')
  for (let i = 1; i <= 2; i++) {
    expectKind(
      await eng.reconcile({
        kind: 'effectOutcome',
        runId: r1.runId,
        eventKey: `o-${i}`,
        outboxId: ext1,
        outcome: 'transient',
        try: i,
      }),
      'counted',
      'transient',
    )
  }
  expectKind(
    await eng.reconcile({
      kind: 'effectOutcome',
      runId: r1.runId,
      eventKey: 'o-3',
      outboxId: ext1,
      outcome: 'transient',
      try: 3,
    }),
    'held',
    'effect-retry Limit',
  )
  assert.equal(
    await count(`select count(*) n from outbox_cancelled where outbox_id = $1`, [ext1]),
    1,
  )
  // a VEX Hold(failure) supersedes it (rank 3 >= 3); its resume reopens the superseded Effect (EI-20)
  const sup = await eng.reconcile({
    kind: 'hold',
    runId: r1.runId,
    entryKey: r1.entryKey,
    eventKey: 'vh-1',
    reason: 'failure',
    evidence: {
      kind: 'failure',
      error: { element: 'core/visit', failureReason: 'core/visit:env', raw: 'x' },
    },
  })
  expectKind(sup, 'held', 'supersede')
  const h2 = await openHold(r1.runId)
  assert.equal(
    (h2.evidence.superseded as Array<{ evidence: { effect: { outboxId: number } } }>)[0].evidence
      .effect.outboxId,
    ext1,
  )
  expectKind(
    await eng.reconcile({
      kind: 'release',
      runId: r1.runId,
      entryKey: r1.entryKey,
      eventKey: 'rel-2',
      holdId: h2.id,
      by: human,
    }),
    'released',
    'resume superseding',
  )
  assert.equal(await count(`select count(*) n from outbox_resumed where outbox_id = $1`, [ext1]), 1)
  const mv = await eng.reconcile({
    kind: 'effectOutcome',
    runId: r1.runId,
    eventKey: 'o-4',
    outboxId: ext1,
    outcome: 'applied',
    try: 4,
  })
  expectKind(mv, 'moved', 'applied empties pending_effects and routes')
  row = await run(r1.runId)
  assert.equal(row.station, 'b')
  assert.equal(row.pending_effects.length, 0)

  // ---- NEW-R3-2: rejudge also reopens the superseded Effect and the Hold's own Effect
  const r2 = await newRun()
  await eng.reconcile({
    kind: 'conclude',
    runId: r2.runId,
    entryKey: r2.entryKey,
    eventKey: 'c',
    artifacts: [],
  })
  const ext2 = await extRow(r2.runId, 'ext')
  for (let i = 1; i <= 3; i++)
    await eng.reconcile({
      kind: 'effectOutcome',
      runId: r2.runId,
      eventKey: `o-${i}`,
      outboxId: ext2,
      outcome: 'transient',
      try: i,
    })
  await eng.reconcile({
    kind: 'hold',
    runId: r2.runId,
    entryKey: r2.entryKey,
    eventKey: 'vh',
    reason: 'failure',
    evidence: {
      kind: 'failure',
      error: { element: 'core/visit', failureReason: 'core/visit:env', raw: 'x' },
    },
  })
  const h3 = await openHold(r2.runId)
  expectKind(
    await eng.reconcile({
      kind: 'release',
      runId: r2.runId,
      entryKey: r2.entryKey,
      eventKey: 'rj',
      holdId: h3.id,
      by: { ...human, action: 'rejudge' },
      target: 'rejudge',
    }),
    'released',
    'rejudge',
  )
  assert.equal(
    await count(`select count(*) n from outbox_resumed where outbox_id = $1`, [ext2]),
    1,
    'NEW-R3-2',
  )
  assert.equal(
    await count(`select count(*) n from outbox where run_id = $1 and kind = 'rejudge'`, [r2.runId]),
    1,
  )

  // ---- NEW-R3-3: a refused Effect is never reopened by a superseding Hold's release
  const r3 = await newRun()
  await eng.reconcile({
    kind: 'conclude',
    runId: r3.runId,
    entryKey: r3.entryKey,
    eventKey: 'c',
    artifacts: [],
  })
  const ext3 = await extRow(r3.runId, 'ext')
  expectKind(
    await eng.reconcile({
      kind: 'effectOutcome',
      runId: r3.runId,
      eventKey: 'o-1',
      outboxId: ext3,
      outcome: 'refused',
      lastError: 'no',
      try: 1,
    }),
    'held',
    'refused -> gate Hold(decision)',
  )
  assert.equal((await openHold(r3.runId)).reason, 'decision')
  await eng.reconcile({
    kind: 'hold',
    runId: r3.runId,
    entryKey: r3.entryKey,
    eventKey: 'vh',
    reason: 'failure',
    evidence: {
      kind: 'failure',
      error: { element: 'core/visit', failureReason: 'core/visit:env', raw: 'x' },
    },
  })
  const h4 = await openHold(r3.runId)
  await eng.reconcile({
    kind: 'release',
    runId: r3.runId,
    entryKey: r3.entryKey,
    eventKey: 'rel',
    holdId: h4.id,
    by: human,
  })
  assert.equal(
    await count(`select count(*) n from outbox_resumed where outbox_id = $1`, [ext3]),
    0,
    'NEW-R3-3',
  )

  // ---- an Effect with onFail ignore (ticket projection, notify): a refusal is ignored, no Hold (EXT §4.4)
  {
    const iname = 'sc-eng-ignore'
    const iv = toyWorkflow(iname) as unknown as {
      stations: Array<{ effects: Array<{ name: string; onFail: { default: string } }> }>
    }
    for (const e of iv.stations[0].effects) if (e.name === 'ext') e.onFail.default = 'ignore'
    const isrc = await pool.query<{ id: string }>(
      `insert into workflow_source (name, origin, body, body_hash, submitted_by, schema_version) values ($1, 'admin', '', 'sc', 'sc', 1) returning id`,
      [iname],
    )
    await pool.query(
      `insert into workflow_version (name, version, source_id, state, resolved, schema_version, content_hash, plugin_fingerprints, agent_versions)
       values ($1, 1, $2, 'active', $3, 1, 'sc', '{}', '{}')`,
      [iname, isrc.rows[0].id, JSON.stringify(iv)],
    )
    const ieng = await build(pool, iname)
    const c = (await ieng.createRun({
      workflow: iname,
      ticket: { ref: 'T-ign' },
      repo: 'r',
      by: { kind: 'human', principal: 'user:sc' },
    })) as { runId: string; entryKey: string }
    await ieng.reconcile({
      kind: 'conclude',
      runId: c.runId,
      entryKey: c.entryKey,
      eventKey: 'c',
      artifacts: [],
    })
    const ig = await ieng.reconcile({
      kind: 'effectOutcome',
      runId: c.runId,
      eventKey: 'o-1',
      outboxId: await extRow(c.runId, 'ext'),
      outcome: 'refused',
      lastError: 'status must be one of …',
      try: 1,
    })
    assert.notEqual(ig.kind, 'held', `refused ignore-Effect does not hold: ${JSON.stringify(ig)}`)
    assert.equal(
      await count(`select count(*) n from hold where run_id = $1 and released_at is null`, [
        c.runId,
      ]),
      0,
    )
    const hist = await pool.query(
      `select payload from run_history where run_id = $1 order by id desc limit 1`,
      [c.runId],
    )
    const ignored = hist.rows[0]?.payload.ignoredEffect
    assert.ok(
      ignored,
      `the move's history keeps the ignored failure: ${JSON.stringify(hist.rows[0])}`,
    )
    assert.equal(ignored.effect, 'ext')
    assert.match(
      String(ignored.error),
      /status must be one of/,
      'the error stays visible, never "applied"',
    )
  }

  // ---- NEW-R3-8: a gate accept with external acts keeps the onPhase key still out (+= act keys)
  const r4 = await newRun()
  await eng.reconcile({
    kind: 'phasePassed',
    runId: r4.runId,
    entryKey: r4.entryKey,
    eventKey: 'pp',
    phase: 'p1',
  })
  const phaseKey = (await run(r4.runId)).pending_effects[0]
  assert.ok(phaseKey.includes('phase-ext'))
  await eng.reconcile({
    kind: 'hold',
    runId: r4.runId,
    entryKey: r4.entryKey,
    eventKey: 'gh',
    reason: 'decision',
    evidence: { kind: 'humanGate', gate: 'g-human' },
  })
  const h5 = await openHold(r4.runId)
  const acc = await eng.reconcile({
    kind: 'release',
    runId: r4.runId,
    entryKey: r4.entryKey,
    eventKey: 'acc',
    holdId: h5.id,
    by: { ...human, action: 'accept' },
    actionRecordId: 'ar-1',
  })
  expectKind(acc, 'released', 'gate accept')
  row = await run(r4.runId)
  assert.equal(row.visit_stage, 'acting')
  assert.equal(row.pending_effects.length, 2, 'NEW-R3-8')
  assert.ok(row.pending_effects.includes(phaseKey))
  const actRow = (
    await pool.query<{ act: { gate: string } }>(
      `select act from outbox where run_id = $1 and effect_name = 'act-ext'`,
      [r4.runId],
    )
  ).rows[0]
  assert.equal(actRow.act.gate, 'g-human')
  // Hold(stopped) refused while Effects are out (fix-4)
  expectKind(
    await eng.reconcile({
      kind: 'human',
      runId: r4.runId,
      entryKey: r4.entryKey,
      eventKey: 'stop',
      action: 'stop',
      principal: 'user:sc',
    }),
    'refused',
    'stop in acting',
  )
  // FIX-CORE 7: the act lands first, the onPhase Effect last — the resume still carries the accept's gate
  expectKind(
    await eng.reconcile({
      kind: 'effectOutcome',
      runId: r4.runId,
      eventKey: 'oa',
      outboxId: await extRow(r4.runId, 'act-ext'),
      outcome: 'applied',
      try: 1,
    }),
    'recorded',
    'act applied',
  )
  expectKind(
    await eng.reconcile({
      kind: 'effectOutcome',
      runId: r4.runId,
      eventKey: 'op',
      outboxId: await extRow(r4.runId, 'phase-ext'),
      outcome: 'applied',
      try: 1,
    }),
    'recorded',
    'onPhase applied last',
  )
  row = await run(r4.runId)
  assert.equal(row.visit_stage, 'working')
  const resumed = (
    await pool.query<{ payload: { mode: string; decision: { gateId: string; outcome: string } } }>(
      `select payload from outbox where run_id = $1 and kind = 'dispatch' order by id desc limit 1`,
      [r4.runId],
    )
  ).rows[0].payload
  assert.equal(resumed.mode, 'resume')
  assert.deepEqual(
    [resumed.decision.gateId, resumed.decision.outcome],
    ['g-human', 'accepted'],
    'FIX-CORE 7: never gate ""',
  )

  // ---- FIX-CORE 1: a Level-4 question's answers ride the resume dispatch (VEX marks clarification_log answered)
  {
    const rq = await newRun()
    const fp = 'q1:sc-question'
    await eng.reconcile({
      kind: 'hold',
      runId: rq.runId,
      entryKey: rq.entryKey,
      eventKey: 'qh',
      reason: 'question',
      evidence: { kind: 'question', questions: [{ id: fp, fingerprint: fp, text: 'which?' }] },
    })
    const hq = await openHold(rq.runId)
    assert.equal(hq.reason, 'question')
    expectKind(
      await eng.reconcile({
        kind: 'release',
        runId: rq.runId,
        entryKey: rq.entryKey,
        eventKey: 'qa',
        holdId: hq.id,
        by: human,
        answers: { [fp]: 'this one' },
      }),
      'released',
      'answered',
    )
    const qp = (
      await pool.query<{ payload: { mode: string; answers?: Record<string, string> } }>(
        `select payload from outbox where run_id = $1 and kind = 'dispatch' order by id desc limit 1`,
        [rq.runId],
      )
    ).rows[0].payload
    assert.equal(qp.mode, 'resume')
    assert.deepEqual(qp.answers, { [fp]: 'this one' }, 'FIX-CORE 1: answers in the ResumePayload')

    // ---- FIX-CORE 3: a resume deferred by dispatchHold keeps mode + answers; the later dispatch move re-sends them
    await eng.reconcile({
      kind: 'hold',
      runId: rq.runId,
      entryKey: rq.entryKey,
      eventKey: 'qh2',
      reason: 'question',
      evidence: { kind: 'question', questions: [{ id: fp, fingerprint: fp, text: 'which?' }] },
    })
    const hq2 = await openHold(rq.runId)
    await eng.setDispatchHold({
      workflow: name,
      on: true,
      reason: 'maintenance',
      principal: 'user:sc',
    })
    const nDispatch = await count(
      `select count(*) n from outbox where run_id = $1 and kind = 'dispatch'`,
      [rq.runId],
    )
    expectKind(
      await eng.reconcile({
        kind: 'release',
        runId: rq.runId,
        entryKey: rq.entryKey,
        eventKey: 'qa2',
        holdId: hq2.id,
        by: human,
        answers: { [fp]: 'that one' },
      }),
      'released',
      'released under dispatchHold',
    )
    assert.equal(
      await count(`select count(*) n from outbox where run_id = $1 and kind = 'dispatch'`, [
        rq.runId,
      ]),
      nDispatch,
      'deferred',
    )
    const dr = (
      await pool.query<{ mode: string; extra: { answers: Record<string, string> } }>(
        `select mode, extra from dispatch_deferral where run_id = $1 and entry_key = $2`,
        [rq.runId, rq.entryKey],
      )
    ).rows[0]
    assert.equal(dr.mode, 'resume')
    const rqRow = await run(rq.runId)
    const dk2 = `dispatch:${rq.entryKey}:${rqRow.dispatch_gen}`
    expectKind(
      await eng.reconcile({
        kind: 'dispatch',
        runId: rq.runId,
        entryKey: rq.entryKey,
        eventKey: dk2,
      }),
      'deferred',
      'still on',
    )
    await eng.setDispatchHold({ workflow: name, on: false, reason: 'done', principal: 'user:sc' })
    expectKind(
      await eng.reconcile({
        kind: 'dispatch',
        runId: rq.runId,
        entryKey: rq.entryKey,
        eventKey: dk2,
      }),
      'moved',
      'deferred resume dispatched',
    )
    const dp = (
      await pool.query<{ payload: { mode: string; answers?: Record<string, string> } }>(
        `select payload from outbox where run_id = $1 and kind = 'dispatch' order by id desc limit 1`,
        [rq.runId],
      )
    ).rows[0].payload
    assert.equal(dp.mode, 'resume', 'FIX-CORE 3: mode kept')
    assert.deepEqual(dp.answers, { [fp]: 'that one' }, 'FIX-CORE 3: payload kept')
  }

  // ---- FIX-CORE 2: a breached cost budget holds the resume (limit); the Admin raise inside the release lets it dispatch
  {
    const rc = await newRun()
    const la = new LoopAccounting(pool)
    await la.setBudget(pool, { scope: { kind: 'run', runId: rc.runId }, kind: 'cost', limit: 1 })
    await la.checkBudget(pool, {
      scope: { kind: 'run', runId: rc.runId },
      kind: 'cost',
      used: 1,
      estimate: 1,
    })
    await eng.reconcile({
      kind: 'hold',
      runId: rc.runId,
      entryKey: rc.entryKey,
      eventKey: 'ch',
      reason: 'failure',
      evidence: {
        kind: 'failure',
        error: { element: 'core/visit', failureReason: 'core/visit:env', raw: 'x' },
      },
    })
    const hc = await openHold(rc.runId)
    expectKind(
      await eng.reconcile({
        kind: 'release',
        runId: rc.runId,
        entryKey: rc.entryKey,
        eventKey: 'cr1',
        holdId: hc.id,
        by: human,
      }),
      'held',
      'breached cost → Hold(limit)',
    )
    const hl = await openHold(rc.runId)
    assert.deepEqual([hl.reason, (hl.evidence as { budget?: string }).budget], ['limit', 'cost'])
    const nd = await count(
      `select count(*) n from outbox where run_id = $1 and kind = 'dispatch'`,
      [rc.runId],
    )
    expectKind(
      await eng.reconcile({
        kind: 'release',
        runId: rc.runId,
        entryKey: rc.entryKey,
        eventKey: 'cr2',
        holdId: hl.id,
        by: human,
        costLimit: 10,
      }),
      'released',
      'raise + release',
    )
    assert.equal(
      await count(`select count(*) n from outbox where run_id = $1 and kind = 'dispatch'`, [
        rc.runId,
      ]),
      nd + 1,
      'FIX-CORE 2: resume dispatched',
    )
    assert.equal(await la.costExhausted(pool, rc.runId), false)
    assert.equal(
      await count(`select count(*) n from hold where run_id = $1 and released_at is null`, [
        rc.runId,
      ]),
      0,
    )
  }

  // ---- FF-26: a failing onFail-retry internal Effect aborts the whole move (never moved to the outbox),
  //      and the abort is counted once in tx2 (§5.4)
  const r5 = await newRun()
  const before = await run(r5.runId)
  FAIL.on = true
  const ab = await eng.reconcile({
    kind: 'conclude',
    runId: r5.runId,
    entryKey: r5.entryKey,
    eventKey: 'c',
    artifacts: [],
  })
  FAIL.on = false
  assert.equal(ab.kind === 'aborted' && ab.why, 'inTxEffectFailed', JSON.stringify(ab))
  assert.equal(ab.kind === 'aborted' && ab.counted, 'counted')
  const after = await run(r5.runId)
  assert.equal(after.visit_stage, 'working')
  assert.equal(
    await count(`select count(*) n from outbox where run_id = $1 and kind = 'effect'`, [r5.runId]),
    0,
  )
  assert.equal(
    await count(`select count(*) n from run_history where run_id = $1 and event_key = 'c'`, [
      r5.runId,
    ]),
    0,
  )
  assert.equal(
    await count(
      `select coalesce(sum(raw),0) n from counter where run_id = $1 and event = 'effect-retry'`,
      [r5.runId],
    ),
    1,
  )
  assert.equal(Number(after.version), Number(before.version) + 1) // only tx2's count row moved the version
  // K-289/HP2: a Hold whose evidence cannot be written aborts the move; its Limit count is not written either
  const bad = await eng.reconcile({
    kind: 'hold',
    runId: r5.runId,
    entryKey: r5.entryKey,
    eventKey: 'bad',
    reason: 'failure',
    evidence: { kind: 'failure' },
    charges: [{ event: 'agent-failure', per: 'unit', perKey: 'u1' }],
  })
  assert.equal(bad.kind === 'aborted' && bad.why, 'holdEvidenceUnwritable', JSON.stringify(bad))
  assert.equal(
    await count(`select count(*) n from counter where run_id = $1 and event = 'agent-failure'`, [
      r5.runId,
    ]),
    0,
  )

  // ---- dispatchHold: defer writes the cause, consumes no eventKey; release of the hold lets the dispatch through
  assert.equal(
    (await eng.setDispatchHold({ workflow: name, on: true, reason: '', principal: 'user:sc' }))
      .kind,
    'refused',
  ) // HP6
  await eng.setDispatchHold({
    workflow: name,
    on: true,
    reason: 'maintenance',
    principal: 'user:sc',
  })
  const r6 = await newRun()
  row = await run(r6.runId)
  assert.equal((row.deferral_cause as { kind: string }).kind, 'dispatchHold')
  assert.equal(
    await count(`select count(*) n from outbox where run_id = $1 and kind = 'dispatch'`, [
      r6.runId,
    ]),
    0,
  )
  const dk = `dispatch:${r6.entryKey}:${row.dispatch_gen}`
  expectKind(
    await eng.reconcile({ kind: 'dispatch', runId: r6.runId, entryKey: r6.entryKey, eventKey: dk }),
    'deferred',
    'still on',
  )
  await eng.setDispatchHold({ workflow: name, on: false, reason: 'done', principal: 'user:sc' })
  expectKind(
    await eng.reconcile({ kind: 'dispatch', runId: r6.runId, entryKey: r6.entryKey, eventKey: dk }),
    'moved',
    'dispatched',
  )
  assert.equal(
    await count(`select count(*) n from outbox where run_id = $1 and kind = 'dispatch'`, [
      r6.runId,
    ]),
    1,
  )

  // ---- kill: cancelled, cancelVisit + revokeRun rows
  await eng.reconcile({
    kind: 'human',
    runId: r6.runId,
    entryKey: r6.entryKey,
    eventKey: 'kill',
    action: 'kill',
    principal: 'user:sc',
  })
  row = await run(r6.runId)
  assert.equal(row.state, 'cancelled')
  assert.equal(
    await count(
      `select count(*) n from outbox where run_id = $1 and kind in ('cancelVisit','revokeRun')`,
      [r6.runId],
    ),
    2,
  )

  // ---- FF-13 (simplified): SIGKILL inside the move transaction loses nothing and half-writes nothing
  const r7 = await newRun()
  const v0 = await run(r7.runId)
  await new Promise<void>((resolve, reject) => {
    const tsNode = require.resolve('ts-node/dist/bin')
    const p = spawn(
      process.execPath,
      [tsNode, '--transpile-only', __filename, '--child', schema, name, r7.runId, r7.entryKey],
      {
        env: { ...process.env, ENG_SC_SLOW: '1', ENG_SC_ARTIFACTS: artifactDir },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    )
    let seen = false
    p.stdout.on('data', (b: Buffer) => {
      if (!seen && b.toString().includes('IN_TX')) {
        seen = true
        p.kill('SIGKILL')
      }
    })
    p.on('exit', () =>
      seen ? resolve() : reject(new Error('child exited before reaching the transaction')),
    )
  })
  await new Promise((r) => setTimeout(r, 500)) // the server notices the dropped connection and rolls back
  const v1 = await run(r7.runId)
  assert.equal(v1.version, v0.version, 'killed move committed nothing')
  assert.equal(await count(`select count(*) n from ledger_entry where run_id = $1`, [r7.runId]), 0)
  assert.equal(
    await count(
      `select count(*) n from run_history where run_id = $1 and event_key = 'ff13-conclude'`,
      [r7.runId],
    ),
    0,
  )
  // re-derivation after "restart" produces the same move
  expectKind(
    await eng.reconcile({
      kind: 'conclude',
      runId: r7.runId,
      entryKey: r7.entryKey,
      eventKey: 'ff13-conclude',
      artifacts: [],
    }),
    'recorded',
    'redo after kill',
  )
  const hist = (
    await pool.query<{ kind: string }>(
      `select kind from run_history where run_id = $1 order by seq`,
      [r7.runId],
    )
  ).rows.map((x) => x.kind)
  const hist2 = (
    await pool.query<{ kind: string }>(
      `select kind from run_history where run_id = $1 and seq <= 2 order by seq`,
      [r2.runId],
    )
  ).rows.map((x) => x.kind)
  assert.deepEqual(hist, hist2, 'same history as an uninterrupted Run')
  assert.equal(await count(`select count(*) n from ledger_entry where run_id = $1`, [r7.runId]), 1)

  // ---- PendingItem Deadline (via LA) and hold-evidence Artifact refs (via STO)
  const r8 = await newRun()
  await eng.reconcile({
    kind: 'conclude',
    runId: r8.runId,
    entryKey: r8.entryKey,
    eventKey: 'c',
    artifacts: [],
    pendingItems: [
      {
        station: 'a',
        from: { worker: 'w' },
        findings: [],
        actions: ['confirm'],
        deadline: { after: 'P1D', onExpire: 'remind' },
      },
    ],
  })
  const pi = (
    await pool.query<{ id: string; deadline_id: string | null }>(
      `select id, deadline_id from pending_item where run_id = $1`,
      [r8.runId],
    )
  ).rows[0]
  assert.ok(pi?.deadline_id, 'PendingItem has its Deadline')
  const dl = (
    await pool.query<{ subject: { kind: string; id: string } }>(
      `select subject from deadline where id = $1`,
      [pi.deadline_id],
    )
  ).rows[0]
  assert.deepEqual(dl.subject, { kind: 'pendingItem', id: pi.id })
  const art = (
    await pool.query<{ id: string }>(
      `insert into artifact (run_id, phase, name, class, path, sha256, size, state, station, type)
     values ($1, 'p1', 'x', 'deliverable', $2, 'abc', 1, 'stored', 'a', 'sc.doc@1') returning id`,
      [r8.runId, `sc/${r8.runId}`],
    )
  ).rows[0]
  expectKind(
    await eng.reconcile({
      kind: 'hold',
      runId: r8.runId,
      entryKey: r8.entryKey,
      eventKey: 'ah',
      reason: 'decision',
      evidence: {
        kind: 'finding',
        artifacts: [art.id],
        findings: [{ ref: 'f1', severity: 'major' }],
      },
    }),
    'held',
    'hold with Artifact evidence',
  )
  const hid = (await openHold(r8.runId)).id
  assert.equal(
    await count(
      `select count(*) n from artifact_ref where artifact_id = $1 and holder_kind = 'hold-evidence' and holder_id = $2`,
      [art.id, hid],
    ),
    1,
    'K-095',
  )

  // ---- Plan: create-plan via ENG's consumer, relay on the applied move, Plan actions, lead kill fan-out
  const pname = 'sc-eng-plan'
  const pv = planWorkflow(pname)
  const psrc = await pool.query<{ id: string }>(
    `insert into workflow_source (name, origin, body, body_hash, submitted_by, schema_version) values ($1, 'admin', '', 'sc', 'sc', 1) returning id`,
    [pname],
  )
  await pool.query(
    `insert into workflow_version (name, version, source_id, state, resolved, schema_version, content_hash, plugin_fingerprints, agent_versions)
     values ($1, 1, $2, 'active', $3, 1, 'sc', '{}', '{}')`,
    [pname, psrc.rows[0].id, JSON.stringify(pv)],
  )
  const peng = await build(pool, pname)
  const planRun = async (ticket: string) => {
    const c = await peng.createRun({
      workflow: pname,
      ticket: { ref: ticket },
      repo: 'home',
      by: { kind: 'human', principal: 'user:sc' },
    })
    assert.equal(c.kind, 'created')
    const { runId, entryKey } = c as { runId: string; entryKey: string }
    expectKind(
      await peng.reconcile({ kind: 'conclude', runId, entryKey, eventKey: 'c', artifacts: [] }),
      'recorded',
      'conclude with create-plan out',
    )
    while ((await peng.engConsumerStep()) > 0) {
      /* drain ENG's own consumer */
    }
    return runId
  }
  const lead = await planRun('P-1')
  assert.equal(
    (await run(lead)).station,
    'lead',
    'create-plan applied → lead at the planLead station',
  )
  const plan = (
    await pool.query<{ id: string; status: string }>(
      `select id, status from plan where lead_run_id = $1`,
      [lead],
    )
  ).rows[0]
  assert.equal(plan.status, 'active')
  const members = async () =>
    (
      await pool.query<{
        group_id: string
        run_id: string | null
        role: string
        state: string | null
        entry_key: string | null
      }>(
        `select m.group_id, m.run_id, m.role, r.state, r.entry_key from plan_member m left join run r on r.id = m.run_id
      where m.plan_id = $1 order by m.group_id`,
        [plan.id],
      )
    ).rows
  let ms = await members()
  assert.deepEqual(
    ms.map((m) => [m.group_id, m.role, !!m.run_id]),
    [
      ['1', 'provider', true],
      ['2', 'consumer', true],
    ],
    'relay created both members',
  )
  const ws = (
    await pool.query<{ payload: { writableScope: string[] } }>(
      `select payload from outbox where run_id = $1 and kind = 'dispatch'`,
      [ms[0].run_id],
    )
  ).rows[0]
  assert.deepEqual(ws.payload.writableScope, ['r1'], 'K-287 writable scope in the dispatch')
  // member 2 merges, member 1 is killed → stalled; retryMember recreates it; kill again; closePartial (one merge) closes
  await peng.reconcile({
    kind: 'signal',
    runId: ms[1].run_id!,
    entryKey: ms[1].entry_key!,
    eventKey: 'go',
    signal: 'go',
    facts: { run: {}, counters: {}, config: {} },
  })
  await peng.reconcile({
    kind: 'human',
    runId: ms[0].run_id!,
    entryKey: ms[0].entry_key!,
    eventKey: 'k1',
    action: 'kill',
    principal: 'user:sc',
  })
  assert.equal(
    (await pool.query<{ status: string }>(`select status from plan where id = $1`, [plan.id]))
      .rows[0].status,
    'stalled',
  )
  expectKind(
    await peng.planAction({
      planId: plan.id,
      action: 'closePartial',
      principal: 'user:sc',
      args: {},
    }),
    'recorded',
    'closePartial with one merge',
  )
  assert.equal(
    (await pool.query<{ status: string }>(`select status from plan where id = $1`, [plan.id]))
      .rows[0].status,
    'closed',
  )
  const lead2 = await planRun('P-2')
  const plan2 = (
    await pool.query<{ id: string }>(`select id from plan where lead_run_id = $1`, [lead2])
  ).rows[0]
  ms = (
    await pool.query<{
      group_id: string
      run_id: string | null
      role: string
      state: string | null
      entry_key: string | null
    }>(
      `select m.group_id, m.run_id, m.role, r.state, r.entry_key from plan_member m left join run r on r.id = m.run_id where m.plan_id = $1 order by m.group_id`,
      [plan2.id],
    )
  ).rows
  await peng.reconcile({
    kind: 'human',
    runId: ms[0].run_id!,
    entryKey: ms[0].entry_key!,
    eventKey: 'k1',
    action: 'kill',
    principal: 'user:sc',
  })
  expectKind(
    await peng.planAction({
      planId: plan2.id,
      action: 'closePartial',
      principal: 'user:sc',
      args: {},
    }),
    'refused',
    'closePartial without a merge',
  )
  expectKind(
    await peng.planAction({
      planId: plan2.id,
      action: 'retryMember',
      principal: 'user:sc',
      args: { groupId: '1' },
    }),
    'recorded',
    'retryMember',
  )
  const retried = (
    await pool.query<{ run_id: string; state: string }>(
      `select m.run_id, r.state from plan_member m join run r on r.id = m.run_id where m.plan_id = $1 and m.group_id = '1'`,
      [plan2.id],
    )
  ).rows[0]
  assert.equal(retried.state, 'active', 'retryMember created a new member Run')
  assert.equal(
    (await pool.query<{ status: string }>(`select status from plan where id = $1`, [plan2.id]))
      .rows[0].status,
    'active',
  )
  const lead2Row = await run(lead2)
  await peng.reconcile({
    kind: 'human',
    runId: lead2,
    entryKey: lead2Row.entry_key,
    eventKey: 'kl',
    action: 'kill',
    principal: 'user:sc',
  })
  assert.equal(
    (await pool.query<{ status: string }>(`select status from plan where id = $1`, [plan2.id]))
      .rows[0].status,
    'cancelled',
  )
  assert.equal(
    await count(
      `select count(*) n from plan_member m join run r on r.id = m.run_id where m.plan_id = $1 and r.state in ('active','held')`,
      [plan2.id],
    ),
    0,
    'lead kill fans out',
  )

  // ---- metrics text for HLT's /api/metrics
  await eng.metrics.refresh(pool)
  const mt = eng.metrics.text()
  assert.match(mt, /eng_move_total\{kind="conclude",result="recorded"\} \d+/)
  assert.match(mt, /eng_hold_evidence_abort_total 1/)
  assert.match(mt, /eng_hold_open\{reason="/)

  // ---- views exist and read
  await pool.query(`select * from run_current_entry limit 1`)
  await pool.query(`select * from outcome_consumed limit 1`)
  await pool.query(`select * from run_page_v limit 1`)
  console.log(
    'ENG selfcheck OK: createRun/idempotency/stale, noTransition, in-tx Effect, effect-retry Limit, supersede + EI-20 reopen, NEW-R3-2, NEW-R3-3, NEW-R3-8 (+FIX-CORE 7), FIX-CORE 1 answers, FIX-CORE 3 deferred resume, FIX-CORE 2 cost raise, FF-26, HP2/K-289, dispatchHold, kill, FF-13, PendingItem Deadline, hold-evidence refs, Plan relay/actions/fan-out kill, metrics',
  )
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err)
    process.exit(1)
  },
)
