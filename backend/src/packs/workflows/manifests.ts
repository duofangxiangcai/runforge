import type {
  CheckManifest,
  CompilerManifest,
  ComposerManifest,
  DeriverManifest,
  EffectorManifest,
  FactTypeDecl,
  FactTypeName,
  FailureReasonDecl,
  LocatorManifest,
  PortName,
  RuleManifest,
  SourceManifest,
  WritePortName,
} from '../../visit/ph/sdk'

// Catalogue manifests of every PKD and PKT plugin the built-in WorkflowSources reference
// (PKD.md §6, PKT.md §4), transcribed once. The plugin modules (P4) take their `manifest` from here,
// so the catalogue, the sources and the plugins cannot drift apart. Optional manifest fields the
// WFR reads beyond the slot types: Locator `origins`, Rule tags `repoBinding:*` (V-21, V-74).

type AnyPackManifest =
  | SourceManifest
  | CompilerManifest
  | CheckManifest
  | RuleManifest
  | ComposerManifest
  | (LocatorManifest & { origins: string[] })
  | EffectorManifest
  | DeriverManifest

const KIB = 1024
const MIB = 1024 * KIB
const ANY = {} as const
const base = (
  id: string,
  describe: string,
  owner: string,
  failureReasons: FailureReasonDecl[] = [],
) => ({
  id: id as never,
  contractMajor: 1,
  owner,
  describe,
  failureReasons,
})
const owner = (id: string): string =>
  id.startsWith('pkt/') ? 'team:workbench-toolchain' : 'team:workbench-delivery'
const fact = (name: string, origin: FactTypeDecl['origin'] = 'external'): FactTypeDecl => ({
  name: name as FactTypeName,
  schema: ANY,
  origin,
})
const config = (name: string, describe: string): FailureReasonDecl => ({
  name,
  persistence: 'permanent',
  failureClass: 'config',
  counter: null,
  describe,
})
const awaiting = (
  name: string,
  factName: string,
  rule: string,
  describe: string,
): FailureReasonDecl => ({
  name,
  persistence: 'permanent',
  failureClass: 'infra-resumable',
  counter: null,
  awaits: { fact: factName as FactTypeName, rule: rule as never, describe },
  describe,
})
const transient = (name: string, describe: string): FailureReasonDecl => ({
  name,
  persistence: 'transient',
  failureClass: 'infra',
  counter: 'infra-retry',
  describe,
})

