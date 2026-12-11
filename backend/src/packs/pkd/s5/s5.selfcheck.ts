// Runnable selfcheck for the S5 plugins (pure; no database). Run from backend/ with required env/DB:
//   cd backend && npx ts-node --transpile-only src/packs/pkd/s5/s5.selfcheck.ts
// Plugins run through PluginHost, so PH's contract checks apply to every result.
import assert from 'node:assert/strict'
import '../../../visit/ph/core-plugins'
import { makeFactBag, PluginHost } from '../../../visit/ph/plugin-host'
import type {
  EffectRequest,
  FactTypeName,
  FactValue,
  InvocationMeta,
  JsonValue,
  PluginId,
  SourceRequest,
} from '../../../visit/ph/sdk'
import { PACK_MANIFESTS } from '../../workflows/manifests'
import { registerPkdPlugins } from '../index'
import { S5_PLUGINS } from './index'
import { releaseLedgerWrites } from './ledger'

const meta: InvocationMeta = {
  runId: 'r1',
  entryKey: 'e1',
  attemptId: null,
  correlationId: 'run:r1',
  now: '2026-11-29T10:00:00Z',
}
const content = (type: string, value: unknown): FactValue => ({
  state: 'content',
  type: type as FactTypeName,
  value: value as JsonValue,
})
const factsIn = (id: string) =>
  (PACK_MANIFESTS.find((m) => m.id === id) as { factsIn: FactTypeName[] }).factsIn
const ok = <T>(value: T) => ({ kind: 'content' as const, value })

const LADDER = [
  { index: 0, env: 'staging', needsGo: false, probes: ['health', 'sync'] },
  { index: 1, env: 'production', needsGo: true, probes: ['health', 'sync'] },
]
const MERGE = 'm1'
const ledger = (entries: unknown[]) =>
  content('core.ledger@1', {
    name: 'release',
    entries: entries.map((payload, i) => ({
      key: `k${i}`,
      payload,
      updatedAt: `2026-11-29T0${i}:00:00Z`,
    })),
  })

