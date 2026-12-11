// VEX selfcheck. Run from backend/ with required env/DB:
//   cd backend && set -a && . ../infra/pg.env && set +a && \
//   DB_HOST=127.0.0.1 DB_PORT=15433 npx ts-node --transpile-only src/visit/vex/vex.selfcheck.ts
// Part 1 (pure): classify() over the four K-024 inputs and the §9.6 order; mount(); Route resolution;
// reopenedUnits. Part 2 (dev DB, own throw-away schema `sc_*`, dropped after): lease takeover (orphaned →
// charged + adopted, handover → uncharged, held Run → release(Visit) and nothing judged: NEW-R3-6), no push
// while the Visit is held and the push on resume, decision applied before redrive (NEW-R3-1), resume returns
// when redrive lost the lease (NEW-R3-7), author Limit evidence carries findings refs (NEW-R3-5).
// Invariants covered (VEX component file): K-024 classify order (§9.6), mount, Route / reopenedUnits;
//   lease takeover / handover (Q-015), NEW-R3-1/5/6/7, no push while held, output Compilers, conclusion to
//   ENG, AttemptSpec outputs, §9.12 manual mode. Core Sources (journal / peer repo / prior research) are
//   helper checks and run right after Part 1.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import '../../edges/sto/sto.schema'
import '../../engine/eng/eng.schema'
import '../../engine/la/la.schema'
import '../../runtime/mgw/mgw.schema'
import { applySchemas } from '../../engine/shell/schema-registry'
import { withScratchSchema } from '../../engine/shell/scratch-schema'
import type { MoveRequest, MoveResult } from '../../engine/eng/eng.types'
import type { ResolvedPhase, ResolvedWorkflow } from '../../engine/wfr/resolved'
import {
  CORE_REASONS,
  PluginHost,
  makeFinding,
  registerPlugin,
  type CheckPlugin,
  type CompilerPlugin,
  type ReasonRef,
} from '../ph'
import '../ph/core-plugins'
import type { ChainRequest, ChainResult } from '../jdg/jdg.types'
import { classify, type ReasonRow } from './classify'
import { mount } from './mount'
import { reopenedUnits, resolveRoute } from './route'
import { advisoryCut } from './slice'
import { judgeSearchResult } from './judge-search'
import './runtime-profile.source'
import {
  JOURNAL_SOURCE,
  PEER_REPO_SOURCE,
  PRIOR_RESEARCH_SOURCE,
  researchItems,
} from './core-sources'
import './vex.schema'
import { changeOf, installOf, questionFp, VisitExecutor } from './visit-executor.service'

const lookup = (r: ReasonRef): ReasonRow | null =>
  (CORE_REASONS[r.element as `core/${string}`] ?? []).find((x) => x.name === r.name) ?? null
const R = (element: `core/${string}`, name: string): ReasonRef => ({ element, name })

