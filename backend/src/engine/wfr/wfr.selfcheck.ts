// WFR selfcheck: FF-01 golden for the two built-in WorkflowSources, one counter-example per
// validation rule (expected V- id), and the DB part (publish / unchanged / quarantine isolation /
// concurrent publish). Run from backend/ with required env/DB:
//   cd backend && set -a && . ./.env && set +a && npx ts-node --transpile-only src/engine/wfr/wfr.selfcheck.ts
// GOLDEN_UPDATE=1 (re)writes packs/workflows/__golden__/*.resolved.json; a missing golden fails otherwise.
// Without DB_HOST only the pure part runs (SKIPPED line; a failure with SELFCHECK_REQUIRE_DB=1).
// The DB part works in a throw-away schema (sc_*, withScratchSchema) that is dropped at the end.
import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dump, load } from 'js-yaml'
import type { Pool } from 'pg'
import { applySchemas } from '../shell'
import { skipPart, withScratchSchema } from '../shell/scratch-schema'
import { registeredPlugins } from '../../visit/ph/catalogue'
import '../../visit/ph/core-plugins'
import { PluginHost } from '../../visit/ph/plugin-host'
import type { AnyPlugin } from '../../visit/ph/sdk'
import { PACK_MANIFESTS } from '../../packs/workflows/manifests'
import { canonicalJson } from '../../visit/ph/sdk'
import {
  audience,
  resolveConfig,
  WorkflowRegistry,
  type AgentResolver,
  type PrincipalResolver,
} from './workflow-registry'
import type { AgentResolution } from './validate'
import './wfr.schema'

const BUILTIN_DIR = join(__dirname, '..', '..', 'packs', 'workflows')
const GOLDEN_DIR = join(BUILTIN_DIR, '__golden__')

// ---------- fixtures: plugin bodies over the catalogued manifests (P3/P4 ship the real code) ----------
const CORE_FIXTURE_MANIFESTS = [
  ['core/source/journal', 'core.journal@1'],
  ['core/source/last-failure', 'core.last-failure@1'],
  ['core/source/prior-research', 'core.prior-research@1'],
  ['core/source/peer-repo', 'core.peer-heads@1'],
  ['core/source/command-run', 'core.command-run@1'],
  ['core/source/late-verdicts', 'core.late-verdict@1'],
].map(([id, fact]) => ({
  id,
  slot: 'Source',
  contractMajor: 1,
  owner: 'fixture',
  describe: id,
  failureReasons: [],
  produces: { name: fact, schema: {}, origin: 'harness' },
  modes: ['preload', 'onDemand'],
  ports: ['run.read'],
  maxBytes: 1024 * 1024,
}))

function fixturePlugin(manifest: Record<string, unknown>): AnyPlugin {
  const m = manifest as { slot: string }
  const bodies: Record<string, Record<string, unknown>> = {
    Source: { read: async () => ({ kind: 'notApplicable' }) },
    Compiler: { compile: () => ({ kind: 'compiled', artifacts: [], refusals: [] }) },
    Check: {
      evaluate: () => ({
        kind: 'notRun',
        reason: 'not-implemented',
        detail: { message: 'fixture' },
      }),
    },
    Rule: { test: () => false },
    Composer: {
      compose: () => ({
        kind: 'concluded',
        conclusion: {
          passed: true,
          reds: [],
          advisory: [],
          questions: [],
          demotions: [],
          flippedAttempts: [],
        },
      }),
    },
    Locator: { locate: () => ({ kind: 'located', origins: [] }) },
    Effector: {
      apply: async () => ({ kind: 'done', externalRef: 'fixture' }),
      confirm: async () => ({ kind: 'notApplied' }),
    },
    Deriver: { derive: () => ({ kind: 'none' }) },
  }
  return { manifest, ...bodies[m.slot] } as unknown as AnyPlugin
}

const AGENTS: Record<string, AgentResolution> = {}
for (const id of [
  'spec-author',
  'planner',
  'implementer',
  'qa-spec-tester',
  'qa-explorer',
  'qa-security',
  'qa-reviewer',
  'doc-writer',
  'toolchain-triage',
  'toolchain-author',
]) {
  AGENTS[id] = { ok: true, version: '1', kind: 'pod', contextTokens: 200000 }
}
for (const id of ['agent:review-digest', 'agent:review-translator'])
  AGENTS[id] = { ok: true, version: '1', kind: 'in-process', contextTokens: 200000 }
