// Runnable selfcheck for the PKD plugins of S0..S2 (pure; no database). Run from backend/ with required env/DB:
//   cd backend && npx ts-node --transpile-only src/packs/pkd/pkd.selfcheck.ts
// Every plugin is invoked through PluginHost so its result also passes PH's contract checks.
import assert from 'node:assert/strict'
import '../../visit/ph/core-plugins'
import '../../visit/jdg/core-sources'
import { Catalogue, registeredPlugins } from '../../visit/ph/catalogue'
import { makeFactBag, PluginHost } from '../../visit/ph/plugin-host'
import type {
  CheckInput,
  FactTypeName,
  FactValue,
  InvocationMeta,
  JsonValue,
  PluginId,
} from '../../visit/ph/sdk'
import { PACK_MANIFESTS } from '../workflows/manifests'
import { pkdPlugins, registerPkdPlugins } from './index'
import { classifyInstall } from './s2/checks'
import { INTAKE_TICKETS } from './s0/sources'

const meta: InvocationMeta = {
  runId: 'r1',
  entryKey: 'e1',
  attemptId: 'a2',
  correlationId: 'run:r1',
  now: '2026-11-29T00:00:00Z',
}
const content = (type: string, value: unknown): FactValue => ({
  state: 'content',
  type: type as FactTypeName,
  value: value as JsonValue,
})
const enc = (s: string) => new TextEncoder().encode(s)

