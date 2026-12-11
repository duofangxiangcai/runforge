// Runnable selfcheck for the PKT plugins (pure; no database). Run from backend/ with required env/DB:
//   cd backend && npx ts-node --transpile-only src/packs/pkt/pkt.selfcheck.ts
// Every plugin is invoked through PluginHost so its result also passes PH's contract checks. Key
// invariants: triage (all eight commands, evidence, never fail-closed — K-385), config (binding written
// with the profile file, TI-3 expect, TI-4 never fail-closed, K-387 binding-not-active → awaiting),
// start admit fails closed without a prefetched binding fact (K-384), merge never on non-green (K-386).
import assert from 'node:assert/strict'
import '../../visit/ph/core-plugins'
import { Catalogue, registeredPlugins } from '../../visit/ph/catalogue'
import { makeFactBag, PluginHost } from '../../visit/ph/plugin-host'
import {
  makeFinding,
  type EffectRequest,
  type FactTypeName,
  type FactValue,
  type InvocationMeta,
  type JsonValue,
  type PluginId,
  type SourceRequest,
} from '../../visit/ph/sdk'
import { registerPkdPlugins } from '../pkd/index'
import { PACK_MANIFESTS } from '../workflows/manifests'
import { pktPlugins, registerPktPlugins } from './index'
import { toolchainTicketRefOf } from './lib/binding-format'
import { bindingBranchOf, toolchainBranchOf } from '../lib/toolchain-refs'
import { isFailClosed } from './lib/profile'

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
const enc = (s: string) => new TextEncoder().encode(s)
const factsIn = (id: string) =>
  (PACK_MANIFESTS.find((m) => m.id === id) as { factsIn: FactTypeName[] }).factsIn

const COMMANDS = {
  install: 'npm ci',
  build: 'npm run build',
  test: 'npm test',
  lint: 'npm run lint',
  typecheck: 'npx tsc --noEmit',
  format: 'npx prettier --check .',
  coverage: 'npm test -- --coverage',
  mutation: 'echo "no mutation tool in this repository"',
}
const EVIDENCE = Object.fromEntries(
  Object.keys(COMMANDS).map((k) => [
    k,
    k === 'mutation' ? ['none: no mutation tool'] : ['package.json'],
  ]),
)
const PROFILE = {
  outcome: 'new',
  reason: 'Node 22 service; no image has Node 22',
  commands: COMMANDS,
  evidence: EVIDENCE,
  image: {
    name: 'node22',
    features: [{ name: 'base' }, { name: 'node', env: { VERSION: '22.11.0' } }],
  },
  newFeatures: ['node'],
}
const REPO_EVIDENCE = {
  repo: 'g/app',
  ref: 'HEAD',
  markers: [{ path: 'package.json', kind: 'package.json', version: '>=22' }],
  truncated: false,
}

