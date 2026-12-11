// Runnable selfcheck for the S3 `qa` and S4 `review` PKD plugins (pure; port fakes, no database). Run from backend/ with required env/DB:
//   cd backend && npx ts-node --transpile-only src/packs/pkd/s3/s3.selfcheck.ts
// Every plugin runs through PluginHost, so each result also passes PH's contract checks.
import assert from 'node:assert/strict'
import { bindingBranchOf, TOOLCHAIN_IMAGE_REPO, toolchainBranchOf } from '../../lib/toolchain-refs'
import '../../../visit/ph/core-plugins'
import '../../../visit/jdg/core-sources'
import { Catalogue, registeredPlugins } from '../../../visit/ph/catalogue'
import { makeFactBag, PluginHost } from '../../../visit/ph/plugin-host'
import type {
  EffectRequest,
  FactTypeName,
  FactValue,
  InvocationMeta,
  JsonValue,
  PluginId,
  SourceRequest,
  Verdict,
} from '../../../visit/ph/sdk'
import { makeFinding } from '../../../visit/ph/sdk'
import { PACK_MANIFESTS } from '../../workflows/manifests'
import { registerPkdPlugins } from '../index'
import { changeOf } from '../../../visit/vex/visit-executor.service'
import { quarantineChanges, samplesBySource } from './effectors'

const meta: InvocationMeta = {
  runId: 'r1',
  entryKey: 'e1',
  attemptId: 'a1',
  correlationId: 'run:r1',
  now: '2026-11-29T00:00:00Z',
}
const content = (type: string, value: unknown): FactValue => ({
  state: 'content',
  type: type as FactTypeName,
  value: value as JsonValue,
})
const factsIn = (id: string) =>
  (PACK_MANIFESTS.find((m) => m.id === id) as { factsIn?: FactTypeName[] }).factsIn ?? []
const enc = (s: string) => new TextEncoder().encode(s)
const run = (profileKey: string, report: unknown, exitCode = 1) =>
  content('core.command-run@1', {
    profileKey,
    exitCode,
    outputs: [{ path: 'report.json', content: JSON.stringify(report) }],
    oom: false,
    evicted: false,
    ref: 'abc',
  })

let ciRecord: unknown = null
let ciSel: unknown = null
let liveHead = 'h1'
let mergeOutcome: unknown = {
  kind: 'applied',
  value: { mergeSha: 'm1' },
  confirmedByReadBack: false,
}
const mergeCalls: Array<{ expect: string }> = []
const pushes: Array<{ req: { fromRef: string; toRef: string }; expect?: string }> = []
const openMr = {
  project: 'g/app',
  iid: 7,
  title: 'HD-1 export',
  description: '',
  state: 'opened',
  draft: false,
  sourceBranch: 'feat/HD-1',
  targetBranch: 'main',
  headSha: 'abcdef1234',
  mergeCommitSha: null,
  hasConflicts: false,
  webUrl: 'u',
  updatedAt: '2026-11-29',
}
const ports = {
  'ciCause.read': {
    read: async () => ({ kind: 'absent', why: 'not-yet' }),
    current: async (sel: unknown) => (
      (ciSel = sel),
      ciRecord ? { kind: 'content', value: ciRecord } : { kind: 'absent', why: 'not-yet' }
    ),
  },
  'gitHost.read': {
    listMrs: async () => ({ kind: 'content', value: [openMr] }),
    readApprovals: async () => ({
      kind: 'content',
      value: { approved: true, approvedBy: ['alice'], approvedSinceLastPush: ['alice'] },
    }),
    readPipelines: async () => ({
      kind: 'content',
      value: [{ id: 9, sha: 'abcdef1234', status: 'success', createdAt: 'x' }],
    }),
    readMr: async () => ({
      kind: 'content',
      value: {
        project: 'g/app',
        iid: 7,
        title: 'HD-1 export',
        headSha: liveHead,
        state: 'opened',
        mergeCommitSha: null,
      },
    }),
  },
  'gitHost.git': {
    pushNormalised: async (req: { fromRef: string; toRef: string }, w: { expect?: string }) => (
      pushes.push({ req, expect: w.expect }),
      { kind: 'applied', value: { headSha: 'f00' }, confirmedByReadBack: false }
    ),
    confirm: async () => ({ kind: 'content', value: { applied: true } }),
  },
  'gitHost.write': {
    merge: async (_ref: unknown, w: { expect: string }) => (mergeCalls.push(w), mergeOutcome),
    confirm: async () => ({ kind: 'content', value: { applied: false } }),
  },
}