function src(
  id: string,
  produces: string,
  ports: PortName[],
  maxBytes: number,
  opts: {
    modes?: Array<'preload' | 'onDemand'>
    origin?: FactTypeDecl['origin']
    reasons?: FailureReasonDecl[]
  } = {},
): SourceManifest {
  return {
    ...base(id, `Source ${produces}`, owner(id), opts.reasons),
    slot: 'Source',
    produces: fact(produces, opts.origin),
    modes: opts.modes ?? ['preload'],
    ports,
    maxBytes,
  }
}
function cmp(
  id: string,
  reads: string[],
  produces: string[],
  opts: { reasons?: FailureReasonDecl[]; factsIn?: string[] } = {},
): CompilerManifest {
  return {
    ...base(id, `Compiler → ${produces.join(', ')}`, owner(id), opts.reasons),
    slot: 'Compiler',
    reads,
    maxInputBytes: 8 * MIB,
    produces: produces.map((name) => ({ name: name as never, schema: ANY })),
    ...(opts.factsIn ? { factsIn: opts.factsIn as FactTypeName[] } : {}),
  }
}
function chk(
  id: string,
  factsIn: string[],
  opts: {
    profileKey?: string
    opinion?: boolean
    factsOut?: string[]
    reasons?: FailureReasonDecl[]
    incremental?: boolean
  } = {},
): CheckManifest {
  return {
    ...base(id, `Check ${id.split('/').pop()}`, owner(id), opts.reasons),
    slot: 'Check',
    runsIn: opts.profileKey ? ['workspace'] : ['backend'],
    ...(opts.profileKey
      ? {
          command: {
            profileKey: opts.profileKey,
            outputs: ['report.json'],
            timeoutS: 1800,
            configFrom: 'target-ref' as const,
          },
        }
      : {}),
    evidence: opts.opinion ? 'opinion' : 'evidence',
    factsIn: factsIn as FactTypeName[],
    factsOut: (opts.factsOut ?? []).map((n) => fact(n, 'harness')),
    ...(opts.incremental ? { incremental: { by: 'blob' as const } } : {}),
  }
}
function rule(id: string, factsIn: string[], tags: string[] = []): RuleManifest {
  return {
    ...base(id, `Rule ${id.split('/').pop()}`, owner(id)),
    slot: 'Rule',
    factsIn: factsIn as FactTypeName[],
    ...(tags.length ? { tags: tags as RuleManifest['tags'] } : {}),
  }
}
function composer(id: string, factsIn: string[]): ComposerManifest {
  return {
    ...base(id, `Composer ${id.split('/').pop()}`, owner(id)),
    slot: 'Composer',
    factsIn: factsIn as FactTypeName[],
  }
}
function locator(id: string, origins: string[]): LocatorManifest & { origins: string[] } {
  return {
    ...base(id, `Locator ${id.split('/').pop()}`, owner(id)),
    slot: 'Locator',
    factsIn: [],
    origins,
  }
}
function eff(
  id: string,
  ports: Array<PortName | WritePortName>,
  opts: {
    confirm?: boolean
    expect?: boolean
    reasons?: FailureReasonDecl[]
    refusalReasons?: string[]
    factsOut?: string[]
  } = {},
): EffectorManifest {
  return {
    ...base(id, `Effector ${id.split('/').pop()}`, owner(id), opts.reasons),
    slot: 'Effector',
    ports,
    confirm: opts.confirm ?? false,
    expect: opts.expect ?? false,
    ...(opts.refusalReasons ? { refusalReasons: opts.refusalReasons } : {}),
    ...(opts.factsOut ? { factsOut: opts.factsOut.map((n) => fact(n)) } : {}),
  }
}
function der(id: string, factsIn: string[], signals: string[]): DeriverManifest {
  return {
    ...base(id, `Deriver ${id.split('/').pop()}`, owner(id)),
    slot: 'Deriver',
    factsIn: factsIn as FactTypeName[],
    signals,
  }
}

const A = 'pkd.artifact@1'
const DIFF = 'pkd.diff@1'
const POLICY = 'pkd.path-policy@1'
const RUN_CMD = 'core.command-run@1'
const LEDGER = 'core.ledger@1'

