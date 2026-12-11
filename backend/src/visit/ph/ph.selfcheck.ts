// Runnable selfcheck for PH. Pure part needs nothing; the catalogue mirror needs Postgres. Run from backend/ with required env/DB:
//   cd backend && set -a && . ../infra/pg.env && set +a && \
//   DB_HOST=127.0.0.1 DB_PORT=15433 npx ts-node src/visit/ph/ph.selfcheck.ts
import assert from 'node:assert/strict'
import { applySchemas } from '../../engine/shell/schema-registry'
import { withScratchSchema } from '../../engine/shell/scratch-schema'
import { Catalogue, registeredPlugins } from './catalogue'
import { LEDGER_SOURCE } from './core-plugins'
import { pluginFingerprint } from './fingerprint'
import { makeFactBag, PluginHost } from './plugin-host'
import './ph.schema'
import {
  makeFinding,
  type CheckPlugin,
  type CompilerPlugin,
  type DeriverPlugin,
  type FactValue,
  type InvocationMeta,
  type SourcePlugin,
  type SourceRequest,
} from './sdk'

const meta: InvocationMeta = {
  runId: 'r',
  entryKey: 'e',
  attemptId: null,
  correlationId: 'run:r',
  now: '2026-01-01T00:00:00Z',
}
const finding = (fault: string) =>
  makeFinding({
    severity: 'major',
    source: 'sc/check',
    category: 'c1',
    fault,
    reproduction: { kind: 'steps', steps: ['run it'] },
    title: 't',
    detail: 'd',
    locus: { path: 'a.ts' },
  })

let checkCalls = 0
const check = (behaviour: 'throw' | 'undeclared' | 'red-no-finding' | 'ok'): CheckPlugin => ({
  manifest: {
    id: `sc/check/${behaviour}`,
    slot: 'Check',
    contractMajor: 1,
    owner: 'sc',
    describe: 'selfcheck',
    failureReasons: [],
    runsIn: ['backend'],
    evidence: 'evidence',
    factsIn: ['sc.input@1'],
    factsOut: [],
  },
  evaluate() {
    checkCalls++
    if (behaviour === 'throw') throw new Error('kaboom')
    if (behaviour === 'undeclared')
      return { kind: 'failed', reason: 'mystery', detail: { message: 'x' } }
    if (behaviour === 'red-no-finding')
      return { kind: 'verdict', passed: false, findings: [], facts: [] }
    return { kind: 'verdict', passed: false, findings: [finding('author')], facts: [] }
  },
})

const source = (value: unknown): SourcePlugin => ({
  manifest: {
    id: `sc/source/${value === null ? 'null' : typeof value}`,
    slot: 'Source',
    contractMajor: 1,
    owner: 'sc',
    describe: 'selfcheck',
    failureReasons: [],
    produces: {
      name: 'sc.input@1',
      origin: 'external',
      schema: { type: 'object', required: ['n'], properties: { n: { type: 'number' } } },
    },
    modes: ['preload'],
    ports: ['gitHost.read'],
    maxBytes: 1000,
  },
  async read(_req, ports) {
    if (value === 'port') {
      const r = (await (
        ports['gitHost.read'] as { readMr(): Promise<{ kind: string }> }
      ).readMr()) as {
        kind: string
        reason?: string
      }
      return {
        kind: 'failed',
        reason:
          r.reason === 'core/plugin-host:port-unconfigured'
            ? 'port-unconfigured'
            : 'port-transient',
        detail: { message: 'p' },
      }
    }
    return (value === null ? null : { kind: 'content', value, bytes: 10 }) as never
  },
})

// A Compiler that reports how many sc.input@1 values it saw (factsIn, D-06 additive).
const compiler: CompilerPlugin = {
  manifest: {
    id: 'sc/compiler/counts',
    slot: 'Compiler',
    contractMajor: 1,
    owner: 'sc',
    describe: 'selfcheck',
    failureReasons: [],
    reads: [],
    maxInputBytes: 1000,
    produces: [{ name: 'sc.counts@1', schema: {} }],
    factsIn: ['sc.input@1'],
  },
  compile: ({ facts }) => ({
    kind: 'compiled',
    artifacts: [
      {
        type: 'sc.counts@1',
        body: facts.all('sc.input@1').filter((f) => f.state === 'content').length,
      },
    ],
    refusals: [],
  }),
}