function part1(): void {
  const c = (
    reason: ReasonRef,
    o: Partial<{ outOfBand: never[]; outageOverlap: string[]; gatewayRefusals: never[] }> &
      Record<string, unknown> = {},
  ) =>
    classify(
      {
        reason,
        outOfBand: (o.outOfBand ?? []) as never,
        outageOverlap: o.outageOverlap ?? [],
        gatewayRefusals: (o.gatewayRefusals ?? []) as never,
      },
      lookup,
    )
  // input 1 only
  const und = c(R('core/visit', 'not-a-reason'))
  assert.equal(und.failureClass, 'config')
  assert.equal(und.basis, 'undeclared')
  assert.equal(und.reason.name, 'undeclared') // K-002
  const ag = c(R('core/agent', 'cli-error'))
  assert.equal(ag.failureClass, 'agent')
  assert.equal(ag.counter, 'agent-failure')
  assert.equal(ag.visibleToNext, true) // K-030
  // input 3: OutageWindow
  assert.equal(c(R('core/agent', 'cli-error'), { outageOverlap: ['cluster'] }).basis, 'outage') // K-008
  assert.equal(
    c(R('core/runner', 'ref-missing'), { outageOverlap: ['provider:x'] }).failureClass,
    'config',
  ) // NEW-13
  assert.equal(
    c(R('core/check', 'undecided'), { outageOverlap: ['cluster'] }).failureClass,
    'infra',
  ) // C5 outageSubjects
  assert.equal(c(R('core/plugin-host', 'zzz'), { outageOverlap: ['cluster'] }).basis, 'undeclared') // undeclared beats outage
  // input 2: out-of-band
  assert.equal(
    c(R('core/workspace', 'oom-at-ceiling'), { outOfBand: ['oom'] as never[] }).failureClass,
    'config',
  ) // W6
  const ev = c(R('core/workspace', 'no-result'), { outOfBand: ['evicted'] as never[] })
  assert.equal(ev.failureClass, 'infra')
  assert.equal(ev.counter, 'pressure-requeue') // W7
  assert.equal(
    c(R('core/workspace', 'no-result'), { outOfBand: ['vanished'] as never[] }).counter,
    'infra-retry',
  ) // W9
  assert.equal(
    c(R('core/runner', 'egress-policy'), { outOfBand: ['vanished'] as never[] }).failureClass,
    'config',
  ) // deterministic skips oob
  // input 4: gateway refusals
  const det = c(R('core/agent', 'no-traffic'), {
    gatewayRefusals: ['balance-exhausted'] as never[],
  })
  assert.equal(det.failureClass, 'config')
  assert.equal(det.basis, 'gateway-refusal')
  assert.equal(det.counter, null) // K-126
  const tr = c(R('core/agent', 'stream-cut'), {
    gatewayRefusals: ['stream-cut-after-output'] as never[],
  })
  assert.equal(tr.failureClass, 'infra')
  assert.equal(tr.counter, 'infra-retry')
  assert.equal(tr.visibleToNext, false) // K-021
  const pna = c(R('core/agent', 'cli-error'), {
    gatewayRefusals: ['purpose-not-admitted'] as never[],
  })
  assert.equal(pna.failureClass, 'infra-resumable')
  assert.ok(pna.awaits) // G1
  // the classifier input type has exactly four fields (FF-14)
  const keys: Array<keyof Parameters<typeof classify>[0]> = [
    'reason',
    'outOfBand',
    'outageOverlap',
    'gatewayRefusals',
  ]
  assert.equal(keys.length, 4)

  // mount: pure, refuses over Budget and conflicting paths, never truncates (K-055, K-035)
  const base = {
    station: 's1',
    phase: 'p1',
    unit: '-',
    ticket: { system: 't', key: 'T-1', body: 'do it' },
    identifiers: { a: 1 },
    guide: 'g',
    inputs: [],
    notes: [],
    journal: [{ kind: 'failure', body: { x: 1 }, visible: false }],
    lastFailure: [],
    humanSendbacks: [],
    disclosures: [],
    tools: [],
    size: 'light' as const,
    durationBudgetS: 60,
    contextTokens: 100_000,
    reentry: false,
    toolsEndpoint: '/t',
  }
  const m1 = mount(base),
    m2 = mount(base)
  assert.deepEqual(m1, m2)
  assert.ok(
    !('kind' in m1) && !m1.files.find((f) => f.path === 'journal.md')!.content.includes('"x"'),
    'invisible failure not mounted (K-030)',
  )
  const over = mount({ ...base, contextTokens: 5 })
  assert.ok('kind' in over && over.reason === 'mount-over-budget')
  const fv = (v: string) => ({ state: 'content' as const, type: 'pkd.x@1' as const, value: v })
  const clash = mount({
    ...base,
    inputs: [{ name: 'a', fact: fv('1'), mountAt: 'harness' }],
    notes: [{ name: 'a', kind: 'NOT-READ', text: 'x' }],
  })
  assert.ok(!('kind' in clash)) // different paths: fine

  // Route resolution (K-197, K-209) and reopenedUnits (fail closed)
  const v = toyVersion()
  const human = resolveRoute(
    v,
    { station: 's2', entryKey: 'e' },
    ['s1', 's2'],
    { source: 'human', target: 's2' },
    'now',
  )
  assert.deepEqual(human, { kind: 'target-invalid', why: 'current' })
  const nv = resolveRoute(
    v,
    { station: 's2', entryKey: 'e' },
    ['s2'],
    { source: 'human', target: 's1' },
    'now',
  )
  assert.deepEqual(nv, { kind: 'target-invalid', why: 'not-visited' })
  const miss = resolveRoute(
    v,
    { station: 's2', entryKey: 'e' },
    ['s1'],
    { source: 'locator', fault: 'nope' },
    'now',
  )
  assert.equal((miss as { kind: string }).kind, 'route-missing')
  const up = resolveRoute(
    v,
    { station: 's2', entryKey: 'e' },
    ['s1'],
    { source: 'locator', fault: 'spec' },
    'now',
  )
  assert.ok(!('kind' in up) && up.target === 's1' && up.charge?.event === 'downstream-sendback')
  const split = [
    { unitKey: 'a', paths: ['src/a/**'] },
    { unitKey: 'b', paths: ['src/b/**'] },
  ]
  assert.deepEqual(
    reopenedUnits(split, {
      reopen: { units: 'faulted' },
      entry_findings: [{ locus: { path: 'src/b/x.ts' } }],
    }),
    ['b'],
  )
  assert.deepEqual(
    reopenedUnits(split, {
      reopen: { units: 'faulted' },
      entry_findings: [{ locus: { path: 'docs/x' } }],
    }).sort(),
    ['a', 'b'],
  )
  // K-156: advisory phases are cut first; a gating phase never is
  const ph = (name: string, force: 'gating' | 'advisory', estimateS?: number) =>
    ({ name, force, estimateS }) as unknown as ResolvedPhase
  const visual = ph('visual', 'advisory', 600),
    gate = ph('ship', 'gating', 300)
  assert.equal(advisoryCut(visual, [gate], 1000), false) // 1000 ≥ 600 + 300
  assert.equal(advisoryCut(visual, [gate], 800), true) // 800 < 900
  assert.equal(advisoryCut(gate, [], 0), false) // never a gating phase
  assert.equal(advisoryCut(ph('x', 'advisory'), [], 0), false) // no estimate, no cut
  assert.equal(advisoryCut(visual, [], null), false) // no duration Budget declared
  // level 1 judge search over the station's search Input
  const hits = judgeSearchResult('q', {
    state: 'content',
    type: 'pkd.kb-hits@1',
    value: { query: 'q', hits: [{ page: 'p/1', title: 'T', excerpt: 'the rule says x' }] },
  })
  assert.equal(hits.hits[0].citation, 'p/1')
  assert.equal(hits.hits[0].snippet, 'the rule says x')
  assert.equal(hits.degraded, undefined)
  assert.equal(
    judgeSearchResult('q', {
      state: 'failed',
      type: 'pkd.kb-hits@1',
      reason: R('core/visit', 'x'),
      persistence: 'transient',
      failureClass: 'infra',
      detail: { message: '' },
    }).degraded?.reason,
    'not-observed',
  )
  assert.equal(
    judgeSearchResult('q', { state: 'notApplicable', type: 'core.kb@1' }).degraded?.reason,
    'not-observed',
  )
  // core Sources (PH §2.13): prior-research dedupes by (kind, what), newest first, and stays within its declared size
  const items = researchItems([
    { body: { read: 'a.ts' }, at: 't2' },
    { body: { kind: 'read', path: 'a.ts' }, at: 't1' },
    { body: { search: 'q' }, at: 't1' },
    { body: { note: 'x' }, at: 't0' },
  ])
  assert.deepEqual(items, [
    { kind: 'read', what: 'a.ts', at: 't2' },
    { kind: 'search', what: 'q', at: 't1' },
  ])
  assert.ok(
    researchItems(
      Array.from({ length: 3000 }, (_, i) => ({ body: { read: `file-${i}.ts` }, at: 't' })),
    ).length < 3000,
    'capped at 32 KiB',
  )
  // AttemptSpec.change / install
  const fvx = { state: 'content' as const, type: 'pkd.x@1' as const, value: 'x' }
  const mr = {
    state: 'content' as const,
    type: 'pkd.mr@1' as const,
    value: { mr: { project: 'grp/repo', sourceBranch: 'feat/x', headSha: 'abcdef1' } },
  }
  assert.deepEqual(changeOf([fvx, mr]), {
    project: 'grp/repo',
    sourceBranch: 'feat/x',
    headSha: 'abcdef1',
  })
  assert.equal(changeOf([{ ...mr, value: { mr: { project: 'p', headSha: 'abcdef1' } } }]), null) // no sourceBranch: no change
  const prof = {
    state: 'content' as const,
    type: 'core.runtime-profile@1' as const,
    value: { commands: { install: ['npm', 'ci'] } },
  }
  assert.deepEqual(installOf(prof, true)?.command, ['npm', 'ci'])
  assert.equal(installOf(prof, false), null) // light: never installs (K-065)
  console.log(
    'part 1 OK: classify (4 inputs, §9.6 order), mount, route, reopen, K-156 cut, judge search, prior-research, change/install',
  )
}

