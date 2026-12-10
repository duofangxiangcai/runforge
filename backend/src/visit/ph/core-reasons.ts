import type {
  CounterEvent,
  FailureClassName,
  FailureReasonDecl,
  Persistence,
  SlotName,
} from './sdk'

// PH §9.5 (core elements) and §2.10 (standard reasons per slot) as data. Shipped with the image like
// the design's `core-reasons.json`; a component adds a reason by adding a row here (reviewed with it).

export type CoreReasonDecl = FailureReasonDecl & { outOfVisit?: true }

type Row = [
  name: string,
  persistence: Persistence,
  cls: FailureClassName,
  counter: CounterEvent | null,
  describe: string,
  extra?: Partial<CoreReasonDecl>,
]

const ALL_SUBJECTS = ['database', 'cluster', 'backend', 'gitlab-git', 'registry', 'provider'] as const
const OOV = { outOfVisit: true } as const

const rows = (list: Row[]): CoreReasonDecl[] =>
  list.map(([name, persistence, failureClass, counter, describe, extra]) => ({
    name,
    persistence,
    failureClass,
    counter,
    describe,
    ...extra,
  }))

export const CORE_REASONS: Record<`core/${string}`, CoreReasonDecl[]> = {
  'core/workspace': rows([
    ['provision-transient', 'transient', 'infra', 'infra-retry', 'Workspace could not be provisioned (transient)'],
    ['provision-refused', 'permanent', 'config', null, 'Workspace provisioning refused'],
    ['oom-resizable', 'transient', 'infra', 'infra-retry', 'Out of memory; the size can be raised'],
    ['oom-at-ceiling', 'permanent', 'config', null, 'Out of memory at the size ceiling'],
    ['evicted', 'transient', 'infra', 'pressure-requeue', 'Workspace evicted under node pressure'],
    ['no-result', 'permanent', 'agent', 'agent-failure', 'The Attempt ended without a result'],
    ['result-invalid', 'permanent', 'agent', 'agent-failure', 'result.json failed validation'],
    ['image-pull-transient', 'transient', 'infra', 'infra-retry', 'Image pull failed (transient)'],
    ['image-refused', 'permanent', 'config', null, 'Image refused'],
    ['capacity-impossible', 'permanent', 'config', null, 'Requested size can never be admitted'],
    ['session-host-lost', 'transient', 'infra', 'infra-retry', 'Session host lost'],
    ['oom-mem-unreadable', 'permanent', 'config', null, 'Memory limit unreadable; not resized'],
    ['rebuild-beyond-grace', 'transient', 'infra', 'infra-retry', 'Workspace rebuild beyond grace window'],
    ['clone-grant-unavailable', 'transient', 'infra', 'infra-retry', 'Clone credential grant unavailable'],
    ['cluster-credential-rejected', 'permanent', 'config', null, 'Cluster credential rejected'],
    ['networkpolicy-missing', 'permanent', 'config', null, 'NetworkPolicy missing'],
    ['gate-only-unsupported', 'permanent', 'config', null, 'Gate-only Workspace unsupported'],
    ['image-contract-rejected', 'permanent', 'config', null, 'Image does not meet the runner contract'],
    ['clone-grant-reused', 'permanent', 'config', null, 'Clone grant reused'],
    ['image-missing', 'permanent', 'config', null, 'Image missing'],
    ['image-auth', 'permanent', 'config', null, 'Registry authentication failed'],
    ['image-probe-rejected', 'permanent', 'config', null, 'Image probe rejected the image'],
    ['image-probe-transient', 'transient', 'infra', null, 'Image probe failed (transient)', OOV],
    ['cleanup-failed', 'transient', 'infra', null, 'Workspace cleanup failed', OOV],
  ]),
  'core/agent': rows([
    ['cli-error', 'permanent', 'agent', 'agent-failure', 'Agent CLI exited with an error'],
    ['no-traffic', 'transient', 'infra', 'infra-retry', 'Agent produced no model traffic'],
    ['stream-cut', 'transient', 'infra', 'infra-retry', 'Model stream cut'],
    ['admission-refused', 'permanent', 'config', null, 'Agent admission refused'],
    ['inprocess-transient', 'transient', 'infra', 'infra-retry', 'In-process Agent call failed (transient)'],
    ['no-commit', 'permanent', 'agent', 'agent-failure', 'Agent made no commit'],
    ['no-journal', 'permanent', 'agent', 'agent-failure', 'Agent wrote no Journal'],
    ['unregistered', 'permanent', 'config', null, 'Agent not registered'],
    ['cli-not-allowed', 'permanent', 'config', null, 'CLI family not allowed'],
    ['unknown-tier', 'permanent', 'config', null, 'Unknown tier'],
    ['config-contradiction', 'permanent', 'config', null, 'Contradictory Agent configuration'],
    ['registry-unreadable', 'permanent', 'config', null, 'Agent registry unreadable'],
    ['no-owner', 'permanent', 'config', null, 'Agent without owner'],
    ['purpose-unregistered', 'permanent', 'config', null, 'Purpose not registered for the Agent'],
    ['same-model', 'permanent', 'config', null, 'Reviewer uses the author model'],
    ['guardrail-missing', 'permanent', 'config', null, 'Guardrail missing'],
    ['root-user', 'permanent', 'config', null, 'Agent would run as root'],
    ['undeclared-tool', 'permanent', 'config', null, 'Undeclared tool'],
    ['undeclared-host', 'permanent', 'config', null, 'Undeclared egress host'],
    ['empty-egress', 'permanent', 'config', null, 'Empty egress allow-list'],
    ['egress-unresolvable', 'permanent', 'config', null, 'Egress host unresolvable'],
    ['blind-run', 'permanent', 'config', null, 'LaunchSpec without alias token'],
  ]),
  'core/runner': rows([
    ['spec-invalid', 'permanent', 'config', null, 'AttemptSpec invalid'],
    ['clone-transient', 'transient', 'infra', 'infra-retry', 'Clone failed (transient)'],
    ['install-transient', 'transient', 'infra', 'infra-retry', 'Install failed (transient)'],
    ['ref-missing', 'permanent', 'config', null, 'Ref missing'],
    ['clone-auth-rejected', 'permanent', 'config', null, 'Clone authentication rejected'],
    ['harness-var-override', 'permanent', 'config', null, 'Harness variable overridden'],
    ['egress-policy', 'permanent', 'config', null, 'Egress policy violation'],
    ['lockfile-unparsable', 'permanent', 'config', null, 'Lockfile unparsable'],
    ['baseline-install-failed', 'permanent', 'config', null, 'Baseline install failed'],
    ['trailer-mismatch', 'permanent', 'config', null, 'Commit trailer mismatch'],
    ['uid-switch-failed', 'permanent', 'config', null, 'Runner cannot start the CLI under the Agent uid'],
  ]),
  'core/gateway': rows([
    ['purpose-not-admitted', 'permanent', 'infra-resumable', null, 'Purpose not admitted at the gateway', {
      awaits: {
        fact: 'core.purpose-admission@1',
        rule: 'core/rule/purpose-admitted',
        describe: 'The gateway admits the purpose',
      },
    }],
    ['transient-exhausted', 'transient', 'infra', 'infra-retry', 'Gateway retries exhausted'],
    ['balance-exhausted', 'permanent', 'config', null, 'Provider balance exhausted'],
    ['content-refused', 'permanent', 'config', null, 'Provider refused the content'],
    ['reviewer-not-independent', 'permanent', 'config', null, 'Reviewer not independent'],
    ['scoped-token-invalid', 'permanent', 'config', null, 'Scoped token invalid'],
    ['credential-tripwire', 'permanent', 'config', null, 'Credential tripwire fired'],
    ['spend-ceiling', 'permanent', 'config', null, 'Account or daily spend ceiling reached'],
    ['stream-cut-after-output', 'transient', 'infra', 'infra-retry', 'Stream cut after output'],
    ['local-only', 'permanent', 'config', null, 'Content is local-only'],
    ['route-busy', 'permanent', 'config', null, 'Route concurrency cannot serve this Visit'],
    ['queue-deadline', 'transient', 'infra', 'infra-retry', 'Gateway queue deadline passed'],
    ['revoked', 'permanent', 'config', null, 'Token revoked (Attempt or Run ended)'],
  ]),
  'core/external': rows([
    ['credential-rejected', 'permanent', 'config', null, 'External credential rejected'],
    ['transient', 'transient', 'infra', 'infra-retry', 'External call failed (transient)'],
    ['timeout', 'transient', 'infra', 'infra-retry', 'External call timed out'],
    ['rate-limited', 'transient', 'infra', 'infra-retry', 'External system rate-limited the call'],
    ['retry-budget-spent', 'transient', 'infra', 'infra-retry', 'Retry budget spent'],
    ['outage', 'transient', 'infra', 'infra-retry', 'Subject in outage'],
    ['scope-rejected', 'permanent', 'config', null, 'Write outside the allowed scope'],
    ['hook-rejected', 'permanent', 'config', null, 'Server-side hook rejected the write'],
    ['malformed', 'permanent', 'config', null, 'External response malformed'],
    ['cut', 'permanent', 'config', null, 'External content over the byte limit'],
    ['not-found', 'permanent', 'config', null, 'External object not found'],
    ['field-rejected', 'permanent', 'config', null, 'External system rejected a field'],
    ['credential-in-bundle', 'permanent', 'config', null, 'Pushed bundle contains credential-shaped content'],
    ['profile-unknown', 'permanent', 'config', null, 'Runtime profile unknown in the config repository'],
    ['compensation-unavailable', 'permanent', 'config', null, 'Compensation unavailable'],
  ]),
  'core/panel': rows([
    ['lane-no-verdict', 'transient', 'infra', 'lane-no-verdict', 'A review lane returned no verdict'],
  ]),
  'core/check': rows([
    ['command-missing', 'permanent', 'config', null, 'Check command missing from the runtime profile'],
    ['integration-undecided', 'transient', 'infra', 'infra-retry', 'Integration result undecided'],
    ['threw', 'permanent', 'config', null, 'Check threw'],
    ['unparsable', 'permanent', 'config', null, 'Check output unparsable'],
    ['undecided', 'permanent', 'config', null, 'Nothing was executed', {
      outageSubjects: [...ALL_SUBJECTS],
    }],
    ['no-verdict', 'permanent', 'config', null, 'No verdict', { outageSubjects: [...ALL_SUBJECTS] }],
    ['not-implemented', 'permanent', 'config', null, 'Harness part not implemented'],
    ['input-absent', 'permanent', 'config', null, 'Gate input absent'],
  ]),
  'core/visit': rows([
    ['declaration-invalid', 'permanent', 'config', null, 'Station declaration invalid'],
    ['mount-conflict', 'permanent', 'config', null, 'Mount conflict'],
    ['mount-over-budget', 'permanent', 'config', null, 'Mount over budget'],
    ['input-absent-required', 'permanent', 'config', null, 'Required input absent'],
    ['route-missing', 'permanent', 'config', null, 'Route missing'],
    ['move-undelivered', 'transient', 'infra', 'effect-retry', 'Move not delivered'],
    ['environment-fault', 'permanent', 'config', null, 'Environment fault'],
    ['persisted-unreadable', 'permanent', 'config', null, 'Persisted Attempt row unreadable'],
    ['unit-branch-diverged', 'permanent', 'config', null, 'Remote Unit branch moved under force-with-lease'],
    ['abandon-window', 'permanent', 'config', null, 'Visit lease orphaned beyond the abandon window'],
    ['no-progress', 'permanent', 'config', null, 'Visit made no progress within its window'],
    ['escalate', 'permanent', 'config', null, 'Visit escalated to a person'],
    // config, not infra-resumable: no Source produces an observable "Unit list stored" fact (an awaits on
    // core.unit-branch@1 is refused as fact-unwired), so only a person's resume can release it.
    ['unit-list-absent', 'permanent', 'config', null, 'Upstream Unit list not stored'],
  ]),
  'core/plugin-host': rows([
    ['undeclared', 'permanent', 'config', null, 'Plugin failed with an undeclared reason or threw'],
    ['contract-violation', 'permanent', 'config', null, 'Plugin result violates its slot contract'],
    ['plugin-missing', 'permanent', 'config', null, 'Plugin not in the catalogue'],
    ['port-unconfigured', 'permanent', 'config', null, 'Port not configured'],
  ]),
  'core/engine': rows([
    ['no-transition', 'permanent', 'config', null, 'No transition matched'],
    ['station-missing', 'permanent', 'config', null, 'Station missing'],
    ['undecodable-record', 'permanent', 'config', null, 'Record undecodable'],
    ['compensation-unavailable', 'permanent', 'config', null, 'Compensation unavailable'],
    ['repo-out-of-scope', 'permanent', 'config', null, 'Repository out of scope'],
    ['undelivered', 'transient', 'infra', 'effect-retry', 'Effect undelivered'],
    // HLT effect-failed-after-end names this reason (ENG endedOutcomePlan); after a Run ended, never classified.
    ['effect-failed-after-end', 'permanent', 'config', null, 'Effect failed after the Run ended'],
  ]),
  'core/registry': rows([
    ['validation-failed', 'permanent', 'config', null, 'Workflow validation failed'],
    ['unknown-version', 'permanent', 'config', null, 'Unknown workflow version'],
    ['station-missing', 'permanent', 'config', null, 'Station missing'],
    ['store-unavailable', 'transient', 'infra', null, 'Workflow store unavailable', OOV],
    ['config-invalid', 'permanent', 'config', null, 'Configured switch has the wrong type'],
  ]),
  'core/sweep': rows([
    ['read-failed', 'transient', 'infra', null, 'Sweep read failed', OOV],
    ['credential-refused', 'permanent', 'config', null, 'Sweep credential refused'],
    ['no-progress', 'permanent', 'config', null, 'No progress'],
    ['webhook-unverified', 'permanent', 'config', null, 'Webhook unverified'],
  ]),
  'core/human-action': rows([
    ['signer-unresolvable', 'permanent', 'config', null, 'Signer unresolvable'],
    ['external-evidence-unreadable', 'transient', 'infra', null, 'External evidence unreadable', OOV],
    ['assist-failed', 'transient', 'infra', null, 'Assist call failed', OOV],
  ]),
  'core/store': rows([
    ['quota-full', 'transient', 'infra', 'infra-retry', 'Artifact quota full'],
    ['io', 'transient', 'infra', 'effect-retry', 'Store I/O failed'],
    ['artifact-lost', 'permanent', 'config', null, 'Artifact lost after restore'],
    ['hash-mismatch', 'transient', 'infra', 'infra-retry', 'Upload hash mismatch'],
    ['disk-pressure', 'transient', 'infra', 'infra-retry', 'Disk pressure'],
  ]),
}

// §2.10: PH adds these to each plugin of the slot (element = the plugin).
export const STANDARD_REASONS: Partial<Record<SlotName, CoreReasonDecl[]>> = {
  Source: rows([
    ['port-transient', 'transient', 'infra', 'input-read', 'Port read failed after transport retries'],
    ['port-auth', 'permanent', 'config', null, 'Port credential rejected or expired'],
    ['cut', 'permanent', 'config', null, 'Content over maxBytes'],
    ['content-invalid', 'permanent', 'config', null, 'Content malformed or violates the fact schema'],
  ]),
  Compiler: rows([['unparsable', 'permanent', 'agent', 'agent-failure', 'Deliverable unparsable']]),
  Effector: rows([
    ['transient', 'transient', 'infra', 'effect-retry', 'Write failed after transport retries'],
    ['scope-refused', 'permanent', 'config', null, 'Identity, ref pattern, foreign repo or hook refused'],
  ]),
  Deriver: rows([['read-failed', 'transient', 'infra', null, 'An input fact failed', OOV]]),
}

// The effector counters §9.2 allows for an infra row besides the infra loop events.
export const EFFECT_RETRY_ROWS = new Set([
  'core/visit:move-undelivered',
  'core/engine:undelivered',
  'core/store:io',
])