const deriver: DeriverPlugin = {
  manifest: {
    id: 'sc/deriver/bad-key',
    slot: 'Deriver',
    contractMajor: 1,
    owner: 'sc',
    describe: 'selfcheck',
    failureReasons: [],
    factsIn: [],
    signals: ['ci-red'],
  },
  derive: () => ({ kind: 'signal', signal: 'ci-red', eventKey: 'pipeline-7' }),
}

async function pure(): Promise<PluginHost> {
  // Core catalogue (PH's own plugins + §9.5 rows) is consistent; §9.2 violations are refused.
  const core = Catalogue.build(registeredPlugins())
  assert.deepEqual(core.refused, [], JSON.stringify(core.refused))
  const bad = Catalogue.build([], {
    'core/x': [
      { name: 'r', persistence: 'transient', failureClass: 'config', counter: null, describe: 'd' },
    ],
  })
  assert.equal(bad.refused[0]?.code, 'reason-inconsistent')
  const noCounter = Catalogue.build([], {
    'core/x': [
      { name: 'r', persistence: 'transient', failureClass: 'infra', counter: null, describe: 'd' },
    ],
  })
  assert.equal(noCounter.refused[0]?.code, 'reason-inconsistent', 'in-Visit infra needs a counter')

  // Fingerprint: stable, and moves when code or declared reasons change (D-05).
  const p = check('ok')
  assert.equal(pluginFingerprint(p), pluginFingerprint(check('ok')))
  assert.match(pluginFingerprint(p), /^fp1:[0-9a-f]{64}$/)
  const changedCode: CheckPlugin = {
    ...p,
    evaluate: () => ({ kind: 'notRun', reason: 'undecided', detail: { message: '' } }),
  }
  assert.notEqual(pluginFingerprint(changedCode), pluginFingerprint(p))
  const changedReasons: CheckPlugin = {
    ...p,
    manifest: {
      ...p.manifest,
      failureReasons: [
        {
          name: 'x',
          persistence: 'permanent',
          failureClass: 'config',
          counter: null,
          describe: 'd',
        },
      ],
    },
  }
  assert.notEqual(pluginFingerprint(changedReasons), pluginFingerprint(p))
  assert.notEqual(pluginFingerprint(p, ['lib@1']), pluginFingerprint(p), 'deps are covered')

  // Finding ref is stable across wording; a Finding without fault is refused.
  assert.equal(finding('author').ref, { ...finding('author'), title: 'other' }.ref)
  assert.throws(() => finding(''), /fault/)

  const host = new PluginHost()
  const plugins = [
    ...registeredPlugins(),
    ...(['throw', 'undeclared', 'red-no-finding', 'ok'] as const).map((b) => ({
      plugin: check(b),
      deps: [],
    })),
    { plugin: source({ n: 1 }), deps: [] },
    { plugin: source(null), deps: [] },
    { plugin: source('port'), deps: [] },
    { plugin: deriver, deps: [] },
    { plugin: compiler, deps: [] },
  ]
  // sc/source/object and sc/source/string produce the same type; ids differ by typeof value.
  const res = await host.loadCatalogue({ plugins })
  assert.deepEqual(res.refused, [])

  const content: FactValue = { state: 'content', type: 'sc.input@1', value: { n: 1 } }
  const failed: FactValue = {
    state: 'failed',
    type: 'sc.input@1',
    reason: { element: 'sc/source/object', name: 'port-transient' },
    persistence: 'transient',
    failureClass: 'infra',
    detail: { message: 'down' },
  }
  const input = (f: FactValue) => ({
    meta,
    artifacts: [],
    facts: makeFactBag([f]),
    tree: { hash: 'h', scope: 'whole' as const },
  })

  // I3: a failed input fact is propagated and the plugin is not called.
  checkCalls = 0
  const prop = host.invokeCheck('sc/check/ok', input(failed))
  assert.equal(prop.kind, 'failed')
  assert.deepEqual((prop as { reasonRef: unknown }).reasonRef, failed.reason)
  assert.equal(checkCalls, 0)
  // I6: a throwing Check is notRun(threw), never config, never red.
  assert.deepEqual(
    {
      kind: host.invokeCheck('sc/check/throw', input(content)).kind,
      reason: (host.invokeCheck('sc/check/throw', input(content)) as { reason: string }).reason,
    },
    { kind: 'notRun', reason: 'threw' },
  )
  // K-002: an undeclared reason becomes core/plugin-host:undeclared.
  const und = host.invokeCheck('sc/check/undeclared', input(content)) as {
    reasonRef: { element: string; name: string }
  }
  assert.deepEqual(und.reasonRef, { element: 'core/plugin-host', name: 'undeclared' })
  // K-213: a red verdict without a blocker/major Finding is a contract violation.
  assert.equal(
    (host.invokeCheck('sc/check/red-no-finding', input(content)) as { reason: string }).reason,
    'contract-violation',
  )
  assert.equal(host.invokeCheck('sc/check/ok', input(content)).kind, 'verdict')
  // K-031: an unknown plugin is plugin-missing.
  assert.equal(
    (host.invokeCheck('sc/check/none', input(content)) as { reason: string }).reason,
    'plugin-missing',
  )

  const req = {
    meta,
    run: { id: 'r', ticket: { system: 't', key: 'k' }, repo: 'g/r', planId: null },
    visit: null,
    unit: null,
    ref: { kind: 'change', sha: null },
    params: null,
    deadline: meta.now,
    signal: new AbortController().signal,
  } as SourceRequest
  // I5 / step 7: content is schema-validated; null is a contract violation; unconfigured port is config.
  assert.equal((await host.invokeSource('sc/source/object', req)).state, 'content')
  const nul = await host.invokeSource('sc/source/null', req)
  assert.ok(
    nul.state === 'failed' &&
      nul.reason.name === 'contract-violation' &&
      nul.failureClass === 'config',
  )
  const unc = await host.invokeSource('sc/source/string', req)
  assert.ok(unc.state === 'failed' && unc.reason.name === 'port-unconfigured', JSON.stringify(unc))
  // K-165: a Deriver eventKey must carry its Signal prefix.
  assert.equal(
    (
      host.invokeDeriver('sc/deriver/bad-key', {
        meta,
        facts: makeFactBag([]),
        run: { id: 'r', station: 's', lastEventKey: null },
      }) as { reason: string }
    ).reason,
    'contract-violation',
  )

  // Compiler factsIn: declared facts reach the Compiler (every value of the type); a failed one propagates.
  const deliverable = {
    files: new Map<string, Uint8Array>(),
    tree: { hash: 'h' },
    resultJson: null,
  }
  const two: FactValue = { state: 'content', type: 'sc.input@1', value: { n: 2 } }
  const counted = host.invokeCompiler('sc/compiler/counts', {
    meta,
    deliverable,
    facts: makeFactBag([content, two]),
  })
  assert.ok(counted.kind === 'compiled' && counted.artifacts[0].body === 2, JSON.stringify(counted))
  const none = host.invokeCompiler('sc/compiler/counts', {
    meta,
    deliverable,
    facts: makeFactBag([]),
  })
  assert.ok(
    none.kind === 'compiled' && none.artifacts[0].body === 0,
    'unsupplied declared fact is absent, never a throw',
  )
  const propC = host.invokeCompiler('sc/compiler/counts', {
    meta,
    deliverable,
    facts: makeFactBag([content, failed]),
  })
  assert.ok(
    propC.kind === 'failed' && propC.reasonRef.name === 'port-transient',
    'any failed value of a declared type propagates',
  )
  const both = makeFactBag([content, two])
  assert.equal(both.all('sc.input@1').length, 2)
  assert.deepEqual(both.get('sc.input@1'), content, 'get returns the first value')

  // Core rule / composer / locator.
  const rf = host.ruleFactBag({
    run: {},
    counters: [],
    config: {},
    inputs: {
      'core.purpose-admission@1': {
        state: 'content',
        type: 'core.purpose-admission@1',
        value: { purpose: 'p', admitted: true },
      },
    },
  })
  assert.deepEqual(host.evalRule('core/rule/purpose-admitted', rf, null), {
    kind: 'value',
    value: true,
  })
  assert.equal(rf.get('core.hold@1').state, 'notApplicable')
  const red = { gateId: 'g', finding: finding('author'), unit: null }
  const loc = host.invokeLocator('core/locator/by-fault', {
    meta,
    reds: [red, { ...red, finding: finding('spec') }],
    facts: makeFactBag([]),
    station: { id: 's', layer: 'code' },
    faults: ['spec'],
  })
  assert.ok(
    loc.kind === 'located' &&
      loc.origins[0].origin.kind === 'author' &&
      loc.origins[1].origin.kind === 'upstream',
  )
  const comp = host.invokeComposer('core/composer/all-gating', {
    meta,
    facts: makeFactBag([]),
    attempts: [],
    verdicts: [
      {
        gateId: 'g',
        pluginFingerprint: 'fp1:x',
        verdictKey: null,
        outcome: 'red',
        findings: [red.finding],
        facts: [],
        force: 'gating',
      },
    ],
  })
  assert.ok(
    comp.kind === 'concluded' && !comp.conclusion.passed && comp.conclusion.reds.length === 1,
  )
  assert.equal(host.reason({ element: 'core/check', name: 'undecided' })?.outageSubjects?.length, 6)
  assert.equal(host.producerOf('core.purpose-admission@1'), 'core/source/purpose-admission')
  return host
}