async function main(): Promise<void> {
  registerPkdPlugins()
  const { refused } = Catalogue.build(registeredPlugins())
  assert.deepEqual(
    refused.filter((i) => i.at.startsWith('pkd/')),
    [],
    'no PKD plugin refused (incl. ci-not-conclusive awaits ci-conclusive)',
  )
  const host = new PluginHost(ports as never, null)
  await host.loadCatalogue({})

  const check = (
    id: string,
    facts: FactValue[],
    artifacts: Array<{ type: string; body: unknown }> = [],
  ) =>
    host.invokeCheck(id as PluginId, {
      meta,
      artifacts: artifacts.map((a) => ({
        type: a.type as never,
        version: 1,
        hash: 'h',
        body: a.body as JsonValue,
      })),
      facts: makeFactBag(facts, factsIn(id)),
      tree: { hash: 't', scope: 'whole' },
    }) as {
      kind: string
      passed?: boolean
      reason?: string
      findings?: Array<{ fault: string; kind?: string }>
      facts?: FactValue[]
    }
  const rule = (id: string, facts: FactValue[], params: JsonValue = null) => {
    const r = host.evalRule(id as PluginId, makeFactBag(facts, factsIn(id)), params)
    assert.equal(r.kind, 'value', `${id} evaluates`)
    return (r as { value: boolean }).value
  }
  const sreq = (params: JsonValue): SourceRequest => ({
    meta,
    run: { id: 'r1', ticket: { system: 'jira', key: 'HD-1' }, repo: 'g/app', planId: null },
    visit: { entryKey: 'e1', station: 'qa', n: 1, reentry: false },
    unit: null,
    ref: { kind: 'change', sha: 'h1' },
    params,
    deadline: '2026-11-29T00:01:00Z',
    signal: new AbortController().signal,
  })

  // ---- S3 ci-cause Source (K-166/K-167): non-conclusive causes and no attribution wait; plain read is absent
  ciRecord = { sha: 'h1', pipelineId: 5, cause: 'infra', jobs: [], attributedAt: 'x' }
  const infra = await host.invokeSource(
    'pkd/source/ci-cause',
    sreq({ of: 'mrHead', requireConclusive: true }),
  )
  assert.equal(infra.state === 'failed' && infra.reason.name, 'ci-not-conclusive')
  assert.equal(
    infra.state === 'failed' && infra.failureClass,
    'infra-resumable',
    'Hold(awaiting), not config',
  )
  ciRecord = null
  assert.equal(
    (await host.invokeSource('pkd/source/ci-cause', sreq({ of: 'mrHead' }))).state,
    'absent',
    'unattributed without requireConclusive is absent (K-159)',
  )
  const noCi = await host.invokeSource('pkd/source/ci-cause', sreq({ requireConclusive: true }))
  assert.equal(
    noCi.state === 'failed' && noCi.reason.name,
    'ci-not-conclusive',
    'absence never passes (PI-4)',
  )

  // ---- of: toolchainMr / bindingMr name the PKT MR by project + source branch, not the Run's repository
  ciRecord = { sha: 'th', pipelineId: 9, mrIid: 3, cause: 'green', jobs: [], attributedAt: 'x' }
  assert.equal(
    (
      await host.invokeSource(
        'pkd/source/ci-cause',
        sreq({ of: 'toolchainMr', requireConclusive: true }),
      )
    ).state,
    'content',
  )
  assert.deepEqual(ciSel, {
    project: TOOLCHAIN_IMAGE_REPO,
    of: 'mrHead',
    sha: null,
    sourceBranch: toolchainBranchOf('r1'),
  })
  const prevCfg = process.env.HARNESS_CONFIG_REPO
  delete process.env.HARNESS_CONFIG_REPO
  const noCfg = await host.invokeSource('pkd/source/ci-cause', sreq({ of: 'bindingMr' }))
  assert.ok(
    noCfg.state === 'failed' && noCfg.reason.name === 'port-unconfigured',
    'no configuration repository: unconfigured, never the Run repo',
  )
  process.env.HARNESS_CONFIG_REPO = 'cfg/repo'
  await host.invokeSource('pkd/source/ci-cause', sreq({ of: 'bindingMr' }))
  assert.deepEqual(ciSel, {
    project: 'cfg/repo',
    of: 'mrHead',
    sha: null,
    sourceBranch: bindingBranchOf('r1'),
  })
  if (prevCfg === undefined) delete process.env.HARNESS_CONFIG_REPO
  else process.env.HARNESS_CONFIG_REPO = prevCfg
  ciRecord = null

  // ---- ci-verdict, ci-conclusive, Deriver: only code sends back
  const ci = (cause: string, sha = 'h1') =>
    content('pkd.ci-cause@1', {
      sha,
      pipelineId: 5,
      cause,
      jobs: [{ name: 'test', status: 'failed' }],
      attributedAt: 'x',
    })
  assert.equal(check('pkd/check/ci-verdict', [ci('green')]).passed, true)
  const code = check('pkd/check/ci-verdict', [ci('code')])
  assert.ok(
    code.passed === false && code.findings?.[0].fault === 'implementation',
    'code is red, fault implementation (→ S2)',
  )
  assert.equal(rule('pkd/rule/ci-conclusive', [ci('unclear')]), false)
  assert.equal(rule('pkd/rule/ci-conclusive', [ci('code')]), true)
  const sig = host.invokeDeriver('pkd/deriver/ci-cause', {
    meta,
    facts: makeFactBag([ci('code')], ['pkd.ci-cause@1' as FactTypeName]),
    run: { id: 'r1', station: 'review', lastEventKey: null },
  }) as { kind: string; signals: Array<{ signal: string; eventKey: string }> }
  assert.deepEqual(
    sig.signals.map((s) => s.eventKey),
    ['ci-code-red:5:h1', 'ci-attributed:5:h1'],
  )
  const att = host.invokeDeriver('pkd/deriver/ci-cause', {
    meta,
    facts: makeFactBag([ci('infra')], ['pkd.ci-cause@1' as FactTypeName]),
    run: { id: 'r1', station: 'qa', lastEventKey: null },
  }) as { signals: Array<{ signal: string }> }
  assert.deepEqual(
    att.signals.map((s) => s.signal),
    ['ci-attention', 'ci-attributed'],
    'infra never sends back (F-133)',
  )

  // ---- spec-tests: write path, protected paths, red-on-merge-base, red-without-fix
  const handed = (files: string[]) => [{ type: 'pkd.accepted-tests@1', body: { tests: [], files } }]
  const wp = check(
    'pkd/check/test-write-path',
    [],
    handed(['src/app/export.spec.ts', 'src/app/export.ts']),
  )
  assert.ok(
    wp.passed === false && wp.findings?.length === 1 && wp.findings[0].fault === 'tests',
    'product code refused, fault tests (K-343)',
  )
  assert.equal(
    check('pkd/check/test-write-path', [], []).reason,
    'unparsable',
    'no listing is never a pass',
  )
  assert.equal(check('pkd/check/protected-paths', [], handed(['package-lock.json'])).passed, false)
  assert.equal(
    check('pkd/check/red-on-merge-base', [run('test-new-on-base', { tests: [] })]).reason,
    'undecided',
    'nothing executed (K-142)',
  )
  const base = check('pkd/check/red-on-merge-base', [
    run('test-new-on-base', {
      tests: [
        { file: 'a.spec.ts', status: 'passed' },
        { file: 'b.spec.ts', status: 'failed' },
      ],
    }),
  ])
  assert.ok(
    base.passed === true && base.findings?.length === 1,
    'green on base is a per-test refusal, never a phase red (K-341)',
  )
  const spec = {
    type: 'pkd.spec-bundle@1',
    body: { specs: [{ id: 'SPEC-A-1' }], acceptance: [], useCases: [], edgeCases: [] },
  }
  const rwf = (report: unknown) =>
    check('pkd/check/red-without-fix', [run('test-new', report)], [spec])
  assert.equal(
    rwf({
      production: ['src/a.ts'],
      specs: [{ id: 'SPEC-A-1', proven: false, failed: [], undecided: true }],
      tests: [],
    }).reason,
    'undecided',
  )
  assert.equal(
    rwf({
      production: ['src/a.ts'],
      specs: [
        { id: 'SPEC-A-1', proven: true, failed: ['x'] },
        { id: 'SPEC-OTHER-1', proven: false, failed: [] },
      ],
      tests: [],
    }).passed,
    true,
    "another ticket's spec is not judged",
  )
  const passesWithout = rwf({
    production: ['src/a.ts'],
    specs: [{ id: 'SPEC-A-1', proven: false, failed: [] }],
    tests: [],
  })
  assert.ok(passesWithout.passed === false && passesWithout.findings?.[0].fault === 'tests')

  // ---- expected-derivable gives questions; impact-surface emits pkd.impact@1; UI rule
  const q = check(
    'pkd/check/expected-derivable',
    [],
    [
      {
        type: 'pkd.spec-bundle@1',
        body: {
          specs: [],
          acceptance: [
            {
              specId: 'SPEC-A-1',
              name: 'n',
              steps: ['Then it works'],
              literalInput: null,
              literalExpected: null,
            },
          ],
        },
      },
    ],
  )
  assert.ok(
    q.passed === true && q.findings?.[0].kind === 'question',
    'K-351: a question, never red',
  )
  const diff = content('pkd.diff@1', {
    files: [
      {
        path: 'web/src/app/x.component.html',
        status: 'modified',
        added: 3,
        removed: 1,
        classes: [],
      },
    ],
  })
  const policy = content('pkd.path-policy@1', {
    sensitive: ['src/auth/**'],
    ui: ['web/**'],
    protected: [],
    ci: [],
  })
  assert.equal(rule('pkd/rule/ui-touched', [diff, policy]), true)
  assert.equal(rule('pkd/rule/sensitive-paths-touched', [diff, policy]), false)
  assert.equal(rule('pkd/rule/ui-touched', [policy]), false, 'absent diff is false (total Rule)')
  const imp = check('pkd/check/impact-surface', [diff, policy])
  assert.equal(imp.facts?.[0]?.type, 'pkd.impact@1')

  // ---- security: only a triggered finding is red; a missing link fails closed
  const sec = (r: unknown) => check('pkd/check/security-triggered', [run('security-repro', r)])
  const chain = { staticAnalysis: true, fuzzing: true, triage: true }
  assert.equal(
    sec({ chain, findings: [{ id: 's1', point: 'f', triggered: false, crashingInput: null }] })
      .passed,
    true,
    'untriggered dropped (K-345)',
  )
  assert.equal(
    sec({ chain, findings: [{ id: 's1', point: 'f', triggered: true, crashingInput: 'x' }] })
      .findings?.[0].fault,
    'implementation',
  )
  assert.equal(sec({ chain: { ...chain, fuzzing: false }, findings: [] }).passed, false)

  // ---- Composer: a quarantined source's red is demoted and the failed Attempt flips (K-214)
  const f = makeFinding({
    source: 'pkd/check/integration',
    fault: 'implementation',
    category: 'c',
    severity: 'major',
    title: 't',
    detail: 'd',
    reproduction: { kind: 'steps', steps: ['x'] },
    locus: { unit: 'u1' },
  })
  const v: Verdict = {
    gateId: 'integration',
    pluginFingerprint: 'fp1:x',
    verdictKey: null,
    outcome: 'red',
    findings: [f],
    facts: [],
    force: 'gating',
  }
  const qLedger = (state: string) =>
    content('core.ledger@1', {
      name: 'quarantine',
      entries: [
        { key: 'k', state, payload: { source: 'pkd/check/integration', quarantined: true } },
      ],
    })
  const compose = (ledger: FactValue) =>
    host.invokeComposer('pkd/composer/qa', {
      meta,
      verdicts: [v],
      facts: makeFactBag([ledger], factsIn('pkd/composer/qa')),
      attempts: [{ id: 'a1', unit: 'u1', state: 'failed' }],
    }) as {
      kind: string
      conclusion: { passed: boolean; demotions: unknown[]; flippedAttempts: string[] }
    }
  const demoted = compose(qLedger('open'))
  assert.ok(
    demoted.conclusion.passed &&
      demoted.conclusion.demotions.length === 1 &&
      demoted.conclusion.flippedAttempts[0] === 'a1',
  )
  assert.equal(
    compose(qLedger('cleared')).conclusion.passed,
    false,
    'a cleared quarantine demotes nothing',
  )

  // ---- quarantine-update: threshold on ≥ minSamples; release below; a human clear stands
  const entry = (
    source: string,
    payload: Record<string, unknown>,
    state = 'open',
    version = 1,
  ) => ({
    ledger: 'x',
    ownerStation: 'qa',
    key: source,
    version,
    state,
    payload: { source, ...payload },
    runId: null,
    ticketRef: null,
    updatedAt: '',
  })
  const params = { falsePositiveRate: 0.3, flakeRate: 0.2, minSamples: 10 }
  const fp = samplesBySource(
    [
      entry('A', { samples: 10, falsePositives: 4 }),
      entry('B', { samples: 5, falsePositives: 5 }),
    ] as never,
    'samples',
    'falsePositives',
    null,
  )
  const ch = quarantineChanges(fp, new Map(), [], params)
  assert.deepEqual(
    ch.map((c) => [c.source, c.quarantined]),
    [['A', true]],
    'B has too few samples',
  )
  const release = quarantineChanges(
    samplesBySource(
      [entry('A', { samples: 20, falsePositives: 1 })] as never,
      'samples',
      'falsePositives',
      null,
    ),
    new Map(),
    [entry('A', { quarantined: true }, 'open', 3)] as never,
    params,
  )
  assert.deepEqual(
    release.map((c) => [c.quarantined, c.expect]),
    [[false, '3']],
  )
  assert.equal(
    quarantineChanges(
      fp,
      new Map(),
      [entry('A', { quarantined: false }, 'cleared')] as never,
      params,
    ).length,
    0,
  )

  // ---- accepted-tests Compiler: per-test refusals
  const acc = host.invokeCompiler('pkd/compiler/accepted-tests', {
    meta,
    deliverable: {
      files: new Map([
        ['tests/src/a.spec.ts', enc('it()')],
        ['tests/src/a.ts', enc('x')],
      ]),
      tree: { hash: 't' },
      resultJson: {},
    },
    facts: makeFactBag([]),
  }) as unknown as {
    kind: string
    artifacts: Array<{ body: { tests: Array<{ path: string }> } }>
    refusals: Array<{ entry: string; reason: string }>
  }
  assert.deepEqual(
    acc.artifacts[0].body.tests.map((t) => t.path),
    ['tests/src/a.spec.ts'],
  )
  assert.deepEqual(acc.refusals, [{ entry: 'tests/src/a.ts', reason: 'not-a-test-file' }])

  // ---- S4 Rules: ci-green binds the head the person sees; approval after the last push by the actor
  const mrState = (approvedSinceLastPush: string[]) =>
    content('pkd.mr-state@1', {
      iid: 7,
      project: 'g/app',
      headSha: 'h1',
      mergeCommitSha: null,
      approvedSinceLastPush,
      approvals: [],
    })
  assert.equal(rule('pkd/rule/ci-green', [ci('green'), mrState([])], { of: 'mrHead' }), true)
  assert.equal(
    rule('pkd/rule/ci-green', [ci('green', 'old'), mrState([])], { of: 'mrHead' }),
    false,
    'green on an older head is not green (K-354)',
  )
  assert.equal(
    rule('pkd/rule/ci-green', [mrState([])], { of: 'mrHead' }),
    false,
    'absent CI never green',
  )
  const act = (actor: string) => content('core.action@1', { name: 'accept', actor, reason: '' })
  assert.equal(rule('pkd/rule/approval-after-push', [mrState(['alice']), act('user:alice')]), true)
  assert.equal(rule('pkd/rule/approval-after-push', [mrState(['bob']), act('user:alice')]), false)
  assert.equal(rule('pkd/rule/approval-after-push', [mrState([]), act('user:alice')]), false)
  const plan = content('core.plan@1', {
    isLead: false,
    isMember: true,
    members: [
      { role: 'provider', station: 'review', merged: false },
      { role: 'consumer', station: 'qa', merged: false },
    ],
  })
  assert.equal(rule('pkd/rule/is-pair-member', [plan]), true)
  assert.equal(
    rule('pkd/rule/pair-ready', [plan]),
    false,
    'the consumer is not at review yet (K-357)',
  )
  assert.equal(rule('pkd/rule/pair-ready', []), true, 'no Plan: not a pair')

  // ---- S4 Locator: every red gets a default upstream target, never undeterminable
  const loc = host.invokeLocator('pkd/locator/review-default', {
    meta,
    reds: [{ gateId: 'approve', finding: { ...f, fault: 'author' }, unit: null }],
    facts: makeFactBag([]),
    station: { id: 'review', layer: 'review' },
    faults: [],
  }) as { kind: string; origins: Array<{ origin: { kind: string; fault?: string } }> }
  assert.deepEqual(loc.origins[0].origin, { kind: 'upstream', fault: 'implementation' })

  // ---- S4 merge: bound head, re-read pipeline, conflict → merge-conflict (K-353, K-168, K-355)
  const ereq = (boundHead: string | null): EffectRequest => ({
    meta,
    idempotencyKey: 'k1',
    subject: { runId: 'r1', planId: null },
    entryKey: 'e1',
    conclusion: null,
    artifact: { hash: 'a', type: 'pkd.mr@1', body: { project: 'g/app', iid: 7, headSha: 'h0' } },
    params: {
      run: { ticket: 'HD-1', repo: 'g/app' },
      actionRecord: {
        actor: 'user:alice',
        ...(boundHead ? { boundFacts: { mr: { headSha: boundHead } } } : {}),
      },
    },
    expectVersion: null,
    deadline: '2026-11-29T00:01:00Z',
    signal: new AbortController().signal,
  })
  const merge = (h: string | null) =>
    host.invokeEffector('pkd/effector/merge', ereq(h)) as Promise<{ kind: string; reason?: string }>
  ciRecord = { sha: 'h1', pipelineId: 5, cause: 'green', jobs: [], attributedAt: 'x' }
  liveHead = 'h2'
  assert.equal((await merge('h1')).reason, 'head-moved', 'the head moved since the page was shown')
  liveHead = 'h1'
  ciRecord = { sha: 'h1', pipelineId: 5, cause: 'unclear', jobs: [], attributedAt: 'x' }
  assert.equal((await merge('h1')).reason, 'head-pipeline-not-green')
  assert.equal(mergeCalls.length, 0, 'nothing merged so far')
  ciRecord = { sha: 'h1', pipelineId: 5, cause: 'green', jobs: [], attributedAt: 'x' }
  assert.equal((await merge('h1')).kind, 'done')
  assert.equal(mergeCalls[0].expect, 'h1', 'merge expects the bound head, not the artifact head')
  mergeOutcome = { kind: 'refused', verbatim: 'conflict', needsRebase: true }
  const conflict = await merge('h1')
  assert.ok(conflict.kind === 'refused' && conflict.reason === 'merge-conflict')
  assert.equal((await merge(null)).kind, 'failed', 'no bound head, no merge')

  // ---- integration with VEX / RNR / JDG: the qa `mr` Input gives AttemptSpec.change; the runner's result.json
  // (unitBranch, change) reaches commit-tests through accepted-tests; report.json content (inlined by JDG) is read.
  const mrFact = await host.invokeSource('pkd/source/mr-state', sreq(null))
  assert.equal(mrFact.state, 'content')
  assert.deepEqual(
    changeOf([mrFact]),
    { project: 'g/app', sourceBranch: 'feat/HD-1', headSha: 'abcdef1234' },
    'VEX changeOf reads mr-state',
  )
  const resultJson = {
    unitBranch: { ref: 'agent/r1/qa', head: 'beef', commits: 1, bundleRef: 'b' },
    change: { project: 'g/app', sourceBranch: 'feat/HD-1', headSha: 'abcdef1234' },
  }
  const compileWith = (files: Array<[string, string]>) =>
    host.invokeCompiler('pkd/compiler/accepted-tests', {
      meta,
      deliverable: {
        files: new Map(files.map(([k, v]) => [k, enc(v)])),
        tree: { hash: 't' },
        resultJson,
      },
      facts: makeFactBag(
        [run('test-new-on-base', { tests: [{ file: 'tests/b.spec.ts', status: 'passed' }] })],
        factsIn('pkd/compiler/accepted-tests'),
      ),
    }) as unknown as {
      artifacts: Array<{ body: JsonValue }>
      refusals: Array<{ entry: string; reason: string }>
    }
  const good = compileWith([
    ['tests/a.spec.ts', 'it()'],
    ['tests/b.spec.ts', 'it()'],
  ])
  assert.deepEqual(
    good.refusals,
    [{ entry: 'tests/b.spec.ts', reason: 'passes-on-merge-base' }],
    'green-on-base refused from the inlined report.json (K-341)',
  )
  const commit = (body: JsonValue) =>
    host.invokeEffector('pkd/effector/commit-tests', {
      ...ereq('h1'),
      artifact: { hash: 'a', type: 'pkd.accepted-tests@1', body },
    }) as Promise<{ kind: string; reason?: string }>
  assert.equal((await commit(good.artifacts[0].body)).kind, 'done')
  assert.deepEqual(
    [pushes[0].req.fromRef, pushes[0].req.toRef, pushes[0].expect],
    ['agent/r1/qa', 'feat/HD-1', 'abcdef1234'],
    'push from the Unit branch onto the MR branch, expecting the change head',
  )
  const bad = compileWith([
    ['tests/a.spec.ts', 'it()'],
    ['tests/a.ts', 'x'],
  ])
  assert.equal(
    (await commit(bad.artifacts[0].body)).reason,
    'scope-refused',
    'a Unit branch holding a non-test file is never pushed',
  )
  assert.equal(pushes.length, 1)

  console.log('s3/s4 selfcheck OK')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