for (const id of [
  'agent:rev-spec-fidelity',
  'agent:rev-spec-testability',
  'agent:rev-spec-consistency',
  'agent:rev-plan-feasibility',
  'agent:rev-plan-contract',
  'agent:rev-plan-scope',
  'agent:rev-readiness-code',
  'agent:rev-readiness-risk',
  'agent:rev-docs-accuracy',
  'agent:rev-docs-scope',
]) {
  AGENTS[id] = { ok: true, version: '1', kind: 'reviewer', contextTokens: 200000 }
}
const agents: AgentResolver = {
  resolveIds: async (ids) =>
    Object.fromEntries(
      ids.map((id) => [id, AGENTS[id] ?? { ok: false, reason: 'not-registered' }]),
    ),
}
const identity: PrincipalResolver = {
  resolvePrincipals: async (ps) =>
    ps.map((principal) => ({
      principal,
      userIds: principal.startsWith('accountRole:')
        ? [`${principal}#1`, `${principal}#2`]
        : principal === 'email:a@b.c'
          ? ['u1']
          : [],
      active:
        principal.startsWith('accountRole:') ||
        principal === 'email:a@b.c' ||
        principal === 'user:ci-bot',
      bot: principal.endsWith('-bot'),
    })),
}

type Src = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

async function main(): Promise<void> {
  const ph = new PluginHost()
  const loaded = await ph.loadCatalogue({
    plugins: [
      ...registeredPlugins(),
      ...[...CORE_FIXTURE_MANIFESTS, ...PACK_MANIFESTS].map((m) => ({
        plugin: fixturePlugin(m as unknown as Record<string, unknown>),
        deps: [],
      })),
    ],
  })
  assert.deepEqual(
    loaded.refused,
    [],
    `fixture catalogue refused: ${JSON.stringify(loaded.refused)}`,
  )

  const reg = new WorkflowRegistry({
    pool: null,
    ph,
    agents,
    identity,
    alerts: null,
    builtinSourcesDir: BUILTIN_DIR,
  })
  const builtins = reg.builtinSources()
  assert.deepEqual(
    builtins.map((b) => b.file),
    ['default.yaml', 'toolchain.yaml'],
  )

  // ---------- FF-01: built-ins expand with zero errors and equal their golden resolved JSON
  const resolvedByName = new Map<string, Src>()
  for (const { file, yaml } of builtins) {
    const ev = await reg.evaluate(yaml, 'builtin')
    assert.deepEqual(ev.errors, [], `${file}: ${JSON.stringify(ev.errors, null, 1)}`)
    const goldenFile = join(GOLDEN_DIR, file.replace('.yaml', '.resolved.json'))
    const json = JSON.stringify(JSON.parse(canonicalJson(ev.body)), null, 1)
    if (process.env.GOLDEN_UPDATE === '1') {
      mkdirSync(GOLDEN_DIR, { recursive: true })
      writeFileSync(goldenFile, json + '\n')
      console.log(`golden written: ${goldenFile}`)
    } else if (!existsSync(goldenFile)) {
      assert.fail(
        `${file}: golden ${goldenFile} is missing; review the resolved JSON and create it with GOLDEN_UPDATE=1`,
      )
    }
    assert.equal(
      json + '\n',
      readFileSync(goldenFile, 'utf8'),
      `${file}: resolved JSON differs from golden ${goldenFile}`,
    )
    resolvedByName.set(ev.name, ev.body as Src)
  }
  const dflt = resolvedByName.get('default')!
  const tool = resolvedByName.get('toolchain')!
  // a few resolved invariants
  assert.equal(dflt.stations.length, 11)
  assert.equal(tool.stations.length, 4)
  assert.ok(
    dflt.transitions.some((t: Src) => t.origin === 'repeat' && t.to === 'docs'),
    'repeat done Transition generated',
  )
  assert.ok(
    dflt.transitions.some(
      (t: Src) => t.origin === 'routing' && t.from === 'qa' && t.to === 'implement',
    ),
  )
  assert.ok(
    dflt.transitions.some(
      (t: Src) => t.origin === 'holdRelease' && t.from === 'docs' && t.to === 'docs',
    ),
  )
  assert.equal(dflt.stationIndex['plan-lead'].visits, false) // G-19
  assert.equal(tool.stationIndex.config.visits, true)
  assert.equal(tool.stationIndex.config.dispatches, false)
  assert.equal(dflt.counterTable.qa['downstream-sendback'].limit, 2)
  assert.deepEqual(dflt.counterTable.qa['downstream-sendback'].chain, ['qa', 'review'])
  assert.equal(dflt.counterTable.spec['input-read'].limit, 3) // workflow-level override kept
  assert.equal(dflt.counterTable.docs['input-read'].limit, 5) // station override wins
  const implement = dflt.stations.find((s: Src) => s.id === 'implement')
  const spec = dflt.stations.find((s: Src) => s.id === 'spec')
  assert.equal(implement.phases[0].worker.units.implicit, false) // WI-7: units
  assert.equal(spec.phases[0].worker.units.implicit, true) // WI-7: single → one implicit Unit
  assert.ok(
    Object.keys(dflt.plugins).every((k) => /@1$/.test(k)) && Object.keys(dflt.plugins).length > 100,
  )
  assert.equal(dflt.signals.find((s: Src) => s.name === 'plan-member-moved').unmatched, 'record') // G-18
  assert.deepEqual(audience(dflt as never, 'review', { audience: ['email:x@y.z'] }), [
    'accountRole:Operator',
    'email:x@y.z',
    'accountRole:Admin',
  ])
  assert.deepEqual(
    resolveConfig(
      { ...(dflt as Src), ref: { name: 'default', version: 1 } } as never,
      'g/r',
      (k) => (k.endsWith('@g/r') ? 'true' : undefined),
    ),
    { ok: true, values: { advanceWithoutBinding: true, sensitivePathsBlockAdvance: true } },
  )
  assert.equal(
    resolveConfig(
      { ...(dflt as Src), ref: { name: 'default', version: 1 } } as never,
      'g/r',
      () => 'maybe',
    ).ok,
    false,
  )

  // ---------- one counter-example per rule: a deliberately broken source is refused with that V- id
  const base = (name: 'default' | 'toolchain'): Src =>
    load(builtins.find((b) => b.file === `${name}.yaml`)!.yaml) as Src
  const st = (s: Src, id: string): Src => s.stations.find((x: Src) => x.id === id)
  const cases: Array<[string, 'default' | 'toolchain', (s: Src) => void, ('builtin' | 'admin')?]> =
    [
      ['V-02', 'toolchain', (s) => (s.colour = 'blue')],
      ['V-03', 'toolchain', () => undefined, 'admin'],
      ['V-04', 'toolchain', (s) => s.stations.push({ ...st(s, 'done') })],
      ['V-05', 'toolchain', (s) => (s.start.entry = 'author')],
      ['V-06', 'toolchain', (s) => (s.transitions[0].signal = 'no-such-signal')],
      [
        'V-07',
        'toolchain',
        (s) => s.signals.push({ name: 'x-signal', emitter: { stationRole: 'nobody' } }),
      ],
      [
        'V-08',
        'toolchain',
        (s) => (st(s, 'triage').phases[0].gates[0].check.plugin.plugin = 'pkt/check/nope'),
      ],
      ['V-09', 'toolchain', (s) => (s.start.admit[0].plugin = 'pkt/rule/nope')],
      [
        'V-10',
        'toolchain',
        (s) =>
          st(s, 'triage').inputs.push({
            name: 'l',
            source: { plugin: 'core/source/ledger', params: {} },
          }),
      ],
      [
        'V-12',
        'toolchain',
        (s) =>
          (st(s, 'triage').inputs = st(s, 'triage').inputs.filter(
            (i: Src) => i.name !== 'evidence',
          )),
      ],
      [
        'V-13',
        'default',
        (s) => s.transitions.push({ from: '*', signal: 'level-passed', to: 'aborted' }),
      ],
      ['V-14', 'toolchain', (s) => (s.transitions[0].to = 'nowhere')],
      [
        'V-15',
        'toolchain',
        (s) => s.transitions.push({ from: 'triage', signal: 'accepted', to: 'config' }),
      ],
      ['V-16', 'default', (s) => (s.transitions[1].when = { plugin: 'pkd/rule/docs-eligible' })],
      [
        'V-17',
        'toolchain',
        (s) =>
          (st(s, 'triage').phases[0].onAbsent = { default: 'red', byReason: { threw: 'notRun' } }),
      ],
      ['V-18', 'toolchain', (s) => (st(s, 'config').phases[1].rank = 0)],
      ['V-19', 'toolchain', (s) => (st(s, 'triage').phases[0].mode = 'collectAll')],
      ['V-20', 'toolchain', (s) => (st(s, 'triage').phases[0].gates[0].check.runsIn = 'workspace')],
      ['V-21', 'toolchain', (s) => delete st(s, 'author').locator],
      ['V-22', 'toolchain', (s) => (st(s, 'author').routing[0].target = 'done')],
      ['V-23', 'toolchain', (s) => (st(s, 'triage').phases[0].worker.fanout = 'units')],
      ['V-24', 'default', (s) => delete st(s, 'docs').pendingItems],
      [
        'V-25',
        'toolchain',
        (s) =>
          st(s, 'config').effects.push({
            name: 'led',
            effector: { plugin: 'pkd/effector/repo-set' },
            onFail: 'ignore',
          }),
      ],
      ['V-26', 'toolchain', (s) => (st(s, 'author').effects[0].when = { onPhase: 'nope' })],
      ['V-27', 'toolchain', (s) => (st(s, 'triage').phases[0].worker.agent = 'ghost-agent')],
      ['V-28', 'toolchain', (s) => (s.manualIntervention.policy.signers = [])],
      ['V-29', 'toolchain', (s) => delete st(s, 'triage').phases[0].gates[1].human.boundTo],
      ['V-30', 'toolchain', (s) => (s.holdRelease.policies.failure.actions.answer = {})],
      [
        'V-31',
        'default',
        (s) => (st(s, 'qa').ledgers.find((l: Src) => l.name === 'false-positive').writers = []),
      ],
      ['V-32', 'toolchain', (s) => (st(s, 'triage').counters[0].event = 'coffee-break')],
      ['V-33', 'toolchain', (s) => (st(s, 'triage').counters[0].skip = ['agent'])],
      [
        'V-34',
        'toolchain',
        (s) => st(s, 'triage').counters.push({ ...st(s, 'triage').counters[0] }),
      ],
      ['V-35', 'toolchain', (s) => (st(s, 'config').deadline.onExpire = 'approve')],
      ['V-36', 'default', (s) => (s.repeats[0].progress.ledger = 'nope')],
      ['V-37', 'toolchain', (s) => (st(s, 'config').phases[0].safePoint = true)],
      ['V-38', 'default', (s) => (s.holdRelease.targets[3].target = { station: 'done' })],
      ['V-40', 'default', (s) => (s.multiRepo.memberEntry = 'done')],
      ['V-41', 'toolchain', (s) => (s.stationRoles[0].traits.ticketProjection = 'Triage')],
      ['V-42', 'toolchain', (s) => (s.dispatchHold.toggle.accountRoles = [])],
      ['V-43', 'toolchain', (s) => (st(s, 'author').effects[0].throttle = 'nope')],
      [
        'V-44',
        'toolchain',
        (s) => (s.transitions = s.transitions.filter((t: Src) => t.to !== 'done')),
      ],
      [
        'V-45',
        'toolchain',
        (s) => (s.transitions = s.transitions.filter((t: Src) => t.to !== 'author')),
      ],
      ['V-46', 'default', (s) => (st(s, 'qa').outcomeSignals = { accepted: 'level-passed' })],
      ['V-47', 'toolchain', (s) => (st(s, 'triage').budget = { tokens: -1 })],
      ['V-48', 'default', (s) => st(s, 'spec').phases[0].gates[5].panel.select.core.push('ghost')],
      ['V-50', 'toolchain', (s) => (st(s, 'author').effects[0].name = 'sendback')],
      ['V-51', 'default', (s) => (s.stationRoles[1].traits.ticketProjection = 'Specifying')],
      ['V-52', 'toolchain', (s) => (st(s, 'author').effects[0].name = 'trigger')],
      [
        'V-53',
        'default',
        (s) =>
          (st(s, 'qa').phases.find((p: Src) => p.name === 'review-pass').gates[0].force = 'gating'),
      ],
      [
        'V-54',
        'default',
        (s) => (st(s, 'done').eligible = { rule: { plugin: 'pkd/rule/docs-eligible' } }),
      ],
      ['V-55', 'toolchain', (s) => (st(s, 'triage').phases[0].gates[0].check.baseline = true)],
      ['V-56', 'default', (s) => (st(s, 'review').phases[0].worker.detached = false)],
      [
        'V-57',
        'default',
        (s) =>
          s.transitions.push({
            from: 'implement',
            signal: 'ci-attention',
            to: 'plan',
            charge: { counter: 'readiness-sendback' },
          }),
      ],
      [
        'V-58',
        'default',
        (s) => s.signals.push({ name: 'idle-fact', emitter: 'global', unmatched: 'record' }),
      ],
      ['V-59', 'toolchain', (s) => (st(s, 'author').effects[1].when = 'onAct')],
      [
        'V-60',
        'default',
        (s) => (st(s, 'review').phases[1].gates[0].human.boundTo.facts = ['ghost']),
      ],
      ['V-61', 'default', (s) => (st(s, 'plan').escalationTargets = { level2: 'qa' })],
      [
        'V-62',
        'default',
        (s) =>
          (st(s, 'qa').phases.find((p: Src) => p.name === 'readiness').gates[0].panel.lateVerdicts =
            'drop'),
      ],
      [
        'V-63',
        'default',
        (s) => (st(s, 'docs').effects[0].onFail.byReason['credential-rejected'] = 'refuse'),
      ],
      [
        'V-64',
        'toolchain',
        (s) => (st(s, 'triage').phases[0].gates[1].when.params.key = 'approval.nope'),
      ],
      ['V-65', 'default', (s) => (s.holdRelease.targets[3].effect = 'nope')],
      ['V-66', 'toolchain', (s) => (s.effects = [])],
      ['V-67', 'toolchain', (s) => (st(s, 'author').inputs[2].phase = 'nope')],
      // read order: ci is produced by open-toolchain-mr (onPhase author, open-mr factsOut); reading it in author is too early
      ['V-67', 'toolchain', (s) => (st(s, 'author').inputs[2].phase = 'author')],
      ['V-68', 'default', (s) => delete st(s, 'review').outcomeSignals], // Fix-1: review without human-approved
      ['V-69', 'toolchain', (s) => (s.manualIntervention.policy.actions.clear = {})],
      [
        'V-70',
        'toolchain',
        (s) => (st(s, 'triage').failureClasses = [{ class: 'agent', disposition: 'holdAtOnce' }]),
      ],
      ['V-71', 'toolchain', (s) => (st(s, 'triage').routing[0].charge = false)],
      ['V-72', 'default', (s) => (st(s, 'implement').phases[0].worker.carryOver = true)],
      [
        'V-73',
        'default',
        (s) =>
          s.transitions.push({
            from: 'qa',
            signal: 'ci-attention',
            to: 'release-gate',
            charge: { counter: 'downstream-sendback' },
          }),
      ],
      ['V-74', 'toolchain', (s) => (s.start.repoBinding = 'required')],
      [
        'V-75',
        'default',
        (s) => (st(s, 'spec').clarification = { mode: 'levels', search: 'nope' }),
      ],
      ['V-01', 'toolchain', (s) => (s.schemaVersion = 2)],
    ]
  const failures: string[] = []
  for (const [rule, which, mutate, origin] of cases) {
    const s = base(which)
    mutate(s)
    const ev = await reg.evaluate(dump(s), origin ?? 'builtin')
    if (!ev.errors.some((e) => e.rule === rule))
      failures.push(`${rule}: got ${JSON.stringify(ev.errors.map((e) => e.rule))}`)
  }
  {
    const ev = await reg.evaluate('a: [unclosed', 'admin')
    if (ev.errors[0]?.rule !== 'V-01') failures.push('V-01 (YAML)')
  }
  assert.deepEqual(
    failures,
    [],
    `counter-examples not refused with their rule:\n${failures.join('\n')}`,
  )
  console.log(`pure part ok: 2 built-ins golden, ${cases.length + 1} counter-examples refused`)

  // ---------- DB part
  if (!process.env.DB_HOST) return skipPart('wfr DB part (no DB_HOST)')
  await withScratchSchema(async (pool) => {
    const brokenDir = mkdtempSync(join(tmpdir(), 'wfr-broken-'))
    try {
      await dbPart(pool, ph, base, brokenDir)
    } finally {
      rmSync(brokenDir, { recursive: true, force: true })
    }
  })
}