async function mirror(): Promise<void> {
  await withScratchSchema(
    async (pool) => {
      await applySchemas(pool, ['ph'])
      const host = new PluginHost()
      const first = await host.loadCatalogue({ pool, imageTag: 'sc1' })
      assert.deepEqual(first.refused, [])
      await host.loadCatalogue({ pool, imageTag: 'sc2' }) // second boot: upsert, no duplicate rows
      const n = await pool.query<{ n: string; last: string }>(
        `select count(*) n, min(last_image) last from plugin_catalogue`,
      )
      assert.equal(Number(n.rows[0].n), first.plugins)
      assert.equal(n.rows[0].last, 'sc2')
      const r = await pool.query(
        `select 1 from failure_reason where element = 'core/plugin-host' and name = 'undeclared'`,
      )
      assert.equal(r.rowCount, 2, 'core rows recorded per image tag')
      await pool.query(`select * from slot_major_census`)
    },
    { max: 3 },
  )
}

// core/source/ledger over the STO read view ({ kind, entries }), as VEX and ENG pass it
async function ledgerSource(): Promise<void> {
  const view = (r: unknown) => ({ 'ledger.read': { read: async () => r } }) as never
  const req = { params: { name: 'accepted-specs' } } as never
  const ok = (await LEDGER_SOURCE.read(
    req,
    view({ kind: 'content', entries: [{ key: 'k' }] }),
  )) as { kind: string; value: unknown }
  assert.equal(ok.kind, 'content')
  assert.deepEqual(ok.value, { name: 'accepted-specs', entries: [{ key: 'k' }] })
  const empty = (await LEDGER_SOURCE.read(req, view({ kind: 'content', entries: [] }))) as {
    kind: string
    value: { entries: unknown[] }
  }
  assert.deepEqual(empty.value.entries, [], 'an empty ledger is content with no entries')
  assert.equal(
    (
      (await LEDGER_SOURCE.read(
        req,
        view({ kind: 'failed', reason: 'core/store:io', error: 'x' }),
      )) as { kind: string }
    ).kind,
    'failed',
  )
}

async function main(): Promise<void> {
  await ledgerSource()
  await pure()
  await mirror()
  console.log('ph selfcheck OK')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