async function coreSources(): Promise<void> {
  const req = (over: Record<string, unknown>) =>
    ({
      run: { id: 'r1', repo: 'g/r', planId: null },
      visit: { entryKey: 'e1', station: 's', n: 1, reentry: false },
      unit: null,
      params: {},
      ...over,
    }) as never
  const content = (value: unknown) => async () => ({ kind: 'content' as const, value })
  const ports = {
    'run.read': {
      journal: content({ entries: [] }),
      lastFailure: content({}),
      priorResearch: content({ items: [] }),
      peerHeads: content({ peers: [] }),
    },
  }
  assert.equal((await JOURNAL_SOURCE.read(req({}), ports as never)).kind, 'content')
  assert.equal(
    (await PRIOR_RESEARCH_SOURCE.read(req({}), ports as never)).kind,
    'notApplicable',
    'first visit: nothing earlier',
  )
  assert.equal(
    (await PEER_REPO_SOURCE.read(req({}), ports as never)).kind,
    'notApplicable',
    'not a plan member',
  )
  const failing = {
    'run.read': { journal: async () => ({ kind: 'failed', reason: 'core/external:transient' }) },
  }
  assert.equal(
    ((await JOURNAL_SOURCE.read(req({}), failing as never)) as { reason?: string }).reason,
    'port-transient',
  )
  console.log('core sources OK')
}

function toyVersion(): ResolvedWorkflow {
  const gate = {
    id: 's1/p1/g',
    kind: 'check',
    force: 'gating',
    disclose: false,
    verdictScope: 'tree',
    onAbsent: { default: 'red', byReason: {} },
    check: { plugin: { plugin: 'core/check/x' }, runsIn: 'backend' },
  }
  const station = (id: string, routing: unknown[] = []) => ({
    id,
    role: 'author',
    owner: [],
    mode: 'auto',
    inputs: [],
    effects: [],
    ledgers: [],
    routing,
    composer: { plugin: 'core/composer/all-gating' },
    outcomeSignals: { accepted: 'a', ended: 'b' },
    phases: [
      {
        name: 'p1',
        rank: 1,
        force: 'gating',
        mode: 'stopAtFirstRed',
        safePoint: false,
        background: false,
        gates: [gate],
        onAbsent: { default: 'red', byReason: {} },
      },
    ],
  })
  return {
    ref: { name: 'toy', version: 1 },
    contentHash: 'x',
    stations: [station('s1'), station('s2', [{ fault: 'spec', target: 's1', charge: true }])],
    stationIndex: {},
    counterTable: {},
    config: [],
    transitions: [],
    signals: [],
    effects: [],
  } as unknown as ResolvedWorkflow
}

// ------------------------------------------------------------------------------------------------ part 2
interface Calls {
  reconcile: MoveRequest[]
  pushes: string[]
  chains: ChainRequest[]
  released: string[]
  adopt: string[]
  puts: string[]
  revoked: string[]
}

const compilerManifest = (id: `${string}/compiler/${string}`) => ({
  id,
  slot: 'Compiler' as const,
  contractMajor: 1,
  owner: 'selfcheck',
  describe: 'VEX selfcheck compiler',
  failureReasons: [],
  reads: ['out/**'],
  maxInputBytes: 1024,
  produces: [{ name: 'pkt.selfcheck-out@1' as const, schema: { type: 'object' } }],
})
registerPlugin({
  manifest: compilerManifest('pkt/compiler/vex-selfcheck'),
  compile: ({ deliverable }) => ({
    kind: 'compiled',
    artifacts: [
      { type: 'pkt.selfcheck-out@1', body: { x: (deliverable.resultJson as { x: number }).x } },
    ],
    refusals: [],
  }),
} as CompilerPlugin)
registerPlugin({
  manifest: compilerManifest('pkt/compiler/vex-selfcheck-bad'),
  compile: () => ({ kind: 'failed', reason: 'unparsable', detail: { message: 'no tests' } }),
} as CompilerPlugin)

registerPlugin({
  manifest: {
    id: 'pkt/check/vex-selfcheck-report',
    slot: 'Check',
    contractMajor: 1,
    owner: 'selfcheck',
    describe: 'VEX selfcheck check',
    failureReasons: [],
    runsIn: ['workspace'],
    command: {
      profileKey: 'test',
      outputs: ['report.json'],
      timeoutS: 60,
      configFrom: 'target-ref',
    },
    evidence: 'evidence',
    factsIn: [],
    factsOut: [],
  },
  evaluate: () => ({ kind: 'verdict', passed: true, findings: [], facts: [] }),
} as CheckPlugin)