async function main(): Promise<void> {
  // ---- registration and catalogue: PKT plugins = the PKT manifests of the WorkflowSource catalogue
  registerPkdPlugins()
  const ids = registerPktPlugins()
  assert.equal(registerPktPlugins(), ids, 'idempotent')
  const pktManifests = PACK_MANIFESTS.filter((m) => m.id.startsWith('pkt/'))
    .map((m) => m.id)
    .sort()
  assert.deepEqual([...ids].sort(), pktManifests, 'one plugin per PKT manifest, none extra')
  for (const p of pktPlugins())
    assert.equal(
      p.manifest,
      PACK_MANIFESTS.find((m) => m.id === p.manifest.id),
      `${p.manifest.id} uses the catalogue manifest`,
    )
  const { refused } = Catalogue.build(registeredPlugins())
  assert.deepEqual(
    refused.filter((i) => i.at.startsWith('pkt/')),
    [],
    JSON.stringify(refused),
  )

  // Fake ports, recorded.
  const calls: Array<{ op: string; arg: unknown; w?: unknown }> = []
  let binding: unknown = null // readRuntimeBinding answer
  let ciCause: unknown = { kind: 'absent', why: 'not-yet' }
  let proposeOutcome: unknown = { kind: 'applied', value: { project: 'cfg/repo', iid: 7 } }
  const ports = {
    'configRepo.read': {
      readRuntimeBinding: async () =>
        binding ? { kind: 'content', value: binding } : { kind: 'absent', why: 'not-yet' },
      readRuntimeProfile: async (sel: { name: string }) => ({
        kind: 'content',
        value: {
          profileKey: sel.name,
          image: 'reg/node22:develop',
          configRev: 'c1',
          commands: Object.fromEntries(
            Object.entries(COMMANDS).map(([k, v]) => [k, ['sh', '-c', v]]),
          ),
        },
      }),
    },
    'configRepo.write': {
      projectPath: () => 'cfg/repo',
      proposeBinding: async (change: unknown, w: unknown) => (
        calls.push({ op: 'proposeBinding', arg: change, w }),
        proposeOutcome
      ),
      merge: async (ref: unknown, w: unknown) => (
        calls.push({ op: 'cfg.merge', arg: ref, w }),
        { kind: 'applied', value: { mergeSha: 'm2' } }
      ),
      confirm: async () => ({ kind: 'content', value: { applied: true } }),
    },
    'ciCause.read': {
      current: async (sel: unknown) => (calls.push({ op: 'ci.current', arg: sel }), ciCause),
    },
    'gitHost.write': {
      publishMr: async (req: unknown) => (
        calls.push({ op: 'publishMr', arg: req }),
        { kind: 'applied', value: { project: 'tc', iid: 3 } }
      ),
      merge: async (ref: unknown, w: unknown) => (
        calls.push({ op: 'merge', arg: ref, w }),
        { kind: 'applied', value: { mergeSha: 'm1' } }
      ),
      confirm: async () => ({ kind: 'content', value: { applied: true } }),
    },
    'gitHost.git': {
      commitFiles: async (req: unknown) => (
        calls.push({ op: 'commitFiles', arg: req }),
        { kind: 'applied', value: { headSha: 'h1' } }
      ),
    },
    'gitHost.read': {
      readFile: async (_p: string, _r: string, path: string) =>
        path === 'package.json'
          ? { kind: 'content', value: '{"engines":{"node":">=22"},"scripts":{"test":"jest"}}' }
          : { kind: 'absent', why: 'not-found' },
    },
  }
  const host = new PluginHost(ports as never, null)
  const loaded = await host.loadCatalogue({})
  assert.equal(loaded.refused.filter((i) => i.at.startsWith('pkt/')).length, 0)

  const check = (
    id: string,
    facts: FactValue[],
    artifacts: Array<{ type: string; body: unknown }> = [],
  ) =>
    host.invokeCheck(id as PluginId, {
      meta,
      artifacts: artifacts.map((a) => ({ ...a, version: 1, hash: 'h' })) as never,
      facts: makeFactBag(facts, factsIn(id)),
      tree: { hash: 't', scope: 'none' },
    })
  const rule = (id: string, facts: FactValue[], params: JsonValue = null) => {
    const r = host.evalRule(id as PluginId, makeFactBag(facts, factsIn(id)), params)
    assert.equal(r.kind, 'value', `${id} evaluates: ${JSON.stringify(r)}`)
    return (r as { value: boolean }).value
  }
  const verdictOf = (o: unknown) =>
    o as {
      kind: string
      passed?: boolean
      findings?: Array<{ fault: string; category?: string }>
      reason?: string
    }
  const srcReq = (params: JsonValue = null): SourceRequest => ({
    meta,
    run: { id: 'r1', ticket: { system: 'synthetic', key: 't' }, repo: 'g/app', planId: null },
    visit: { entryKey: 'e1', station: 'config', n: 1, reentry: false },
    unit: null,
    ref: { kind: 'change', sha: null },
    params,
    deadline: '2026-11-29T01:00:00Z',
    signal: new AbortController().signal,
  })
  const effReq = (
    artifact: { type: string; body: unknown } | null,
    params: JsonValue = {},
    expectVersion: string | null = null,
  ): EffectRequest => ({
    meta,
    idempotencyKey: 'idem-1',
    subject: { runId: 'r1', planId: null },
    entryKey: 'e1',
    conclusion: null,
    artifact: artifact ? ({ hash: 'ah', ...artifact } as never) : null,
    params,
    expectVersion,
    deadline: '2026-11-29T01:00:00Z',
    signal: new AbortController().signal,
  })

  // ---- triage: compile, then runtime-commands (K-385, F-238)
  const files = new Map([['toolchain/profile.json', enc(JSON.stringify(PROFILE))]])
  const compiled = host.invokeCompiler('pkt/compiler/toolchain-profile', {
    meta,
    deliverable: { files, tree: { hash: 't' }, resultJson: {} },
    facts: makeFactBag([]),
  })
  assert.equal(compiled.kind, 'compiled', JSON.stringify(compiled))
  const profileArt = {
    type: 'pkt.toolchain-profile@1',
    body: (compiled as { artifacts: Array<{ body: unknown }> }).artifacts[0].body,
  }
  const unparsable = host.invokeCompiler('pkt/compiler/toolchain-profile', {
    meta,
    deliverable: {
      files: new Map([['toolchain/profile.json', enc('{"outcome":"reuse"}')]]),
      tree: { hash: 't' },
      resultJson: {},
    },
    facts: makeFactBag([]),
  })
  assert.equal(
    (unparsable as { reason?: string }).reason,
    'unparsable',
    'old reuse outcome is gone: unparsable (agent)',
  )
  const ev = content('pkt.repo-evidence@1', REPO_EVIDENCE)
  const artFact = content('pkd.artifact@1', {})
  assert.equal(
    verdictOf(check('pkt/check/runtime-commands', [artFact, ev], [profileArt])).passed,
    true,
    'complete profile is green',
  )
  const withCommands = (commands: Record<string, string>, evidence = EVIDENCE) => ({
    type: profileArt.type,
    body: { ...PROFILE, commands, evidence },
  })
  const { mutation: _m, ...seven } = COMMANDS
  const missing = verdictOf(
    check('pkt/check/runtime-commands', [artFact, ev], [withCommands(seven)]),
  )
  assert.equal(missing.passed, false, 'a missing command is red')
  assert.ok(
    missing.findings!.every((f) => f.fault === 'profile'),
    'with fault profile (retried under agent-failure)',
  )
  for (const bad of [
    'exit 1',
    'false',
    '',
    'true',
    'echo "no lint command declared for this runtime profile: set commands.lint" >&2; exit 1',
  ]) {
    assert.equal(
      verdictOf(
        check(
          'pkt/check/runtime-commands',
          [artFact, ev],
          [withCommands({ ...COMMANDS, lint: bad })],
        ),
      ).passed,
      false,
      `fail-closed "${bad}" is red`,
    )
  }
  assert.equal(
    isFailClosed('echo "no mutation tool"'),
    false,
    'a command that says "no tool" and exits 0 is allowed',
  )
  assert.equal(
    verdictOf(
      check(
        'pkt/check/runtime-commands',
        [artFact, ev],
        [withCommands(COMMANDS, { ...EVIDENCE, test: [] })],
      ),
    ).passed,
    false,
    'a command without evidence is red',
  )
  assert.equal(
    verdictOf(
      check(
        'pkt/check/runtime-commands',
        [artFact, ev],
        [withCommands(COMMANDS, { ...EVIDENCE, test: ['pom.xml'] })],
      ),
    ).passed,
    false,
    'evidence the scan did not find is red',
  )

  // ---- repo-evidence Source (no listTree on the port: root probes, truncated)
  const evFact = await host.invokeSource('pkt/source/repo-evidence', srcReq())
  assert.equal(evFact.state, 'content', JSON.stringify(evFact))
  const evValue = (
    evFact as unknown as {
      value: {
        markers: Array<{ path: string; version?: string; tools?: string[] }>
        truncated: boolean
      }
    }
  ).value
  assert.equal(evValue.markers[0].path, 'package.json')
  assert.equal(evValue.markers[0].version, '>=22')
  assert.ok(evValue.truncated, 'a probe scan says it may be incomplete')

  // ---- author: image declaration (F-239) and toolchain CI (F-240)
  const ci = 'build-image:node22:\n  x: 1\nscan-image:node22:\n  x: 1\npush-image:node22:\n  x: 1\n'
  const install =
    '#!/bin/sh\nset -eu\n: "${MIRROR:?}" "${VERSION:?}"\ncurl -fsSL "${MIRROR}/nodejs/dist/v${VERSION}/node.tar.xz" | tar -xJ\nnode --version\n'
  const imageFiles = (script: string) =>
    new Map([
      [
        'toolchain/image/images/node22.json',
        enc(
          JSON.stringify({
            base: '${BASE_REGISTRY}/library/debian:bookworm-slim',
            features: PROFILE.image.features,
          }),
        ),
      ],
      ['toolchain/image/features/node/install.sh', enc(script)],
      ['toolchain/image/.gitlab-ci.yml', enc(ci)],
    ])
  const imgCompiled = host.invokeCompiler('pkt/compiler/image-declaration', {
    meta,
    deliverable: { files: imageFiles(install), tree: { hash: 't' }, resultJson: {} },
    facts: makeFactBag([]),
  })
  assert.equal(imgCompiled.kind, 'compiled', JSON.stringify(imgCompiled))
  const imgArt = {
    type: 'pkt.image-declaration@1',
    body: (imgCompiled as { artifacts: Array<{ body: unknown }> }).artifacts[0].body,
  }
  const profileFact = content('pkd.artifact@1', {
    station: 'triage',
    type: 'pkt.toolchain-profile@1',
    body: PROFILE,
  })
  assert.equal(
    verdictOf(check('pkt/check/image-declaration', [profileFact], [imgArt])).passed,
    true,
    'well-formed declaration is green',
  )
  const direct = host.invokeCompiler('pkt/compiler/image-declaration', {
    meta,
    deliverable: {
      files: imageFiles(install.replace('"${MIRROR}/nodejs', '"https://nodejs.org')),
      tree: { hash: 't' },
      resultJson: {},
    },
    facts: makeFactBag([]),
  }) as { artifacts: Array<{ body: unknown }> }
  const directV = verdictOf(
    check(
      'pkt/check/image-declaration',
      [profileFact],
      [{ type: imgArt.type, body: direct.artifacts[0].body }],
    ),
  )
  assert.equal(directV.passed, false, 'a download outside $MIRROR is red')
  assert.ok(directV.findings!.every((f) => f.fault === 'image'))

  const ciFact = (cause: string, jobs: unknown[] = []) =>
    content('pkd.ci-cause@1', {
      sha: 'abcdef1234567',
      pipelineId: 9,
      mrIid: 3,
      cause,
      jobs,
      attributedAt: 'x',
    })
  assert.equal(verdictOf(check('pkt/check/toolchain-ci', [ciFact('green')])).passed, true)
  const codeRed = verdictOf(
    check('pkt/check/toolchain-ci', [
      ciFact('code', [{ name: 'scan-image:node22', status: 'failed' }]),
    ]),
  )
  assert.equal(codeRed.passed, false)
  assert.equal(codeRed.findings![0].fault, 'image', 'a code red goes back to the author')
  const cert = verdictOf(
    check('pkt/check/toolchain-ci', [
      ciFact('code', [
        { name: 'image-contract', status: 'failed', errorKind: 'x509 certificate refused' },
      ]),
    ]),
  )
  assert.equal(
    cert.reason,
    'image-contract-cert-refused',
    'a probe certificate error is config (F-240)',
  )
  const reset = verdictOf(
    check('pkt/check/toolchain-ci', [
      ciFact('code', [{ name: 'image-contract', status: 'failed', errorKind: 'connection reset' }]),
    ]),
  )
  assert.equal(reset.reason, 'image-contract-transient', 'a probe reset/timeout is infra (F-240)')

  // ---- rules: start admit fails closed (K-384); approval switches default off (K-388)
  const noBinding: FactValue = {
    state: 'absent',
    type: 'pkt.runtime-binding@1' as FactTypeName,
    why: 'no-binding',
  }
  assert.equal(
    rule('pkt/rule/repo-without-binding', [noBinding]),
    true,
    'probed unbound repository is admitted',
  )
  assert.equal(
    rule('pkt/rule/repo-without-binding', []),
    false,
    'no prefetched fact (absent not-supplied) refuses',
  )
  const bound = content('pkt.runtime-binding@1', {
    repo: 'g/app',
    profileKey: 'node22-g-app',
    image: 'reg/node22:develop',
    commands: COMMANDS,
    configRev: 'c1',
  })
  assert.equal(
    rule('pkt/rule/repo-without-binding', [bound]),
    false,
    'a bound repository is refused',
  )
  const cfg = (v: unknown) => content('core.config@1', v)
  assert.equal(
    rule('pkt/rule/approval-enabled', [cfg({ 'approval.triage': true })], {
      key: 'approval.triage',
    }),
    true,
  )
  assert.equal(
    rule('pkt/rule/approval-enabled', [cfg({ 'approval.triage': false })], {
      key: 'approval.triage',
    }),
    false,
  )
  assert.equal(
    rule('pkt/rule/approval-enabled', [cfg({})], { key: 'approval.author' }),
    false,
    'unset switch is off',
  )
  assert.equal(rule('pkt/rule/binding-observed', [bound]), true)

  // ---- locator: own layer / fault-less → author; self-routed → self; other declared → upstream
  const red = (fault: string) => ({
    gateId: 'g',
    unit: null,
    finding: makeFinding({
      severity: 'major',
      source: 'pkt/check/x',
      category: `c-${fault}`,
      fault,
      reproduction: { kind: 'steps', steps: ['s'] },
      title: 't',
      detail: 'd',
    }),
  })
  const loc = host.invokeLocator('pkt/locator/by-fault', {
    meta,
    reds: [red('image'), red('profile'), red('binding')],
    facts: makeFactBag([]),
    station: { id: 'author', layer: 'image', selfFaults: ['binding'] },
    faults: ['profile', 'image', 'binding'],
  }) as { kind: string; origins: Array<{ origin: { kind: string } }> }
  assert.deepEqual(
    loc.origins.map((o) => o.origin.kind),
    ['author', 'upstream', 'self'],
  )

  // ---- config: runtime-binding Source (K-387) and binding-active
  binding = null
  const awaitFact = await host.invokeSource('pkt/source/runtime-binding', srcReq())
  assert.equal(awaitFact.state, 'failed')
  assert.equal(
    (awaitFact as { reason: { name: string } }).reason.name,
    'binding-not-active',
    'await mode: no binding → binding-not-active',
  )
  assert.equal(
    (awaitFact as { failureClass: string }).failureClass,
    'infra-resumable',
    '→ Hold(awaiting), never a failure',
  )
  const probeFact = await host.invokeSource('pkt/source/runtime-binding', srcReq({ mode: 'probe' }))
  assert.deepEqual(probeFact, noBinding, 'probe mode: no binding → absent no-binding')
  binding = { repo: 'g/app', profileKey: 'node22-g-app', active: true }
  const boundFact = await host.invokeSource('pkt/source/runtime-binding', srcReq())
  assert.equal(boundFact.state, 'content', JSON.stringify(boundFact))
  assert.equal(
    (boundFact as unknown as { value: { commands: Record<string, string> } }).value.commands.test,
    'npm test',
    'argv is read back as the command text',
  )
  assert.equal(verdictOf(check('pkt/check/binding-active', [boundFact])).passed, true)
  const badBound = content('pkt.runtime-binding@1', {
    repo: 'g/app',
    profileKey: 'p',
    image: '',
    commands: { ...COMMANDS, test: 'exit 1' },
    configRev: 'c1',
  })
  const badV = verdictOf(check('pkt/check/binding-active', [badBound]))
  assert.equal(badV.passed, false)
  assert.equal(badV.findings![0].fault, 'binding')

  // ---- config: write-binding (TI-3, TI-4)
  const run = { run: { ticket: 't', repo: 'g/app' } }
  calls.length = 0
  const failClosedProfile = {
    type: profileArt.type,
    body: { ...PROFILE, commands: { ...COMMANDS, lint: 'exit 1' } },
  }
  const ti4 = (await host.invokeEffector(
    'pkt/effector/write-binding',
    effReq(failClosedProfile, run),
  )) as { kind: string }
  assert.equal(ti4.kind, 'refused', 'TI-4: a fail-closed profile is never written')
  assert.equal(calls.length, 0, 'nothing proposed')
  const written = (await host.invokeEffector(
    'pkt/effector/write-binding',
    effReq(profileArt, run, 'c1'),
  )) as { kind: string; externalRef?: string }
  assert.equal(written.kind, 'done', JSON.stringify(written))
  const proposed = calls.find((c) => c.op === 'proposeBinding')!
  const change = proposed.arg as {
    repo: string
    branch: string
    binding: { runtime: { profileKey: string; active: boolean } }
    profiles: Record<string, { image: string; commands: Record<string, string[]> }>
  }
  assert.equal(change.repo, 'g/app')
  assert.equal(change.branch, bindingBranchOf('r1'))
  assert.deepEqual(
    change.binding.runtime,
    { profileKey: 'node22-g-app', active: true },
    'a per-repository profile, never a shared one',
  )
  assert.deepEqual(change.profiles['node22-g-app'].commands.install, ['sh', '-c', 'npm ci'])
  assert.equal(
    (proposed.w as { expect: string }).expect,
    'c1',
    'written against the revision read (TI-3)',
  )
  proposeOutcome = { kind: 'version-mismatch', current: 'c2' }
  const stale = (await host.invokeEffector(
    'pkt/effector/write-binding',
    effReq(profileArt, run, 'c1'),
  )) as { kind: string; observed?: string }
  assert.deepEqual(
    stale,
    { kind: 'expectMismatch', observed: 'c2' },
    'E3: a moved head is re-read next round, not a failure',
  )

  // ---- author / config: open-mr and merge-mr (K-386)
  calls.length = 0
  const opened = (await host.invokeEffector('pkt/effector/open-mr', effReq(imgArt))) as {
    kind: string
    externalRef?: string
  }
  assert.equal(opened.kind, 'done', JSON.stringify(opened))
  assert.equal((calls[0].arg as { branch: string }).branch, toolchainBranchOf('r1'))
  assert.equal(calls[1].op, 'publishMr')
  calls.length = 0
  ciCause = {
    kind: 'content',
    value: { sha: 'h1', pipelineId: 9, mrIid: 3, cause: 'code', jobs: [], attributedAt: 'x' },
  }
  const notGreen = (await host.invokeEffector('pkt/effector/merge-mr', effReq(imgArt))) as {
    kind: string
    reason?: { name: string } | string
  }
  assert.equal(notGreen.kind, 'failed')
  assert.ok(JSON.stringify(notGreen).includes('pipeline-not-green'), 'never merges a non-green MR')
  assert.ok(!calls.some((c) => c.op === 'merge'), 'no merge call')
  ciCause = { kind: 'absent', why: 'not-yet' }
  assert.ok(
    JSON.stringify(await host.invokeEffector('pkt/effector/merge-mr', effReq(imgArt))).includes(
      'pipeline-not-green',
    ),
    'no CiCause is not green',
  )
  ciCause = {
    kind: 'content',
    value: { sha: 'h1', pipelineId: 9, mrIid: 3, cause: 'green', jobs: [], attributedAt: 'x' },
  }
  const merged = (await host.invokeEffector('pkt/effector/merge-mr', effReq(imgArt))) as {
    kind: string
  }
  assert.equal(merged.kind, 'done', JSON.stringify(merged))
  const mergeCall = calls.find((c) => c.op === 'merge')!
  assert.deepEqual(mergeCall.arg, { project: 'workbench-demo/ai-workbench-toolchains', iid: 3 })
  assert.equal(
    (mergeCall.w as { expect: string }).expect,
    'h1',
    'merged at the sha CIO judged green',
  )
  calls.length = 0
  await host.invokeEffector('pkt/effector/merge-mr', effReq(profileArt, { of: 'bindingMr' }))
  assert.equal(
    (calls.find((c) => c.op === 'ci.current')!.arg as { sourceBranch: string }).sourceBranch,
    bindingBranchOf('r1'),
  )
  assert.ok(
    calls.some((c) => c.op === 'cfg.merge'),
    'the binding MR merges through the configuration repository port',
  )

  assert.match(
    toolchainTicketRefOf('Bitbucket/PPA/Web'),
    /^toolchain-bitbucket-ppa-web-[0-9a-f]{8}$/,
  )
  console.log('pkt selfcheck: all checks passed')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