async function main(): Promise<void> {
  registerPkdPlugins()
  // PI-5: no S5 plugin can write anywhere, least of all to a deploy port.
  for (const p of S5_PLUGINS) {
    const ports = (p.manifest as { ports?: string[] }).ports ?? []
    assert.ok(
      ports.every((x) => x.endsWith('.read')),
      `${p.manifest.id} only reads`,
    )
  }

  let deployments: unknown[] = []
  let ladderRaw: unknown = LADDER
  const host = new PluginHost(
    {
      'configRepo.read': {
        readLadder: async () => ok(ladderRaw),
        readRuntimeBinding: async () => ({ kind: 'absent', why: 'no binding' }),
      },
      'deployObservation.read': {
        readDeployments: async () => ok(deployments),
        readProbe: async () =>
          ok({
            env: 'staging',
            app: 'app',
            health: 'Healthy',
            sync: 'Synced',
            operationPhase: null,
            revision: MERGE,
          }),
      },
    },
    null,
  )
  const loaded = await host.loadCatalogue({})
  assert.equal(
    loaded.refused.filter((i) => i.at.startsWith('pkd/')).length,
    0,
    JSON.stringify(loaded.refused),
  )

  const req = (params: unknown): SourceRequest => ({
    meta,
    run: { id: 'r1', ticket: { system: 'jira', key: 'HD-1' }, repo: 'grp/app', planId: null },
    visit: { entryKey: 'e1', station: 'release', n: 1, reentry: false },
    unit: null,
    ref: { kind: 'merged', sha: MERGE },
    params: params as JsonValue,
    deadline: '2026-11-29T11:00:00Z',
    signal: new AbortController().signal,
  })
  const source = (id: string, params: unknown = {}) =>
    host.invokeSource(id as PluginId, req(params))
  const rule = (id: string, facts: FactValue[], params: JsonValue = null) => {
    const r = host.evalRule(id as PluginId, makeFactBag(facts, factsIn(id)), params)
    assert.equal(r.kind, 'value', `${id} evaluates: ${JSON.stringify(r)}`)
    return (r as { value: boolean }).value
  }
  const check = (id: string, facts: FactValue[]) =>
    host.invokeCheck(id as PluginId, {
      meta,
      artifacts: [],
      facts: makeFactBag(facts, factsIn(id)),
      tree: { hash: 't', scope: 'none' },
    }) as {
      kind: string
      passed?: boolean
      findings?: Array<{ fault: string; severity: string }>
    }

  // ---- ladder: an array (Repeat over); never [] (F-222); production never below staging
  const l = await source('pkd/source/ladder')
  assert.ok(l.state === 'content' && Array.isArray(l.value) && l.value.length === 2)
  ladderRaw = []
  assert.equal(
    (await source('pkd/source/ladder')).state,
    'failed',
    'an empty ladder is failed, never []',
  )
  ladderRaw = [LADDER[1], { ...LADDER[0], index: 2 }]
  assert.equal(
    (await source('pkd/source/ladder')).state,
    'failed',
    'staging above production is refused',
  )
  ladderRaw = LADDER

  // ---- deploy records: the newest deployment decides; another revision waits (K-369)
  const level = { level: LADDER[0] }
  deployments = [{ env: 'staging', app: 'app', id: '7', commit: 'old', result: 'success' }]
  const waiting = await source('pkd/source/deploy-records', level)
  assert.ok(
    waiting.state === 'failed' && waiting.reason.name === 'deploy-not-observed',
    'another revision is not our deploy',
  )
  assert.equal(
    waiting.state === 'failed' && waiting.failureClass,
    'infra-resumable',
    'Hold(awaiting), released by the sweep',
  )
  deployments = [
    ...deployments,
    { env: 'staging', app: 'app', id: '8', commit: MERGE, result: 'success' },
  ]
  const deployed = await source('pkd/source/deploy-records', level)
  assert.ok(
    deployed.state === 'content' && (deployed.value as { status: string }).status === 'synced',
  )
  assert.equal(rule('pkd/rule/level-deployed', [deployed]), true)
  assert.equal(
    (await source('pkd/source/deploy-records', {})).state,
    'failed',
    'no Repeat level: fail closed, never guessed',
  )
  const probes = await source('pkd/source/probes', level)
  assert.equal(probes.state, 'content')

  // ---- level outcome: deploy failed > probe red > passed; absent probe is red (K-371); fault environment
  const rec = (status: string) =>
    content('pkd.deploy-record@1', {
      level: 0,
      env: 'staging',
      mergeSha: MERGE,
      observedAt: meta.now,
      status,
      build: '8',
      before: null,
    })
  const pr = (passed: boolean) =>
    content('pkd.probe-result@1', {
      level: 0,
      env: 'staging',
      probes: [
        { probe: 'health', passed, at: meta.now },
        { probe: 'sync', passed: true, at: meta.now },
      ],
    })
  const lad = content('pkd.ladder@1', LADDER)
  assert.equal(check('pkd/check/level-outcome', [rec('synced'), pr(true), lad]).passed, true)
  const probeRed = check('pkd/check/level-outcome', [rec('synced'), pr(false), lad])
  assert.equal(probeRed.passed, false)
  assert.equal(
    probeRed.findings?.[0].fault,
    'environment',
    'a level failure is the environment, never a code defect',
  )
  const both = check('pkd/check/level-outcome', [rec('failed'), pr(false), lad])
  assert.ok(
    both.passed === false && /deploy/.test(JSON.stringify(both.findings)),
    'deploy failure outranks a red probe',
  )
  const absent: FactValue = {
    state: 'absent',
    type: 'pkd.probe-result@1' as FactTypeName,
    why: 'none',
  }
  assert.equal(
    check('pkd/check/level-outcome', [rec('synced'), absent, lad]).passed,
    false,
    'no probe result is red',
  )
  const early = check('pkd/check/deploy-before-go', [rec('synced'), ledger([])])
  assert.ok(
    early.passed === true && early.findings?.length === 1,
    'a deploy before go is advisory, never blocking',
  )

  // ---- go binding (K-366, K-367)
  const released0 = { mergeSha: MERGE, level: 0, released: { at: '2026-11-29T01:00:00Z' } }
  assert.equal(
    rule('pkd/rule/previous-level-released', [lad, ledger([])]),
    true,
    'the bottom level has no level below',
  )
  assert.equal(
    rule('pkd/rule/previous-level-released', [lad, ledger([released0])]),
    true,
    'production after staging released',
  )
  assert.equal(
    rule('pkd/rule/previous-level-released', [
      lad,
      ledger([released0, { mergeSha: MERGE, level: 1, rolledBack: true }]),
    ]),
    true,
  )
  assert.equal(
    rule('pkd/rule/previous-level-released', [
      lad,
      ledger([released0, { ...released0, released: null, rolledBack: true }]),
    ]),
    true,
    'staging rolled back: the merge stands on staging again, whose own level below is none',
  )
  const allReleased = ledger([
    released0,
    { mergeSha: MERGE, level: 1, released: { at: '2026-11-29T02:00:00Z' } },
  ])
  assert.equal(
    rule('pkd/rule/previous-level-released', [lad, allReleased]),
    false,
    'nothing left to release, no go',
  )
  assert.equal(
    rule('pkd/rule/previous-level-released', [
      lad,
      { state: 'absent', type: 'core.ledger@1' as FactTypeName, why: 'x' },
    ]),
    false,
    'an unread ledger never admits',
  )
  assert.equal(
    rule('pkd/rule/level-needs-go', [lad, content('core.run@1', { repeat: { index: 1 } })]),
    true,
  )
  assert.equal(
    rule('pkd/rule/level-needs-go', [lad, content('core.run@1', { repeat: { index: 0 } })]),
    false,
  )
  assert.equal(
    rule('pkd/rule/level-needs-go', [lad, content('core.run@1', {})]),
    true,
    'an unnamed level asks a person',
  )
  assert.equal(
    rule('pkd/rule/binding-absent', [
      { state: 'absent', type: 'pkd.runtime-binding@1' as FactTypeName, why: 'x' },
    ]),
    true,
  )
  assert.equal(
    rule('pkd/rule/config-switch', [content('core.config@1', { advanceWithoutBinding: true })], {
      key: 'advanceWithoutBinding',
    }),
    true,
  )
  assert.equal(
    rule('pkd/rule/config-switch', [content('core.config@1', {})], {
      key: 'advanceWithoutBinding',
    }),
    false,
  )
  // advance-allowed (F-209): sensitive paths block a manual advance out of review, unless switched off
  const diffOf = (path: string) =>
    content('pkd.diff@1', { files: [{ path, status: 'modified', added: 1, removed: 0 }] })
  const policy = content('pkd.path-policy@1', {
    sensitive: ['secrets/**'],
    ui: [],
    protected: [],
    ci: [],
  })
  const atReview = content('core.run@1', { station: 'review' })
  assert.equal(
    rule('pkd/rule/advance-allowed', [
      atReview,
      diffOf('secrets/key.ts'),
      policy,
      content('core.config@1', {}),
    ]),
    false,
  )
  assert.equal(
    rule('pkd/rule/advance-allowed', [
      atReview,
      diffOf('src/a.ts'),
      policy,
      content('core.config@1', {}),
    ]),
    true,
  )
  assert.equal(
    rule('pkd/rule/advance-allowed', [
      atReview,
      diffOf('secrets/key.ts'),
      policy,
      content('core.config@1', { sensitivePathsBlockAdvance: false }),
    ]),
    true,
  )
  assert.equal(
    rule('pkd/rule/advance-allowed', [
      content('core.run@1', { station: 'qa' }),
      diffOf('secrets/key.ts'),
      policy,
      content('core.config@1', {}),
    ]),
    true,
  )
  assert.equal(
    rule('pkd/rule/advance-allowed', [
      atReview,
      { state: 'absent', type: 'pkd.diff@1' as FactTypeName, why: 'x' },
      policy,
      content('core.config@1', {}),
    ]),
    false,
    'an unread diff refuses',
  )
  const bindingProbe = await source('pkd/source/runtime-binding', { mode: 'probe' })
  assert.equal(bindingProbe.state, 'absent', 'mode probe states the absence')
  const bindingAwait = await source('pkd/source/runtime-binding', { mode: 'await' })
  assert.ok(
    bindingAwait.state === 'failed' && bindingAwait.reason.name === 'binding-not-active',
    'mode await waits',
  )

  // ---- release Ledger writes: keyed by merge and level; confirm-without-binding marks the go
  const eff = (params: unknown): EffectRequest => ({
    meta,
    idempotencyKey: 'i1',
    subject: { runId: 'r1', planId: null },
    entryKey: 'e1',
    conclusion: null,
    artifact: null,
    params: params as JsonValue,
    expectVersion: null,
    deadline: meta.now,
    signal: new AbortController().signal,
  })
  const go = releaseLedgerWrites(
    eff({
      ledger: 'release',
      entry: 'go',
      actionRecord: {
        gate: 'confirm-without-binding',
        actor: 'ops1',
        boundFacts: {
          'ci-merge': { sha: MERGE },
          ladder: LADDER,
          'release-ledger': { entries: [{ payload: released0 }] },
        },
      },
    }),
  )
  assert.deepEqual(
    go[0].keyParts,
    { mergeSha: MERGE, level: '1' },
    'go binds to where the merge stands',
  )
  assert.equal(
    (go[0].payload as { go: { withoutBinding: boolean; by: string } }).go.withoutBinding,
    true,
  )
  assert.equal(rule('pkd/rule/confirmed-without-binding', [ledger([go[0].payload])]), true)
  const rel = releaseLedgerWrites(
    eff({ ledger: 'release', entry: 'released', level: LADDER[0], run: { mergeSha: MERGE } }),
  )
  assert.deepEqual(rel[0].keyParts, { mergeSha: MERGE, level: '0' })
  assert.throws(
    () => releaseLedgerWrites(eff({ ledger: 'release', entry: 'released' })),
    /cannot name its key/,
  )

  console.log(`s5 selfcheck OK (${S5_PLUGINS.length} plugins)`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