async function main(): Promise<void> {
  // ---- registration and catalogue
  const ids = registerPkdPlugins()
  assert.equal(registerPkdPlugins(), ids, 'idempotent')
  assert.equal(new Set(ids).size, ids.length, 'no id twice')
  for (const p of pkdPlugins()) {
    assert.ok(
      PACK_MANIFESTS.some((m) => m.id === p.manifest.id),
      `${p.manifest.id} is referenced by a WorkflowSource manifest`,
    )
  }
  const { refused } = Catalogue.build(registeredPlugins())
  assert.deepEqual(
    refused.filter((i) => i.at.startsWith('pkd/')),
    [],
    'no PKD plugin refused',
  )

  const host = new PluginHost({}, null)
  const loaded = await host.loadCatalogue({})
  assert.equal(loaded.refused.filter((i) => i.at.startsWith('pkd/')).length, 0)

  const check = (
    id: string,
    facts: FactValue[],
    artifacts: CheckInput['artifacts'] = [],
    params?: JsonValue,
  ) => {
    const factsIn = (PACK_MANIFESTS.find((m) => m.id === id) as { factsIn: FactTypeName[] }).factsIn
    return host.invokeCheck(
      id as PluginId,
      {
        meta,
        artifacts,
        facts: makeFactBag(facts, factsIn),
        tree: { hash: 't', scope: 'whole' },
        ...(params !== undefined ? { params } : {}),
      } as CheckInput,
    )
  }
  const rule = (id: string, facts: FactValue[]) => {
    const factsIn = (PACK_MANIFESTS.find((m) => m.id === id) as { factsIn: FactTypeName[] }).factsIn
    const r = host.evalRule(id as PluginId, makeFactBag(facts, factsIn), null)
    assert.equal(r.kind, 'value', `${id} evaluates`)
    return (r as { value: boolean }).value
  }
  const red = (o: unknown) =>
    (o as { kind: string; passed?: boolean }).kind === 'verdict' &&
    (o as { passed: boolean }).passed === false
  const green = (o: unknown) =>
    (o as { kind: string; passed?: boolean }).kind === 'verdict' &&
    (o as { passed: boolean }).passed === true

  // ---- S0: compile a clean spec bundle; structure green; version invariant; budget escalates
  const SPEC_BODY =
    '# SPEC-EXPORT-1\n\nVersion: 1\n\nTicket: HD-1\n\nThe export shall render every amount in EUR.\n'
  const files = new Map<string, Uint8Array>([
    ['spec/SPEC-EXPORT-1.md', enc(SPEC_BODY)],
    [
      'spec/export.feature',
      enc(
        'Feature: SPEC-EXPORT-1\n\n  Scenario: An amount renders in EUR\n    # literal-input: 100\n    # literal-expected: 100.00 EUR\n    Given an amount of 100\n    When the export renders it\n    Then it shows 100.00 EUR\n',
      ),
    ],
    ['spec/use-cases.md', enc('- UC-1: The user exports amounts.\n')],
    ['spec/edge-cases.md', enc('- EC-1: A zero amount renders as 0.00 EUR.\n')],
    ['spec/reviewer-notes.md', enc('## Scope\n\nOnly the export.\n')],
  ])
  const compiled = host.invokeCompiler('pkd/compiler/spec-bundle', {
    meta,
    deliverable: { files, tree: { hash: 't' }, resultJson: {} },
    facts: makeFactBag([]),
  })
  assert.equal(compiled.kind, 'compiled', JSON.stringify(compiled))
  const bundle = (compiled as { artifacts: Array<{ type: string; body: JsonValue }> }).artifacts[0]
  const specArtifact = [
    { type: 'pkd.spec-bundle@1' as const, version: 1, hash: 'h1', body: bundle.body },
  ]
  const unreadable = host.invokeCompiler('pkd/compiler/spec-bundle', {
    meta,
    deliverable: { files: new Map(), tree: { hash: 't' }, resultJson: {} },
    facts: makeFactBag([]),
  })
  assert.equal(
    (unreadable as { reason?: string }).reason,
    'bundle-unreadable',
    'no spec/ files is config, not an agent failure',
  )

  assert.ok(
    green(check('pkd/check/spec-structure', [content('pkd.artifact@1', {})], specArtifact)),
    'clean spec passes structure',
  )
  const specs = (bundle.body as { specs: Array<{ id: string; version: number; bodyHash: string }> })
    .specs
  const ledger = (bodyHash: string, version = 1) =>
    content('core.ledger@1', {
      name: 'accepted-specs',
      entries: [{ key: 'k', payload: { specs: [{ id: specs[0].id, version, bodyHash }] } }],
    })
  // Invariant: an accepted spec whose text changed at the same version is red (F-145) ...
  assert.ok(
    red(
      check(
        'pkd/check/spec-version-invariant',
        [content('pkd.artifact@1', {}), ledger('other-hash')],
        specArtifact,
      ),
    ),
  )
  // ... the same text at the same version is green, and a version raise without a text change is red.
  assert.ok(
    green(
      check(
        'pkd/check/spec-version-invariant',
        [content('pkd.artifact@1', {}), ledger(specs[0].bodyHash)],
        specArtifact,
      ),
    ),
  )
  assert.ok(
    red(
      check(
        'pkd/check/spec-version-invariant',
        [content('pkd.artifact@1', {}), ledger(specs[0].bodyHash, 2)],
        specArtifact,
      ),
    ),
  )
  const over = check('pkd/check/use-case-budget', [content('pkd.artifact@1', {})], specArtifact, {
    maxCases: 0,
  }) as { escalate?: unknown }
  assert.ok(red(over) && over.escalate, 'over budget is red and escalates (K-314)')
  const reask = check('pkd/check/re-ask-search', [
    content('core.journal@1', {
      entries: [
        { kind: 'question', body: { question: 'Which currency?' } },
        { kind: 'question', body: { question: 'which  currency?' } },
      ],
    }),
  ])
  assert.ok(green(reask), 're-ask-search is never red')
  assert.equal(
    (reask as unknown as { facts: Array<{ value: { repeats: Array<{ withoutSearch: number }> } }> })
      .facts[0].value.repeats[0].withoutSearch,
    1,
  )
  assert.equal(
    rule('pkd/rule/repo-set-needed', [
      { state: 'absent', type: 'pkd.repo-candidates@1', why: 'x' },
    ]),
    false,
    'absent never admits (PI-4)',
  )
  assert.equal(rule('pkd/rule/repo-set-needed', [content('pkd.repo-candidates@1', [])]), false)
  assert.equal(
    rule('pkd/rule/repo-set-needed', [content('pkd.repo-candidates@1', [{ repo: 'g/b' }])]),
    true,
  )

  // ---- S1: one Verdict; an undeclared contract is red with fault plan; escalation-only gate
  const plan = {
    plan: {
      declared: false,
      workOrder: null,
      version: null,
      options: [],
      chosen: null,
      because: '',
      sanity: [],
      strategy: { name: null, source: null },
      moduleCut: '',
      openFacts: [],
    },
    contract: { declared: false, workOrder: null, version: null, cutFrom: null, modules: [] },
    variants: [],
    files: [],
  }
  const pb = check(
    'pkd/check/plan-bundle',
    [content('pkd.artifact@1', {}), content('pkd.repo-set@1', { repos: [] })],
    [{ type: 'pkd.plan-bundle@1', version: 1, hash: 'p', body: plan as unknown as JsonValue }],
  )
  assert.ok(red(pb))
  assert.ok(
    (pb as { findings: Array<{ fault: string; severity: string }> }).findings
      .filter((f) => f.severity !== 'minor')
      .every((f) => f.fault === 'plan'),
  )
  const hold = (evidence: unknown) => content('core.hold@1', { reason: 'decision', evidence })
  assert.equal(
    rule('pkd/rule/escalated-here', [
      hold({ kind: 'counter', counter: { event: 'agent-failure' } }),
    ]),
    true,
  )
  assert.equal(
    rule('pkd/rule/escalated-here', [{ state: 'notApplicable', type: 'core.hold@1' }]),
    false,
  )
  assert.equal(
    rule('pkd/rule/only-reviewer-failure', [
      hold({ kind: 'finding', findings: [{ severity: 'major', gateKind: 'panel' }] }),
    ]),
    true,
  )
  assert.equal(
    rule('pkd/rule/only-reviewer-failure', [
      hold({
        kind: 'finding',
        findings: [
          { severity: 'major', gateKind: 'panel' },
          { severity: 'major', gateKind: 'check' },
        ],
      }),
    ]),
    false,
    'a check red is not a reviewer failure (K-323)',
  )
  assert.equal(
    rule('pkd/rule/plan-has-groups', [
      content('pkd.artifact@1', {
        type: 'pkd.unit-list@1',
        body: { units: [], groups: [{ order: 1 }, { order: 2 }] },
      }),
    ]),
    true,
  )
  assert.equal(
    rule('pkd/rule/plan-has-groups', [
      content('pkd.artifact@1', {
        type: 'pkd.unit-list@1',
        body: { units: [], groups: [{ order: 1 }] },
      }),
    ]),
    false,
  )

  // ---- S2: install classification, commit convention, self review, progress, composer
  assert.equal(classifyInstall('npm ERR! code ETIMEDOUT'), 'transient')
  assert.equal(classifyInstall('npm ERR! code EJSONPARSE package-lock.json'), 'lockfile')
  const run = (exitCode: number, tail = '') =>
    content('core.command-run@1', { profileKey: 'install', exitCode, ref: 'abc', tail })
  assert.equal(
    (check('pkd/check/install-deps', [run(1, 'ECONNRESET')]) as { reason?: string }).reason,
    'install-transient',
    'registry jitter retries as infra (K-335)',
  )
  assert.ok(red(check('pkd/check/install-deps', [run(1, 'ERESOLVE could not resolve')])))
  assert.ok(
    green(
      check('pkd/check/lint', [content('core.command-run@1', { profileKey: 'lint', exitCode: 0 })]),
    ),
  )
  const diff = (commits: unknown[], files: unknown[] = []) =>
    content('pkd.diff@1', { repo: 'g/a', base: 'b', head: 'h', files, commits })
  assert.ok(
    red(
      check('pkd/check/commit-convention', [
        diff([
          { sha: '1', subject: 'did stuff', body: '', trailers: { 'AI-Contribution': 'ai-auto' } },
        ]),
      ]),
    ),
  )
  assert.ok(
    green(
      check('pkd/check/commit-convention', [
        diff([
          {
            sha: '1',
            subject: 'feat(x): add',
            body: '',
            trailers: { 'AI-Contribution': 'ai-auto' },
          },
        ]),
      ]),
    ),
  )
  const src = {
    path: 'src/a.ts',
    status: 'modified',
    added: 1,
    removed: 0,
    classes: [],
    content: 'x',
  }
  assert.ok(
    red(
      check('pkd/check/self-check', [
        diff([{ sha: '1', subject: 'feat: a', body: 'no record', trailers: {} }], [src]),
      ]),
    ),
    'no SELF-REVIEW record is red',
  )
  const record =
    'SELF-REVIEW {"steps":["implementation","self-review"],"reviewedFiles":["src/a.ts"]}'
  assert.ok(
    green(
      check('pkd/check/self-check', [
        diff([{ sha: '1', subject: 'feat: a', body: `x\n${record}`, trailers: {} }], [src]),
      ]),
    ),
  )
  const bare = {
    path: 'src/a.spec.ts',
    status: 'added',
    added: 3,
    removed: 0,
    classes: ['test'],
    content: "it('does', () => {\n  run()\n})\n",
  }
  assert.ok(
    red(check('pkd/check/test-hygiene', [diff([], [bare])])),
    'a test without assertion is red',
  )
  const journal = content('core.journal@1', {
    entries: [{ kind: 'failure', attemptId: 'a2', body: { checks: ['lint', 'types'] } }],
  })
  const stuck = check('pkd/check/progress', [
    journal,
    content('core.last-failure@1', { findings: [{ gateId: 'lint' }, { gateId: 'types' }] }),
  ]) as { escalate?: unknown }
  assert.ok(red(stuck) && stuck.escalate, 'no shrink is no progress and escalates (K-329)')
  assert.ok(
    green(
      check('pkd/check/progress', [
        journal,
        { state: 'notApplicable', type: 'core.last-failure@1' },
      ]),
    ),
    'first attempt is not judged',
  )
  const composed = host.invokeComposer('pkd/composer/implementation', {
    meta,
    verdicts: [],
    facts: makeFactBag([]),
    attempts: [{ id: 'a', unit: 'u1', state: 'failed' }],
  }) as { kind: string; conclusion: { passed: boolean; escalate?: unknown } }
  assert.equal(composed.conclusion.passed, false, 'a failed unit never concludes passed')
  assert.ok(composed.conclusion.escalate)

  // ---- intake: no source named → every configured source; one failing source fails the read
  const tk = (ref: string, ticketType = 'Task') => ({
    ref,
    source: 'internal',
    title: ref,
    description: '',
    status: 'Open',
    ticketType,
    repo: 'g/r',
    project: '',
    line: '',
    creator: 'c',
    assignees: [],
    modifiedUtc: '2026-11-29T00:00:00Z',
  })
  const intakeReq = (params: JsonValue) =>
    ({
      meta,
      run: { id: '', ticket: { system: '', key: '' }, repo: '', planId: null },
      visit: null,
      unit: null,
      ref: { kind: 'change', sha: null },
      params,
      deadline: meta.now,
    }) as never
  const asked: string[] = []
  const tickets = (fail?: string) =>
    ({
      'ticket.read': {
        intakeSources: () => ['erpnext', 'internal'],
        listIntake: async (s: string) => {
          asked.push(s)
          return s === fail
            ? { kind: 'failed', reason: 'core/external:unreachable', detail: { message: 'down' } }
            : {
                kind: 'content',
                value: s === 'internal' ? [tk('AIWB-1'), tk('AIWB-2', 'Bug')] : [tk('E-1')],
              }
        },
      },
    }) as never
  const intake = (await INTAKE_TICKETS.read(
    intakeReq({ issueTypes: { exclude: ['Bug'] } }),
    tickets(),
  )) as { kind: string; value: Array<{ key: string }> }
  assert.deepEqual(asked, ['erpnext', 'internal'], 'every configured source read')
  assert.deepEqual(
    intake.value.map((t) => t.key),
    ['E-1', 'AIWB-1'],
    'union, Bug excluded, ref emitted as key',
  )
  asked.length = 0
  await INTAKE_TICKETS.read(intakeReq({ source: 'internal' }), tickets())
  assert.deepEqual(asked, ['internal'], 'a named source is the only one read')
  assert.equal(
    ((await INTAKE_TICKETS.read(intakeReq({}), tickets('erpnext'))) as { kind: string }).kind,
    'failed',
    'a failing source fails intake',
  )

  console.log(`pkd selfcheck OK (${ids.length} plugins)`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