export const PACK_MANIFESTS: readonly AnyPackManifest[] = [
  // ---------------- PKD Source@1 (§6.1)
  src('pkd/source/intake-tickets', 'pkd.ticket-list@1', ['ticket.read'], MIB),
  src('pkd/source/ticket', 'pkd.ticket@1', ['ticket.read'], 256 * KIB, {
    reasons: [config('ticket-deleted', 'Ticket deleted at the source')],
  }),
  src('pkd/source/ticket-amendments', 'pkd.ticket-amendments@1', ['ticket.read'], 64 * KIB),
  src('pkd/source/clarification-answers', 'pkd.clarification-answers@1', ['ticket.read'], 64 * KIB),
  src('pkd/source/kb', 'pkd.kb-hits@1', ['wiki.read'], 128 * KIB, { modes: ['onDemand'] }),
  src('pkd/source/repo-candidates', 'pkd.repo-candidates@1', ['gitHost.read'], 32 * KIB),
  src('pkd/source/repo-set', 'pkd.repo-set@1', ['ledger.read'], 16 * KIB, { origin: 'harness' }),
  src('pkd/source/reentry', 'pkd.reentry@1', ['artifact.read', 'ledger.read'], 64 * KIB, {
    origin: 'harness',
  }),
  src('pkd/source/previous-deliverable', 'pkd.previous-deliverable@1', ['artifact.read'], 2 * MIB, {
    origin: 'harness',
  }),
  src('pkd/source/artifact', A, ['artifact.read'], MIB, { origin: 'harness' }),
  src('pkd/source/impact-grading', 'pkd.impact-grading@1', ['ledger.read'], 32 * KIB, {
    origin: 'harness',
  }),
  src('pkd/source/unit-brief', 'pkd.unit-brief@1', ['artifact.read'], 128 * KIB, {
    origin: 'harness',
  }),
  src('pkd/source/diff', DIFF, ['gitHost.read'], 2 * MIB),
  src('pkd/source/path-policy', POLICY, ['configRepo.read'], 32 * KIB),
  src('pkd/source/repo-tree', 'pkd.repo-tree@1', ['gitHost.read'], 8 * MIB),
  src('pkd/source/ci-cause', 'pkd.ci-cause@1', ['ciCause.read'], 64 * KIB, {
    reasons: [
      awaiting(
        'ci-not-conclusive',
        'pkd.ci-cause@1',
        'pkd/rule/ci-conclusive',
        'A conclusive CiCause for the head',
      ),
    ],
  }),
  src('pkd/source/mr-state', 'pkd.mr-state@1', ['gitHost.read'], 32 * KIB),
  src('pkd/source/review-view', 'pkd.review-view@1', ['artifact.read', 'gitHost.read'], MIB, {
    origin: 'harness',
  }),
  src('pkd/source/ladder', 'pkd.ladder@1', ['configRepo.read'], 16 * KIB),
  src('pkd/source/deploy-records', 'pkd.deploy-record@1', ['deployObservation.read'], 64 * KIB, {
    reasons: [
      awaiting(
        'deploy-not-observed',
        'pkd.deploy-record@1',
        'pkd/rule/level-deployed',
        'The level is observed deployed',
      ),
    ],
  }),
  src('pkd/source/probes', 'pkd.probe-result@1', ['deployObservation.read'], 64 * KIB),
  src('pkd/source/runtime-binding', 'pkd.runtime-binding@1', ['configRepo.read'], 16 * KIB, {
    reasons: [
      awaiting(
        'binding-not-active',
        'pkd.runtime-binding@1',
        'pkd/rule/binding-observed',
        'The runtime binding is active',
      ),
    ],
  }),
  src('pkd/source/pipeline-declaration', 'pkd.pipeline-declaration@1', ['gitHost.read'], 64 * KIB),
  src('pkd/source/protected-branch', 'pkd.protected-branch@1', ['gitHost.read'], 8 * KIB),
  src('pkd/source/wiki-page', 'pkd.wiki-page@1', ['wiki.read'], 512 * KIB),
  src('pkd/source/upstream-version', 'pkd.upstream-version@1', ['artifact.read'], 4 * KIB, {
    origin: 'harness',
  }),
  src('pkd/source/open-facts', 'pkd.open-facts@1', ['ledger.read'], 32 * KIB, {
    origin: 'harness',
  }),

  // ---------------- PKD Compiler@1 (§6.2)
  cmp('pkd/compiler/spec-bundle', ['spec/**', 'result.json'], ['pkd.spec-bundle@1'], {
    reasons: [config('bundle-unreadable', 'Spec bundle unreadable')],
  }),
  cmp(
    'pkd/compiler/plan-bundle',
    ['plan/**'],
    ['pkd.plan-bundle@1', 'pkd.contract@1', 'pkd.unit-list@1'],
  ),
  cmp('pkd/compiler/visual-baseline', ['visual/**'], ['pkd.visual-baseline@1']),
  cmp('pkd/compiler/mr-head', ['result.json'], ['pkd.mr@1']),
  cmp('pkd/compiler/accepted-tests', ['tests/**'], ['pkd.accepted-tests@1'], {
    factsIn: [RUN_CMD],
  }), // K-341: the merge-base run
  cmp('pkd/compiler/review-digest-fallback', [], ['pkd.review-digest@1'], {
    factsIn: [
      'pkd.mr-state@1',
      'pkd.ci-cause@1',
      'pkd.impact-grading@1',
      'core.last-failure@1',
      'pkd.review-view@1',
    ], // K-358: facts only
  }),
  cmp('pkd/compiler/doc-change', ['docs/**'], ['pkd.doc-change@1'], {
    factsIn: ['pkd.wiki-page@1'],
  }),

  // ---------------- PKD Check@1 (§6.3)
  chk('pkd/check/spec-version-invariant', [A, LEDGER]),
  chk('pkd/check/spec-structure', [A]),
  chk('pkd/check/use-case-budget', [A]),
  chk('pkd/check/re-ask-search', ['core.journal@1'], { factsOut: ['pkd.repeat-question@1'] }),
  chk('pkd/check/spec-collateral', [A, 'pkd.reentry@1'], { factsOut: ['pkd.collateral@1'] }),
  chk('pkd/check/plan-bundle', [A, 'pkd.repo-set@1']),
  chk('pkd/check/install-deps', [RUN_CMD], {
    profileKey: 'install',
    reasons: [
      transient('install-transient', 'Install failed transiently'),
      config('lockfile-unparsable', 'Lockfile unparsable'),
    ],
  }),
  chk('pkd/check/lint', [RUN_CMD], { profileKey: 'lint' }),
  chk('pkd/check/typecheck', [RUN_CMD], { profileKey: 'typecheck' }),
  chk('pkd/check/format', [RUN_CMD], { profileKey: 'format' }),
  chk('pkd/check/unit-tests', [RUN_CMD], { profileKey: 'test' }),
  chk('pkd/check/ci-lint', [RUN_CMD], { profileKey: 'ci-lint' }),
  chk('pkd/check/ci-file-content', [DIFF, POLICY]),
  chk('pkd/check/test-hygiene', [DIFF]),
  chk('pkd/check/edge-case-coverage', [DIFF, A]),
  chk('pkd/check/i18n-keys', [DIFF]),
  chk('pkd/check/commit-convention', [DIFF]),
  chk('pkd/check/red-first', [RUN_CMD], { profileKey: 'test-changed', incremental: true }),
  chk('pkd/check/self-check', [DIFF], { incremental: true }),
  chk('pkd/check/contract-coverage', [A, DIFF]),
  chk('pkd/check/plan-write-scope', [DIFF, 'core.plan@1']),
  chk('pkd/check/progress', ['core.journal@1', 'core.last-failure@1']),
  chk('pkd/check/integration', [RUN_CMD], { profileKey: 'test' }),
  chk('pkd/check/acceptance-scenarios', [RUN_CMD], { profileKey: 'e2e' }),
  chk('pkd/check/ci-verdict', ['pkd.ci-cause@1']),
  chk('pkd/check/protected-paths', [DIFF, POLICY]),
  chk('pkd/check/test-write-path', [DIFF]),
  chk('pkd/check/red-on-merge-base', [RUN_CMD], { profileKey: 'test-new-on-base' }),
  chk('pkd/check/red-without-fix', [RUN_CMD, A], { profileKey: 'test-new' }),
  chk('pkd/check/expected-derivable', [A]),
  chk('pkd/check/diff-disposition', [DIFF, A]),
  chk('pkd/check/impact-surface', [DIFF], { factsOut: ['pkd.impact@1'] }),
  chk('pkd/check/contract-copy-match', ['core.peer-heads@1', A]),
  chk('pkd/check/exploration-findings', [RUN_CMD]),
  chk('pkd/check/security-triggered', [RUN_CMD], { profileKey: 'security-repro' }),
  chk('pkd/check/visual-diff', [RUN_CMD, LEDGER], { profileKey: 'visual' }),
  chk('pkd/check/review-pass', [DIFF], { opinion: true }),
  chk('pkd/check/digest-complete', [A]),
  chk('pkd/check/release-declaration', ['pkd.pipeline-declaration@1']),
  chk('pkd/check/level-outcome', ['pkd.deploy-record@1', 'pkd.probe-result@1', 'pkd.ladder@1']),
  chk('pkd/check/deploy-before-go', ['pkd.deploy-record@1', LEDGER]),
  chk('pkd/check/protected-branch', ['pkd.protected-branch@1']),
  chk('pkd/check/doc-scope', [A, DIFF]),
  chk('pkd/check/doc-links', [A]),
  chk('pkd/check/doc-template', [A]),
  chk('pkd/check/doc-terminology', [A]),
  chk('pkd/check/doc-secrets', [A]),
  chk('pkd/check/doc-base-fresh', [A, 'pkd.wiki-page@1']),
  chk('pkd/check/doc-claims', [A, DIFF]),
  chk('pkd/check/doc-classes', [A, 'pkd.wiki-page@1'], { factsOut: ['pkd.doc-classes@1'] }),

  // ---------------- PKD Rule@1 (§6.4)
  rule('pkd/rule/repo-has-binding', ['pkd.runtime-binding@1'], ['repoBinding:required']),
  rule('pkd/rule/repo-set-needed', ['pkd.repo-candidates@1', 'core.config@1']),
  rule('pkd/rule/repo-set-decided', ['core.action@1']),
  rule('pkd/rule/action-is-confirm', ['core.action@1']),
  rule('pkd/rule/confirmed-without-binding', [LEDGER]),
  rule('pkd/rule/escalated-here', ['core.hold@1']),
  rule('pkd/rule/only-reviewer-failure', ['core.hold@1']),
  rule('pkd/rule/is-plan-lead', ['core.plan@1']),
  rule('pkd/rule/plan-has-groups', [A]),
  rule('pkd/rule/plan-all-members-terminal', ['core.plan@1']),
  rule('pkd/rule/is-plan-member', ['core.plan@1']),
  rule('pkd/rule/is-pair-member', ['core.plan@1']),
  rule('pkd/rule/pair-ready', ['core.plan@1']),
  rule('pkd/rule/upstream-done', ['pkd.upstream-version@1']),
  rule('pkd/rule/ui-touched', [DIFF, POLICY]),
  rule('pkd/rule/sensitive-paths-touched', [DIFF, POLICY]),
  rule('pkd/rule/advance-allowed', ['core.run@1', DIFF, POLICY, 'core.config@1']),
  rule('pkd/rule/ci-green', ['pkd.ci-cause@1', 'pkd.mr-state@1']),
  rule('pkd/rule/approval-after-push', ['pkd.mr-state@1', 'core.action@1']),
  rule('pkd/rule/level-needs-go', ['pkd.ladder@1', 'core.run@1']),
  rule('pkd/rule/previous-level-released', [LEDGER, 'pkd.ladder@1']),
  rule('pkd/rule/binding-absent', ['pkd.runtime-binding@1']),
  rule('pkd/rule/config-switch', ['core.config@1'], ['configSwitch']),
  rule('pkd/rule/ci-conclusive', ['pkd.ci-cause@1']),
  rule('pkd/rule/level-deployed', ['pkd.deploy-record@1']),
  rule('pkd/rule/binding-observed', ['pkd.runtime-binding@1']),
  rule('pkd/rule/docs-eligible', [LEDGER], ['eligibility']),
  rule('pkd/rule/has-doc-change', [A]),
  rule('pkd/rule/needs-human-confirmation', ['pkd.doc-classes@1']),
  rule('pkd/rule/reviewer-rejected', [LEDGER]),

  // ---------------- PKD Composer@1, Locator@1, Effector@1, Deriver@1 (§6.5–§6.8)
  composer('pkd/composer/implementation', []),
  composer('pkd/composer/qa', [LEDGER, 'pkd.impact@1']),
  composer('pkd/composer/docs', [A]),
  locator('pkd/locator/by-fault', ['spec', 'plan', 'implementation', 'tests', 'readiness', 'docs']),
  locator('pkd/locator/review-default', ['implementation', 'plan', 'spec']),
  eff('pkd/effector/ledger-write', ['ledger.write'], { expect: true }),
  eff('pkd/effector/quarantine-update', ['ledger.read', 'ledger.write'], { expect: true }),
  eff('pkd/effector/repo-set', ['ledger.write'], { expect: true }),
  eff('pkd/effector/create-plan', ['ledger.write'], {
    expect: true,
    reasons: [config('groups-invalid', 'Plan groups invalid')],
  }),
  eff('pkd/effector/ticket-comment', ['ticket.write'], { confirm: true }),
  eff('pkd/effector/notify', ['notify.send']),
  eff('pkd/effector/publish-mr', ['gitHost.write'], {
    confirm: true,
    expect: true,
    factsOut: ['pkd.mr-state@1', 'pkd.ci-cause@1'],
  }),
  eff('pkd/effector/commit-tests', ['gitHost.git'], { confirm: true, expect: true }),
  eff('pkd/effector/publish-mr-meta', ['gitHost.write'], { confirm: true, expect: true }),
  eff('pkd/effector/undraft', ['gitHost.write'], { confirm: true, expect: true }),
  eff('pkd/effector/merge', ['gitHost.write', 'gitHost.read', 'ciCause.read'], {
    confirm: true,
    expect: true,
    refusalReasons: ['merge-conflict'],
    reasons: [
      config('head-pipeline-not-green', 'Head pipeline not green'),
      config('head-moved', 'MR head moved since the accept'),
    ],
  }),
  eff('pkd/effector/wiki-write', ['wiki.write'], {
    confirm: true,
    expect: true,
    reasons: [
      'needs-confirmation',
      'check-red',
      'review-rejected',
      'rounds-at-limit',
      'no-authorization',
      'patch-refused',
    ].map((n) => config(n, `Wiki write refused: ${n}`)),
  }),
  der('pkd/deriver/ci-cause', ['pkd.ci-cause@1'], ['ci-code-red', 'ci-attention', 'ci-attributed']),

  // ---------------- PKT (PKT.md §4)
  src('pkt/source/repo-evidence', 'pkt.repo-evidence@1', ['gitHost.read'], 2 * MIB),
  src('pkt/source/runtime-binding', 'pkt.runtime-binding@1', ['configRepo.read'], 16 * KIB, {
    reasons: [
      awaiting(
        'binding-not-active',
        'pkt.runtime-binding@1',
        'pkt/rule/binding-observed',
        'The runtime binding is active',
      ),
    ],
  }),
  cmp(
    'pkt/compiler/toolchain-profile',
    ['toolchain/profile.*', 'result.json'],
    ['pkt.toolchain-profile@1'],
  ),
  cmp('pkt/compiler/image-declaration', ['toolchain/image/**'], ['pkt.image-declaration@1']),
  chk('pkt/check/runtime-commands', [A, 'pkt.repo-evidence@1']),
  chk('pkt/check/image-declaration', [A]),
  chk('pkt/check/toolchain-ci', ['pkd.ci-cause@1'], {
    reasons: [
      config('image-contract-cert-refused', 'Image contract probe certificate refused'),
      transient('image-contract-transient', 'Image contract probe transient'),
    ],
  }),
  chk('pkt/check/binding-active', ['pkt.runtime-binding@1']),
  rule('pkt/rule/repo-without-binding', ['pkt.runtime-binding@1'], ['repoBinding:absent']),
  rule('pkt/rule/approval-enabled', ['core.config@1'], ['configSwitch']),
  rule('pkt/rule/binding-observed', ['pkt.runtime-binding@1']),
  locator('pkt/locator/by-fault', ['profile', 'image', 'binding']),
  eff('pkt/effector/open-mr', ['gitHost.write', 'gitHost.git'], {
    confirm: true,
    expect: true,
    factsOut: ['pkd.mr-state@1', 'pkd.ci-cause@1'],
  }), // K-386
  eff('pkt/effector/merge-mr', ['gitHost.write', 'configRepo.write', 'ciCause.read'], {
    confirm: true,
    expect: true,
    reasons: [config('pipeline-not-green', 'Pipeline not green')],
    factsOut: ['pkt.runtime-binding@1'], // K-387: the merged binding MR activates the binding
  }),
  eff('pkt/effector/write-binding', ['configRepo.write'], {
    confirm: true,
    expect: true,
    factsOut: ['pkt.runtime-binding@1', 'pkd.ci-cause@1'],
  }), // K-387
]