async function part2(pool: Pool): Promise<void> {
  const calls: Calls = {
    reconcile: [],
    pushes: [],
    chains: [],
    released: [],
    adopt: [],
    puts: [],
    revoked: [],
  }
  let engAnswer: (r: MoveRequest) => MoveResult = () => ({ kind: 'counted' })
  let chainAnswer: (r: ChainRequest) => ChainResult = () => ({
    kind: 'green',
    verdicts: [],
    advisory: [],
    facts: [],
    charges: [],
  })
  const v = toyVersion()
  const ph = new PluginHost({}, null)
  await ph.loadCatalogue()
  const vex = new VisitExecutor(
    pool,
    { reconcile: async (r: MoveRequest) => (calls.reconcile.push(r), engAnswer(r)) },
    {
      runChain: async (r: ChainRequest) => (calls.chains.push(r), chainAnswer(r)),
      validateChain: () => [],
      disclosures: () => [],
      reusableGates: async () => ({ reused: [], baselineReused: [] }),
      clearOverrides: async () => 0,
    } as never,
    {
      request: async () => ({ status: 'queued', waitingId: 'w', cause: 'capacity' }),
      status: async () => 'cluster-unreadable',
      adopt: async (id: string) => (
        calls.adopt.push(id),
        { workspaceId: 'ws', name: 'p', impl: 'pod', state: 'ready', oob: [], observedAt: '' }
      ),
      release: async (ws: string) => void calls.released.push(ws),
      abandonWaiting: async () => undefined,
      recordRunnerMarkers: async () => undefined,
      markReady: async () => undefined,
    } as never,
    {
      grantAttemptToken: async () => ({ ok: false, refusal: 'route-busy', evidence: '' }),
      revokeAttempt: async (id: string) => void calls.revoked.push(id),
      verifyScopedToken: async () => ({ ok: false, refusal: 'token-invalid' }),
    } as never,
    {
      pushUnitBranch: async (req: { ref: string }) => (
        calls.pushes.push(req.ref),
        { kind: 'applied', value: { headSha: 'h1' }, confirmedByReadBack: false }
      ),
      readBranch: async () => ({ kind: 'absent', why: 'not-found' }),
    } as never,
    ph,
    { get: async () => v } as never,
    {
      admit: async () => ({
        status: 'refused',
        reason: 'core/agent:unregistered',
        detail: '',
        auditId: '',
      }),
      guideOf: () => null,
    } as never,
    { run: async () => ({ status: 'busy' }) } as never,
    {
      get: async (id: string) => ({
        kind: 'content',
        stream: (async function* () {
          yield Buffer.from(id.startsWith('res') ? '{"x":42}' : 'bundle')
        })(),
      }),
      latestCheckpoint: async () => null,
      put: async (r: { type?: string }) => (
        calls.puts.push(r.type ?? ''),
        {
          kind: 'stored',
          ref: { id: randomUUID(), hash: `h-${r.type}`, size: 1, path: 'p', class: 'deliverable' },
        }
      ),
      addRef: async () => undefined,
    } as never,
    { durationOverrun: () => 'escalate' } as never,
    {
      overlaps: async () => ({ overlapped: false, windowIds: [] }),
      raise: async () => undefined,
      tick: () => undefined,
      setReady: () => undefined,
    } as never,
    { ruleOn: async () => null } as never,
  )
  const me = vex.cfg.instance

  const mkRun = async (
    state: 'active' | 'held' = 'active',
  ): Promise<{ runId: string; entryKey: string }> => {
    const runId = randomUUID()
    const entryKey = `s1:${runId.slice(0, 6)}:1`
    await pool.query(
      `insert into run (id, ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key, visit_seq, state,
                        visit_stage, version, created_by, schema_version)
       values ($1, $2, false, 'grp/repo', 'toy', 1, 's1', $3, 1, $4, 'working', 1, 'selfcheck', 1)`,
      [runId, `T-${runId.slice(0, 4)}`, entryKey, state],
    )
    return { runId, entryKey }
  }
  const mkLease = async (
    runId: string,
    entryKey: string,
    owner: string,
    state: string,
    expired: boolean,
  ): Promise<void> => {
    await pool.query(
      `insert into visit_lease (entry_key, run_id, station, version_ref, owner_instance, state, lease_until, heartbeat_at, last_progress_at, phase_cursor)
       values ($1,$2,'s1','toy@1',$3,$4, now() + case when $5 then interval '-10 seconds' else interval '3 minutes' end, now(), now(), '{"entered":true}')`,
      [entryKey, runId, owner, state, expired],
    )
  }
  const mkAttempt = async (
    runId: string,
    entryKey: string,
    state: string,
    extra: Record<string, unknown> = {},
  ): Promise<string> => {
    const id = randomUUID()
    const snap = {
      gates: [
        {
          id: 's1/p1/g',
          kind: 'human',
          force: 'gating',
          onAbsent: { default: 'red' },
          disclose: false,
          treeScope: 'whole',
          human: { policy: 'g', detached: false },
        },
      ],
      mode: 'stopAtFirstRed',
      force: 'gating',
    }
    await pool.query(
      `insert into attempt (id, run_id, entry_key, station, phase, unit, unit_key, n, state, worker, size, declaration_snapshot, ref_kind,
                            workspace_ref, push_state, push_head, push_bundle_ref, collect_branch, started_at)
       values ($1,$2,$3,'s1','p1','p1/-','-',1,$4,true,'light',$5::jsonb,'change',$6,$7,$8,$9,$10, now())`,
      [
        id,
        runId,
        entryKey,
        state,
        JSON.stringify(snap),
        extra.workspace ?? null,
        extra.push ?? 'none',
        extra.head ?? null,
        extra.bundle ?? null,
        extra.branch ?? null,
      ],
    )
    return id
  }
  const reset = () => {
    calls.revoked.length = 0
    calls.puts.length = 0
    calls.reconcile.length = 0
    calls.pushes.length = 0
    calls.chains.length = 0
    calls.released.length = 0
    calls.adopt.length = 0
  }

  // ---- takeover: orphaned owned lease → takeover charged, lease ours, running Attempt adopted
  {
    reset()
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, 'old-instance', 'owned', true)
    const aid = await mkAttempt(runId, entryKey, 'running', { workspace: 'ws-1' })
    const r = await vex.takeoverScan()
    assert.equal(r.adopted, 1)
    const charges = calls.reconcile.filter((x) => x.kind === 'charge') as Array<
      Extract<MoveRequest, { kind: 'charge' }>
    >
    assert.equal(charges.length, 1)
    assert.equal(charges[0].charges[0].event, 'takeover')
    const l = (
      await pool.query(`select owner_instance, state from visit_lease where entry_key = $1`, [
        entryKey,
      ])
    ).rows[0]
    assert.deepEqual(l, { owner_instance: me, state: 'owned' })
    assert.deepEqual(calls.adopt, [aid])
    assert.equal(
      (await pool.query(`select state from attempt where id = $1`, [aid])).rows[0].state,
      'running',
    )
  }
  // ---- handover (clean SIGTERM) → not charged (Q-015)
  {
    reset()
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, 'old-instance', 'handover', true)
    await vex.takeoverScan()
    assert.equal(calls.reconcile.filter((x) => x.kind === 'charge').length, 0, 'handover uncharged')
    assert.equal(
      (await pool.query(`select owner_instance from visit_lease where entry_key = $1`, [entryKey]))
        .rows[0].owner_instance,
      me,
    )
  }
  // ---- a live lease of another instance is never taken
  {
    reset()
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, 'other-live', 'owned', false)
    await vex.takeoverScan()
    assert.equal(
      (await pool.query(`select owner_instance from visit_lease where entry_key = $1`, [entryKey]))
        .rows[0].owner_instance,
      'other-live',
    )
  }
  // ---- NEW-R3-6: takeover of a held Run releases the Visit, charges nothing, judges nothing
  {
    reset()
    const { runId, entryKey } = await mkRun('held')
    await mkLease(runId, entryKey, 'old-instance', 'owned', true)
    const running = await mkAttempt(runId, entryKey, 'running', { workspace: 'ws-2' })
    const r = await vex.takeoverScan()
    assert.equal(r.held, 1)
    assert.equal(calls.reconcile.length, 0)
    assert.equal(calls.chains.length, 0)
    assert.equal(
      (await pool.query(`select state, abandon_cause from attempt where id = $1`, [running]))
        .rows[0].abandon_cause,
      'hold',
    )
    assert.ok(calls.released.includes('ws-2'))
    assert.equal(
      (await pool.query(`select state from visit_lease where entry_key = $1`, [entryKey])).rows[0]
        .state,
      'released',
    )
  }
  // ---- Hold: no push while held; the resume pushes (PLAN §4 "Hold 下推送重试")
  let heldEntry = ''
  {
    reset()
    const { runId, entryKey } = await mkRun()
    heldEntry = entryKey
    await mkLease(runId, entryKey, me, 'released', false)
    const aid = await mkAttempt(runId, entryKey, 'collected', {
      push: 'pending',
      head: 'h1',
      bundle: 'b1',
      branch: 'classify',
    })
    await vex.pushUnitBranch((await vex.store.attempt(pool, aid))!)
    await vex.redrivePushes(entryKey, 'owned')
    await vex.takeoverScan()
    assert.equal(calls.pushes.length, 0, 'no push under a Hold')
    assert.equal(
      (await pool.query(`select push_state from attempt where id = $1`, [aid])).rows[0].push_state,
      'pending',
    )
    // resume: lease owned again, redrive pushes, then the collected Attempt is disposed along its branch
    await pool.query(`update visit_lease set state = 'owned' where entry_key = $1`, [entryKey])
    engAnswer = (r) =>
      r.kind === 'hold' ? { kind: 'held', holdId: 'h', reason: 'failure' } : { kind: 'counted' }
    await vex.resume(entryKey, {})
    assert.equal(calls.pushes.length, 1, 'pushed on resume')
    const a = (await pool.query(`select push_state, state from attempt where id = $1`, [aid]))
      .rows[0]
    assert.equal(a.push_state, 'pushed')
    assert.notEqual(a.state, 'collected')
  }
  // ---- NEW-R3-1: the resume decision reaches the first judge after redrive (no fresh Hold(decision))
  {
    reset()
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, me, 'owned', false)
    const aid = await mkAttempt(runId, entryKey, 'gating', { branch: 'judge' })
    chainAnswer = (r) =>
      r.humanDecisions.length > 0
        ? { kind: 'green', verdicts: [], advisory: [], facts: [], charges: [] }
        : { kind: 'awaitHuman', verdicts: [], gateId: 's1/p1/g', policy: 'g', detached: false }
    engAnswer = () => ({ kind: 'counted' })
    await vex.resume(entryKey, {
      decision: { gateId: 's1/p1/g', outcome: 'accepted', actionRecordId: randomUUID() },
    })
    assert.ok(calls.chains.length >= 1)
    assert.equal(calls.chains[0].humanDecisions.length, 1, 'decision applied before redrive judged')
    assert.equal(
      calls.reconcile.filter((x) => x.kind === 'hold').length,
      0,
      'no second Hold(decision)',
    )
    assert.equal(
      (await pool.query(`select state from attempt where id = $1`, [aid])).rows[0].state,
      'passed',
    )
  }
  // ---- NEW-R3-7: a redrive that opens a Hold ends the resume (nothing started under the new Hold)
  {
    reset()
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, me, 'owned', false)
    await mkAttempt(runId, entryKey, 'collected', { branch: 'classify' })
    await pool.query(
      `update attempt set failure_reason = '{"element":"core/runner","name":"ref-missing"}' where entry_key = $1`,
      [entryKey],
    )
    engAnswer = (r) =>
      r.kind === 'hold' ? { kind: 'held', holdId: 'h', reason: 'failure' } : { kind: 'counted' }
    await vex.resume(entryKey, {})
    assert.equal(calls.reconcile.filter((x) => x.kind === 'hold').length, 1)
    assert.equal(
      (await pool.query(`select state from visit_lease where entry_key = $1`, [entryKey])).rows[0]
        .state,
      'released',
    )
    assert.equal(
      Number(
        (await pool.query(`select count(*) from attempt where entry_key = $1`, [entryKey])).rows[0]
          .count,
      ),
      1,
      'no n+1 under the Hold',
    )
  }
  // ---- NEW-R3-5: an author red's charge carries findings with ref, severity, fault and gateKind
  {
    reset()
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, me, 'owned', false)
    const aid = await mkAttempt(runId, entryKey, 'gating', { branch: 'judge' })
    const f = makeFinding({
      severity: 'major',
      source: 's1/p1/g',
      category: 'c',
      fault: 'author',
      reproduction: { kind: 'steps', steps: ['x'] },
      title: 't',
      detail: 'd',
    })
    const verdict = {
      gateId: 's1/p1/g',
      pluginFingerprint: null,
      verdictKey: null,
      outcome: 'red' as const,
      findings: [f],
      facts: [],
      force: 'gating' as const,
      reused: false,
      flipped: [],
    }
    chainAnswer = () => ({
      kind: 'red',
      verdicts: [verdict],
      reds: [{ gateId: 's1/p1/g', finding: f, unit: 'p1/-' }],
      advisory: [],
      facts: [],
      charges: [],
    })
    engAnswer = (r) =>
      r.kind === 'charge' ? { kind: 'held', holdId: 'h', reason: 'limit' } : { kind: 'counted' }
    await vex.continue(aid)
    const ch = calls.reconcile.find((x) => x.kind === 'charge') as
      | Extract<MoveRequest, { kind: 'charge' }>
      | undefined
    assert.ok(ch && ch.onLimit !== 'report')
    const ev = (
      ch!.onLimit as {
        evidence: {
          kind: string
          findings: Array<{ ref: string; severity: string; fault: string; gateKind: string }>
        }
      }
    ).evidence
    assert.equal(ev.kind, 'finding')
    assert.equal(ev.findings[0].ref, f.ref)
    assert.equal(ev.findings[0].gateKind, 'human')
  }
  // ---- output Compilers: run over the Attempt before its chain, drafts handed to JDG, stored once at phasePassed;
  //      a failing Compiler disposes the Attempt (agent class, PH §2.10)
  {
    reset()
    const st = v.stations[0] as unknown as { outputs: unknown[] }
    st.outputs = [
      { type: 'pkt.selfcheck-out@1', compiler: { plugin: 'pkt/compiler/vex-selfcheck' } },
    ]
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, me, 'owned', false)
    const aid = await mkAttempt(runId, entryKey, 'gating', { branch: 'judge' })
    await pool.query(`update attempt set result_ref = 'res-1', result_sha256 = 's' where id = $1`, [
      aid,
    ])
    chainAnswer = () => ({ kind: 'green', verdicts: [], advisory: [], facts: [], charges: [] })
    await vex.continue(aid)
    const art = calls.chains[0].deliverable.artifacts.find((x) => x.type === 'pkt.selfcheck-out@1')
    assert.deepEqual(
      art?.body,
      { x: 42 },
      'the Compiler saw result.json and its draft reached the chain',
    )
    const row = (await pool.query(`select compiled, state from attempt where id = $1`, [aid]))
      .rows[0]
    assert.equal(row.state, 'passed')
    assert.equal(row.compiled[0].type, 'pkt.selfcheck-out@1')
    const visit = await (vex as unknown as { visit(e: string): Promise<unknown> }).visit(entryKey)
    const stored = await (
      vex as unknown as {
        storePhaseOutputs(v: unknown, p: string): Promise<Array<{ type: string }>>
      }
    ).storePhaseOutputs(visit, 'p1')
    assert.deepEqual(
      stored.map((x) => x.type),
      ['pkt.selfcheck-out@1'],
    )
    const again = await (
      vex as unknown as {
        storePhaseOutputs(v: unknown, p: string): Promise<Array<{ type: string }>>
      }
    ).storePhaseOutputs(visit, 'p1')
    assert.equal(again.length, 0, 'an Artifact type is stored once per Visit')
    assert.deepEqual(calls.puts, ['pkt.selfcheck-out@1'])
    // failing Compiler
    st.outputs = [
      { type: 'pkt.selfcheck-out@1', compiler: { plugin: 'pkt/compiler/vex-selfcheck-bad' } },
    ]
    const r2 = await mkRun()
    await mkLease(r2.runId, r2.entryKey, me, 'owned', false)
    const bid = await mkAttempt(r2.runId, r2.entryKey, 'gating', { branch: 'judge' })
    await pool.query(`update attempt set result_ref = 'res-2', result_sha256 = 's' where id = $1`, [
      bid,
    ])
    engAnswer = () => ({ kind: 'counted' })
    await vex.continue(bid)
    const bad = (
      await pool.query(`select state, failure_class, failure_reason from attempt where id = $1`, [
        bid,
      ])
    ).rows[0]
    assert.equal(bad.state, 'failed')
    assert.equal(bad.failure_class, 'agent')
    assert.equal(bad.failure_reason.name, 'unparsable')
    st.outputs = []
  }
  // ---- conclude / phasePassed carry the Composer's conclusion to ENG (payload.conclusion for the Effects)
  {
    reset()
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, me, 'owned', false)
    await mkAttempt(runId, entryKey, 'passed')
    engAnswer = () => ({ kind: 'moved', toStation: 's2', entryKey: 'e2', outbox: [] }) as never
    const x = vex as unknown as {
      visit(e: string): Promise<unknown>
      compose(v: unknown): Promise<void>
      composeOver(v: unknown, a: unknown[]): { kind: string; conclusion?: { passed: boolean } }
    }
    const visit = await x.visit(entryKey)
    const pc = x.composeOver(visit, [{ id: 'a', unit: 'p1/-', state: 'passed', verdicts: [] }])
    assert.equal(pc.kind, 'concluded')
    assert.equal(pc.conclusion?.passed, true)
    await x.compose(visit)
    const cr = calls.reconcile.find((r) => r.kind === 'conclude') as
      | { conclusion?: { passed: boolean; reds: unknown[] } }
      | undefined
    assert.ok(cr?.conclusion, 'conclude carries the conclusion')
    assert.equal(cr!.conclusion!.passed, true)
    assert.deepEqual(cr!.conclusion!.reds, [])
  }
  // ---- AttemptSpec: a workspace Check's declared outputs (report.json) reach the runner; change and profileKey too
  {
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, me, 'owned', false)
    const aid = await mkAttempt(runId, entryKey, 'queued')
    const gates = [
      {
        id: 's1/p1/w',
        kind: 'check',
        force: 'gating',
        onAbsent: { default: 'red' },
        disclose: false,
        treeScope: 'whole',
        check: {
          plugin: 'pkt/check/vex-selfcheck-report',
          runsIn: 'workspace',
          command: 'test',
          facts: [],
          baseline: false,
          rerunRedsOnce: false,
        },
      },
    ]
    const facts = [
      {
        state: 'content',
        type: 'core.runtime-profile@1',
        value: {
          profileKey: 'repo',
          commands: { test: ['npm', 'test'] },
          image: 'img',
          credentialAllow: [],
          source: {},
        },
      },
      {
        state: 'content',
        type: 'pkd.mr@1',
        value: { project: 'grp/repo', sourceBranch: 'feat/x', headSha: 'abcdef1234' },
      },
    ]
    await pool.query(
      `update attempt set declaration_snapshot = $2::jsonb, input_facts = $3::jsonb where id = $1`,
      [aid, JSON.stringify({ gates }), JSON.stringify(facts)],
    )
    const internals = vex as unknown as {
      visit(e: string): Promise<unknown>
      attemptSpec(
        v: unknown,
        a: unknown,
        adm: null,
        d: number,
        t: number,
      ): {
        workspaceChecks: Array<{ profileKey: string; outputs?: string[]; command: string[] }>
        change?: { headSha: string }
        context: unknown
      }
    }
    const spec = internals.attemptSpec(
      await internals.visit(entryKey),
      await vex.store.attempt(pool, aid),
      null,
      60,
      0,
    )
    assert.deepEqual(spec.workspaceChecks[0].outputs, ['report.json'])
    assert.equal(spec.workspaceChecks[0].profileKey, 'test')
    assert.deepEqual(spec.workspaceChecks[0].command, ['npm', 'test'])
    assert.equal(spec.change?.headSha, 'abcdef1234')
    assert.ok(spec.context)
  }
  // ---- §9.12 manual mode: a manual station's Worker Attempt is created humanAtWork (no Agent admission), its runner
  //      idles (ping answers the axis); HAC's manual.claim / manual.done / manual.revoke move the axis
  {
    reset()
    const st = v.stations[0] as unknown as {
      mode: string
      runtimeProfile?: string
      phases: Array<{ worker?: unknown }>
    }
    st.mode = 'manual'
    st.runtimeProfile = 'repo'
    st.phases[0].worker = { agent: 'agent:never-admitted', units: { implicit: true } }
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, me, 'owned', false)
    const x = vex as unknown as {
      visit(e: string): Promise<{ st: { phases: unknown[] } }>
      createAttempt(v: unknown, p: unknown, u: string, n: number, o: object): Promise<string>
      readSource: unknown
    }
    const profile = {
      state: 'content',
      type: 'core.runtime-profile@1',
      value: { profileKey: 'repo', commands: {}, image: 'img', credentialAllow: [], source: {} },
    }
    const realRead = x.readSource
    x.readSource = async () => profile
    const visit = await x.visit(entryKey)
    assert.equal(await x.createAttempt(visit, visit.st.phases[0], '-', 1, {}), 'created')
    x.readSource = realRead
    assert.equal(
      calls.reconcile.filter((r) => r.kind === 'hold').length,
      0,
      'no Agent admission for a human Worker',
    )
    const a = (
      await pool.query(`select id, manual_state from attempt where entry_key = $1`, [entryKey])
    ).rows[0]
    assert.equal(a.manual_state, 'humanAtWork', 'nothing else ever sets humanAtWork (E2E-1)')
    assert.equal(await vex.manualState(a.id), 'humanAtWork')
    const spec = (
      vex as unknown as {
        attemptSpec(v: unknown, a: unknown, adm: null, d: number, t: number): { mode: string }
      }
    ).attemptSpec(visit, await vex.store.attempt(pool, a.id), null, 60, 0)
    assert.equal(spec.mode, 'manual', 'the runner idles instead of starting a CLI')
    const claim = await vex.claimManual({
      attemptId: a.id,
      claimant: 'user:h',
      actionRecordId: randomUUID(),
    })
    assert.ok(!('refused' in claim), JSON.stringify(claim))
    assert.deepEqual(
      await vex.claimManual({ attemptId: a.id, claimant: 'user:h2', actionRecordId: randomUUID() }),
      { refused: 'already-claimed' },
    )
    assert.deepEqual(await vex.manualDone({ attemptId: a.id, actionRecordId: randomUUID() }), {
      ok: true,
    })
    assert.equal(await vex.manualState(a.id), 'done', 'ping now tells the runner to run the Checks')
    assert.equal(
      (await vex.revokeClaim({ attemptId: a.id, actionRecordId: randomUUID() })).ok,
      false,
      'nothing to revoke after done',
    )
    st.mode = 'auto'
    delete st.runtimeProfile
    delete st.phases[0].worker
  }
  // ---- FIX-CORE 1: Level-4 answers in the ResumePayload mark clarification_log answered; the same question asked
  //      again is deduplicated as answered (not open) and opens no Hold(question)
  {
    reset()
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, me, 'owned', false)
    const q = { about: 'scope', text: 'Which module?' }
    const fp = questionFp(q.about, q.text)
    await pool.query(
      `insert into clarification_log (run_id, question_fp, unit, level, status, target, question) values ($1,$2,'p1/-',4,'open','requester',$3)`,
      [runId, fp, q.text],
    )
    engAnswer = () => ({ kind: 'counted' })
    await vex.resume(entryKey, { answers: { [fp]: 'module a' } })
    const cl = (
      await pool.query(
        `select status, answer from clarification_log where run_id = $1 and level = 4`,
        [runId],
      )
    ).rows[0]
    assert.deepEqual(
      cl,
      { status: 'answered', answer: 'module a' },
      'FIX-CORE 1: answered by the resume',
    )
    reset()
    await pool.query(`delete from attempt where entry_key = $1`, [entryKey]) // whatever the resume's drive started
    const aid = await mkAttempt(runId, entryKey, 'abandoned')
    await pool.query(`update attempt set escalate = $2::jsonb where id = $1`, [
      aid,
      JSON.stringify({ questions: [q] }),
    ])
    await vex.onEscalateField((await vex.store.attempt(pool, aid))!)
    assert.equal(
      calls.reconcile.filter((r) => r.kind === 'hold').length,
      0,
      'FIX-CORE 1: no second Hold(question)',
    )
    assert.equal(
      (
        await pool.query(
          `select count(*)::int n from clarification_log where run_id = $1 and status = 'deduplicated'`,
          [runId],
        )
      ).rows[0].n,
      1,
    )
    assert.ok(
      (await vex.store.attempt(pool, aid))!.follow_up,
      'the answered question lets the next Attempt start',
    )
  }
  // ---- FIX-CORE 4: a failed resume call resets its receipt (the row and its payload come back next tick); success → done;
  //      a 'started' receipt no live lease covers is reset at boot
  {
    reset()
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, me, 'owned', false)
    const ob = (
      await pool.query<{ id: string }>(
        `insert into outbox (consumer, kind, subject_kind, subject_id, run_id, entry_key, bound, effect_name, artifact_hash, payload, on_fail, schema_version)
       values ('vex','dispatch','run',$1,$1,$2,'visit','dispatch','sc-r4',$3,'{}',1) returning id`,
        [runId, entryKey, JSON.stringify({ mode: 'resume', answers: { x: 'y' } })],
      )
    ).rows[0].id
    const x = vex as unknown as { resume: (e: string, p: unknown) => Promise<void> }
    const realResume = x.resume
    const seen: unknown[] = []
    x.resume = async (_e, p) => {
      seen.push(p)
      if (seen.length === 1) throw new Error('boom')
    }
    await vex.dispatchStep()
    assert.equal(
      (await pool.query(`select count(*)::int n from dispatch_receipt where outbox_id = $1`, [ob]))
        .rows[0].n,
      0,
      'receipt reset after a failed call',
    )
    await vex.dispatchStep()
    x.resume = realResume
    assert.equal(seen.length, 2, 'retried')
    assert.deepEqual((seen[1] as { answers: unknown }).answers, { x: 'y' }, 'payload not lost')
    assert.equal(
      (await pool.query(`select outcome from dispatch_receipt where outbox_id = $1`, [ob])).rows[0]
        .outcome,
      'done',
    )
    await pool.query(
      `update visit_lease set lease_until = now() - interval '1 minute' where entry_key = $1`,
      [entryKey],
    )
    await pool.query(
      `insert into dispatch_receipt (outbox_id, entry_key, mode, outcome, received_at) values (-1, $1, 'resume', 'started', now() - interval '1 hour')`,
      [entryKey],
    )
    assert.equal(await vex.replayReceipts(), 1, 'orphaned started receipt replayed')
  }
  // ---- FIX-CORE 5: a background Worker that throws never rejects unhandled: journal + Hold(failure)
  {
    reset()
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, me, 'owned', false)
    const x = vex as unknown as { backgroundStep: (e: string, p: unknown) => Promise<void> }
    const real = x.backgroundStep
    x.backgroundStep = async () => {
      throw new Error('worker crashed')
    }
    engAnswer = (r) =>
      r.kind === 'hold' ? { kind: 'held', holdId: 'h', reason: 'failure' } : { kind: 'counted' }
    await vex.runBackground(entryKey, v.stations[0].phases[0])
    x.backgroundStep = real
    assert.equal(
      calls.reconcile.filter((r) => r.kind === 'hold').length,
      1,
      'FIX-CORE 5: crash → Hold(failure)',
    )
    assert.equal(
      (
        await pool.query(
          `select count(*)::int n from journal where run_id = $1 and body ? 'backgroundFailed'`,
          [runId],
        )
      ).rows[0].n,
      1,
    )
  }
  // ---- FIX-CORE 8e: rebuild revokes the abandoned Attempt's tokens and frees its Workspace
  {
    reset()
    const { runId, entryKey } = await mkRun()
    await mkLease(runId, entryKey, me, 'owned', false)
    const aid = await mkAttempt(runId, entryKey, 'running', { workspace: 'ws-rb' })
    const x = vex as unknown as {
      visit(e: string): Promise<unknown>
      rebuild(v: unknown, a: unknown): Promise<void>
    }
    engAnswer = () => ({ kind: 'counted' })
    await x.rebuild(await x.visit(entryKey), await vex.store.attempt(pool, aid))
    assert.deepEqual(calls.revoked, [aid], 'FIX-CORE 8e: token pair revoked')
    assert.ok(calls.released.includes('ws-rb'), 'FIX-CORE 8e: Workspace released')
  }
  void heldEntry
  console.log(
    'part 2 OK: takeover (orphaned/handover/live/held), no push under Hold, R3-1, R3-5, R3-6, R3-7, output Compilers, conclusion, AttemptSpec outputs/change, manual mode, FIX-CORE 1/4/5/8e',
  )
}

async function main(): Promise<void> {
  part1()
  await coreSources()
  await withScratchSchema(async (pool) => {
    await applySchemas(pool, ['vex', 'eng.views', 'mgw', 'la.ext'])
    await applySchemas(pool, ['vex']) // idempotent
    await part2(pool)
  })
  console.log('vex selfcheck OK')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