async function dbPart(
  pool: Pool,
  ph: PluginHost,
  base: (name: 'default' | 'toolchain') => Src,
  brokenDir: string,
): Promise<void> {
  await applySchemas(pool, ['wfr', 'wfr.retention'])
  const alerts: string[] = []
  const db = new WorkflowRegistry({
    pool,
    ph,
    agents,
    identity,
    alerts: {
      raise: async (subject) => (
        alerts.push(`raise ${subject}`),
        { alertId: `alert-${alerts.length}` }
      ),
      recover: async (subject) => alerts.push(`recover ${subject}`),
    },
    builtinSourcesDir: BUILTIN_DIR,
  })
  const first = await db.reseedBuiltins()
  assert.deepEqual(
    first.map((r) => r.kind),
    ['published', 'published'],
  )
  const again = await db.reseedBuiltins()
  assert.deepEqual(
    again.map((r) => r.kind),
    ['unchanged', 'unchanged'],
  )
  // A built-in that validates again supersedes the earlier quarantined built-in source of its name.
  const brokenTc = base('toolchain')
  brokenTc.transitions[0].to = 'nowhere'
  writeFileSync(join(brokenDir, 'toolchain.yaml'), dump(brokenTc))
  const brokenDb = new WorkflowRegistry({
    pool,
    ph,
    agents,
    identity,
    alerts: null,
    builtinSourcesDir: brokenDir,
  })
  assert.deepEqual(
    (await brokenDb.reseedBuiltins()).map((r) => r.kind),
    ['quarantined'],
  )
  assert.deepEqual(
    (await db.reseedBuiltins()).map((r) => r.kind),
    ['unchanged', 'unchanged'],
  )
  const openQ = await pool.query(
    `select 1 from version_quarantine where name = 'toolchain' and state = 'open'`,
  )
  assert.equal(openQ.rowCount, 0, 'superseded built-in quarantine closed')
  const ref = { name: 'default', version: 1 }
  const v1 = await db.get(ref)
  assert.equal(v1.contentHash, (first[0] as { contentHash: string }).contentHash)
  assert.equal(await db.hasStation(ref, 'qa'), true)
  assert.equal(await db.hasStation(ref, 'nope'), false)
  await assert.rejects(db.get({ name: 'default', version: 99 }), /unknown workflow version/)

  // Q-012: a broken Admin version is quarantined; the active version is untouched
  const adminSrc = base('toolchain')
  adminSrc.name = 'wfrcheck'
  adminSrc.start.repoBinding = 'required'
  adminSrc.start.admit = [{ plugin: 'pkd/rule/repo-has-binding' }]
  const okPub = await db.publish({ yaml: dump(adminSrc), by: 'user:alice', origin: 'admin' })
  assert.equal(okPub.kind, 'published', JSON.stringify(okPub))
  const broken = base('toolchain')
  broken.name = 'wfrcheck'
  broken.transitions[0].to = 'nowhere'
  const q = await db.publish({ yaml: dump(broken), by: 'user:alice', origin: 'admin' })
  assert.equal(q.kind, 'quarantined')
  assert.equal((await db.active('wfrcheck'))!.ref.version, 1)
  assert.ok(alerts.includes('raise workflow:wfrcheck'))
  const list = await db.list()
  assert.equal(list.find((l) => l.name === 'wfrcheck')!.quarantined, 1)
  await db.dismissQuarantine((q as { sourceId: string }).sourceId, 'user:alice', 'test')
  assert.equal((await db.list()).find((l) => l.name === 'wfrcheck')!.quarantined, 0)

  // concurrency: two publishes of the same name → versions n and n+1, one active
  const a = { ...adminSrc, description: 'A' }
  const b = { ...adminSrc, description: 'B' }
  const [ra, rb] = await Promise.all([
    db.publish({ yaml: dump(a), by: 'user:alice', origin: 'admin' }),
    db.publish({ yaml: dump(b), by: 'user:alice', origin: 'admin' }),
  ])
  const versions = [ra, rb].map((r) => (r.kind === 'published' ? r.ref.version : -1)).sort()
  assert.deepEqual(versions, [2, 3])
  const { rows } = await pool.query(
    `select count(*)::int as n from workflow_version where name = 'wfrcheck' and state = 'active'`,
  )
  assert.equal(rows[0].n, 1)
  // WI-1 in the database
  await assert.rejects(
    pool.query(
      `update workflow_version set content_hash = 'x' where name = 'wfrcheck' and version = 1`,
    ),
    /append-only/,
  )

  const pin = await db.checkPinned([ref, { name: 'wfrcheck', version: 1 }])
  assert.equal(pin.failing.length, 0, JSON.stringify(pin.failing))
  assert.equal(pin.changed.length, 0)
  assert.deepEqual(pin.uncoveredSchemaVersions, [])
  console.log(
    'DB part ok: reseed idempotent, quarantine isolated, concurrent publish serialised, WI-1 enforced',
  )
}

main().then(
  () => console.log('wfr selfcheck passed'),
  (err) => {
    console.error(err)
    process.exit(1)
  },
)
