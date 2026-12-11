import { z } from 'zod'

// WFR §5: the WorkflowSource schema, schemaVersion 1. The one normative definition of every
// declarable element. Objects are strict (unknown keys are V-02). A few closed vocabularies are kept
// as plain strings here so that their own rule (V-32 Counter event, V-35 Deadline onExpire, V-52
// deprecated names) reports them instead of a generic V-02.

export const SCHEMA_VERSIONS = [1] as const
export const ACCOUNT_ROLES = ['Admin', 'Operator', 'Developer', 'Viewer'] as const
export const HOLD_REASONS = [
  'decision',
  'question',
  'limit',
  'failure',
  'stopped',
  'outOfRepo',
  'awaiting',
  'interrupt',
] as const
export const FAILURE_CLASSES = ['agent', 'infra', 'infra-resumable', 'config'] as const
export const NOT_RUN_REASONS = [
  'threw',
  'unparsable',
  'undecided',
  'no-verdict',
  'not-implemented',
  'missing-input',
] as const
export const SLOTS = [
  'Source',
  'Compiler',
  'Check',
  'Rule',
  'Composer',
  'Locator',
  'Effector',
  'Deriver',
] as const
export const HUMAN_ACTIONS = [
  'resume',
  'accept',
  'sendback',
  'rejudge',
  'comment',
  'clear',
  'reopen',
  'promote',
  'answer',
] as const

export type AccountRole = (typeof ACCOUNT_ROLES)[number]
export type HoldReason = (typeof HOLD_REASONS)[number]
export type FailureClass = (typeof FAILURE_CLASSES)[number]
export type NotRunReason = (typeof NOT_RUN_REASONS)[number]
export type Slot = (typeof SLOTS)[number]

const duration = z
  .string()
  .regex(/^P(?!$)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+S)?)?$/, 'ISO-8601 duration')
const principal = z
  .string()
  .regex(/^(user:.+|email:.+|accountRole:(Admin|Operator|Developer|Viewer))$/, 'Principal')
const accountRole = z.enum(ACCOUNT_ROLES)
const holdReason = z.enum(HOLD_REASONS)
const ident = z.string().min(1)
const params = z.record(z.string(), z.unknown())

export const pluginRef = z.strictObject({
  plugin: ident,
  major: z.number().int().positive().optional(),
  params: params.optional(),
})
export type PluginRef = z.infer<typeof pluginRef>

export type RuleExpr = PluginRef | { all: RuleExpr[] } | { any: RuleExpr[] } | { not: RuleExpr }
export const ruleExpr: z.ZodType<RuleExpr> = z.lazy(() =>
  z.union([
    pluginRef,
    z.strictObject({ all: z.array(ruleExpr).min(1) }),
    z.strictObject({ any: z.array(ruleExpr).min(1) }),
    z.strictObject({ not: ruleExpr }),
  ]),
)

const artifactRef = z.strictObject({ station: ident, type: ident })
export type ArtifactRef = z.infer<typeof artifactRef>

const deadline = z.strictObject({
  after: duration,
  onExpire: z.string(), // V-35
  dispose: z.enum(['reclaimWorkspace', 'dropPendingItem']).optional(),
  audience: z.array(principal).optional(),
})
export type Deadline = z.infer<typeof deadline>

const actionPolicy = z.strictObject({
  admit: z.array(ruleExpr).optional(),
  record: z
    .strictObject({
      findingRulings: z.boolean().optional(),
      chosenArtifacts: z.boolean().optional(),
      readingTrace: z.boolean().optional(),
    })
    .optional(),
  act: z.array(ident).optional(),
  accountRoles: z.array(accountRole).optional(),
})
export type ActionPolicy = z.infer<typeof actionPolicy>

export const humanPolicy = z.strictObject({
  evidence: z.enum(['inApp', 'externalFact']),
  signers: z.array(principal),
  quorum: z.number().int().positive().optional(),
  excludeExecutor: z.boolean().optional(), // V-29: false is refused
  excludeBot: z.boolean().optional(),
  actions: z.partialRecord(z.enum(HUMAN_ACTIONS), actionPolicy),
  override: z.boolean().optional(),
  boundTo: z
    .union([
      artifactRef,
      z.strictObject({ artifact: artifactRef.optional(), facts: z.array(ident).optional() }),
    ])
    .optional(),
  audience: z.array(principal).optional(),
  assist: z.strictObject({ agent: ident, purpose: ident }).optional(),
  detached: z.boolean().optional(),
  deadline: deadline.optional(),
})
export type HumanPolicy = z.infer<typeof humanPolicy>

const onAbsentAction = z.enum(['red', 'notRun', 'hold'])
const onAbsent = z.union([
  onAbsentAction,
  z.strictObject({
    default: onAbsentAction,
    byReason: z.partialRecord(z.enum(NOT_RUN_REASONS), onAbsentAction).optional(),
  }),
])
export type OnAbsent = z.infer<typeof onAbsent>

const input = z.strictObject({
  name: ident,
  source: pluginRef,
  mode: z.enum(['preload', 'onDemand']).optional(),
  required: z.union([z.boolean(), ruleExpr]).optional(),
  visibleTo: z
    .union([
      z.literal('station'),
      z.strictObject({ workers: z.array(ident) }),
      z.strictObject({ lanes: z.array(ident) }),
    ])
    .optional(),
  mountAt: z.enum(['harness', 'worktree']).optional(),
  unit: z.boolean().optional(),
  ref: z.enum(['change', 'mergeBase', 'merged']).optional(),
  await: z.strictObject({ timeout: duration }).optional(),
  phase: ident.optional(),
})
export type Input = z.infer<typeof input>

const gateMode = z.enum(['stopAtFirstRed', 'collectAll'])

const lane = z.strictObject({
  id: ident,
  agent: ident,
  guide: ident.optional(),
  material: z.array(ident).optional(),
})
const panel = z.strictObject({
  lanes: z.array(lane).min(1),
  select: z.strictObject({
    core: z.array(ident),
    bySize: z
      .array(z.strictObject({ minChangedLines: z.number().int(), add: z.array(ident) }))
      .optional(),
    conditional: z.array(z.strictObject({ when: ruleExpr, add: z.array(ident) })).optional(),
  }),
  material: z.array(input),
  acceptRejections: z.boolean().optional(),
  quorum: z.number().int().positive().optional(),
  laneBudget: z.strictObject({ duration }),
  lateVerdicts: z.enum(['drop', 'keep']).optional(),
})
export type Panel = z.infer<typeof panel>

export const gate = z.strictObject({
  id: ident,
  kind: z.enum(['check', 'panel', 'human']),
  force: z.enum(['gating', 'advisory']).optional(),
  when: ruleExpr.optional(),
  onAbsent: onAbsent.optional(),
  disclose: z.boolean().optional(),
  verdictScope: z.enum(['tree', 'codeTreeExcludingCi', 'noReuse']).optional(),
  check: z
    .strictObject({
      plugin: pluginRef,
      runsIn: z.enum(['backend', 'workspace']),
      command: ident.optional(),
      baseline: z.boolean().optional(),
      rerunRedsOnce: z.boolean().optional(),
    })
    .optional(),
  panel: panel.optional(),
  human: humanPolicy.optional(),
})
export type Gate = z.infer<typeof gate>

const unitSpec = z.strictObject({
  from: artifactRef,
  order: z.enum(['parallel', 'dag']),
  join: z
    .strictObject({
      integrate: z.literal('merge'),
      gates: z.array(gate),
      mode: gateMode.optional(),
    })
    .optional(),
  carryOver: z.strictObject({ slice: artifactRef }).optional(),
})

const worker = z.strictObject({
  agent: ident,
  modelTier: ident.optional(),
  guide: ident.optional(),
  fanout: z.enum(['none', 'single', 'units']),
  units: unitSpec.optional(),
  inputs: z.array(input).optional(),
  installBeforeAgent: z.boolean().optional(),
  detached: z.boolean().optional(),
  fallback: z.strictObject({ compiler: pluginRef.optional(), artifact: ident }).optional(),
  carryOver: z.boolean().optional(),
})
export type Worker = z.infer<typeof worker>

const phase = z.strictObject({
  name: ident,
  rank: z.number(),
  force: z.enum(['gating', 'advisory']).optional(),
  when: ruleExpr.optional(),
  worker: worker.optional(),
  gates: z.array(gate),
  mode: gateMode.optional(),
  onAbsent: onAbsent.optional(),
  safePoint: z.boolean().optional(),
  background: z.boolean().optional(),
  estimateS: z.number().int().positive().optional(), // K-156: expected wall time; VEX cuts advisory phases first
})
export type Phase = z.infer<typeof phase>

const onFailAtom = z.union([
  z.enum(['retry', 'escalate', 'end', 'ignore', 'refuse']),
  z.strictObject({ sendback: ident }),
])
export type OnFail = z.infer<typeof onFailAtom>

const effect = z.strictObject({
  name: ident,
  effector: pluginRef,
  when: z
    .union([
      z.enum(['onEnter', 'onAccept', 'onAct']),
      z.strictObject({ onPhase: ident }),
      z.strictObject({ onFact: ident }),
      z.strictObject({ onHold: z.string() }), // V-59 names the HoldReason
    ])
    .optional(),
  rule: ruleExpr.optional(),
  from: artifactRef.optional(),
  scope: z.enum(['run', 'plan']).optional(),
  confirm: z.boolean().optional(),
  expect: z.boolean().optional(),
  compensate: pluginRef.optional(),
  onFail: z
    .union([
      onFailAtom,
      z.strictObject({ default: onFailAtom, byReason: z.record(z.string(), onFailAtom) }),
    ])
    .optional(),
  throttle: ident.optional(),
})
export type Effect = z.infer<typeof effect>

const ledger = z.strictObject({
  name: ident,
  key: z.array(ident).min(1),
  read: pluginRef,
  write: pluginRef,
  writers: z.array(ident),
  edit: humanPolicy,
  holdsPendingItems: z.boolean().optional(),
})
export type Ledger = z.infer<typeof ledger>

const pendingItems = z.strictObject({
  ledger: ident,
  actions: z.array(
    z.strictObject({
      name: ident,
      admit: z.array(ruleExpr).optional(),
      act: z.array(ident).optional(),
      accountRoles: z.array(accountRole).optional(),
    }),
  ),
  deadline: deadline.optional(),
  workspace: z.enum(['reclaimOnCreate', 'keepUntilDeadline']),
})

export const PER = ['attempt', 'visit', 'unit', 'run', 'chain', 'artifact'] as const
export const RESET_ON = [
  'accepted',
  'humanDecision',
  'entryFromOtherStation',
  'humanAnswer',
] as const
const counterDecl = z.strictObject({
  event: z.string(), // V-32
  per: z.enum(PER).optional(),
  chain: z.array(ident).optional(),
  window: z.enum(['all', 'consecutive']).optional(),
  resetOn: z.array(z.enum(RESET_ON)).optional(),
  skip: z.array(z.enum(FAILURE_CLASSES)).optional(),
  free: z.number().int().nonnegative().optional(),
  limit: z.number().int(),
  dedupe: z.string().optional(), // V-33
  also: z.array(z.strictObject({ per: z.literal('run'), limit: z.number().int() })).optional(),
})
export type CounterDecl = z.infer<typeof counterDecl>

const route = z.strictObject({
  fault: ident,
  target: ident,
  reopen: z
    .strictObject({
      artifacts: z.array(ident).optional(),
      units: z.enum(['faulted', 'all']).optional(),
    })
    .optional(),
  charge: z.boolean(),
  counter: z.enum(['downstream-sendback', 'readiness-sendback', 'agent-failure']).optional(),
})
export type Route = z.infer<typeof route>
const reopenSpec = z.strictObject({
  artifacts: z.array(ident).optional(),
  units: z.enum(['faulted', 'all']).optional(),
})
export type ReopenSpec = z.infer<typeof reopenSpec>

export const station = z.strictObject({
  id: ident,
  role: ident,
  owner: z.array(principal),
  mode: z.enum(['auto', 'manual']).optional(),
  inputs: z.array(input).optional(),
  phases: z.array(phase).min(1),
  outputs: z.array(z.strictObject({ type: ident, compiler: pluginRef.optional() })).optional(),
  composer: pluginRef.optional(),
  locator: pluginRef.optional(),
  derivers: z
    .array(z.strictObject({ deriver: pluginRef, facts: z.array(ident), emits: z.array(ident) }))
    .optional(),
  effects: z.array(effect).optional(),
  ledgers: z.array(ledger).optional(),
  counters: z.array(counterDecl).optional(),
  budget: z
    .strictObject({
      duration: duration.optional(),
      tokens: z.number().optional(),
      readingTime: duration.optional(),
      promptSize: z.number().optional(),
    })
    .optional(),
  routing: z.array(route).optional(),
  failureClasses: z
    .array(
      z.strictObject({
        class: z.enum(FAILURE_CLASSES),
        disposition: z.enum(['retry', 'holdAtOnce', 'notRun']).optional(),
        counter: z.string().optional(),
      }),
    )
    .optional(),
  runtimeProfile: ident.optional(),
  guardrail: ident.optional(),
  interrupt: z
    .strictObject({
      watch: z.array(z.strictObject({ artifact: artifactRef, source: pluginRef })),
      safePoints: z.array(z.literal('layerBoundary')),
      upstreamDone: ruleExpr,
      request: z
        .strictObject({ owners: z.enum(['upstream', 'none']), accountRoles: z.array(accountRole) })
        .optional(),
    })
    .optional(),
  pendingItems: pendingItems.optional(),
  deadline: deadline.optional(),
  outcomeSignals: z
    .strictObject({ accepted: ident.optional(), ended: ident.optional() })
    .optional(),
  eligible: z
    .strictObject({ rule: ruleExpr, whenFalse: z.enum(['accepted', 'ended']).optional() })
    .optional(),
  escalationTargets: z
    .strictObject({ level2: ident.optional(), level3: ident.optional() })
    .optional(),
  // search (K-200 level 1): the station Input whose Source the clarification judge searches with (params.query).
  clarification: z
    .strictObject({ mode: z.enum(['levels', 'findingOnly']), search: ident.optional() })
    .optional(),
})
export type Station = z.infer<typeof station>

const transition = z.strictObject({
  from: ident,
  signal: ident,
  when: ruleExpr.optional(),
  to: ident,
  reopen: reopenSpec.optional(),
  charge: z
    .strictObject({ counter: z.enum(['downstream-sendback', 'readiness-sendback']) })
    .optional(),
})
export type Transition = z.infer<typeof transition>

const signalDecl = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{1,60}$/, 'SignalName'),
  emitter: z.union([
    z.strictObject({ stationRole: ident }),
    z.literal('global'),
    z.literal('engine'),
  ]),
  payload: z.record(z.string(), z.enum(['string', 'number', 'boolean', 'artifactHash'])).optional(),
  description: z.string().optional(),
  unmatched: z.enum(['hold', 'record']).optional(),
})
export type SignalDecl = z.infer<typeof signalDecl>

const STATION_CAPABILITIES = [
  'planLead',
  'repoSetDecision',
  'humanReview',
  'release',
  'manualMode',
] as const
const stationRoleDecl = z.strictObject({
  name: ident,
  traits: z.strictObject({
    terminal: z.enum(['success', 'abort']).optional(),
    entry: z.boolean().optional(),
    ticketProjection: z.string().optional(),
    capabilities: z.array(z.enum(STATION_CAPABILITIES)).optional(),
  }),
})

const repeat = z.strictObject({
  id: ident,
  over: pluginRef,
  body: z.array(ident).min(1),
  progress: z.strictObject({ ledger: ident, key: z.array(ident) }).optional(),
  exitSignal: ident,
  next: ident,
  onFail: z.strictObject({
    compensate: z.array(ident).optional(),
    verify: pluginRef.optional(),
    then: z.literal('escalate'),
  }),
})
export type Repeat = z.infer<typeof repeat>

const admitOnly = z.strictObject({ admit: z.array(ruleExpr).optional() })
const manualIntervention = z.strictObject({
  policy: humanPolicy,
  advance: admitOnly.optional(),
  kill: admitOnly.optional(),
  stop: admitOnly.optional(),
  repin: z
    .strictObject({
      admit: z.array(ruleExpr).optional(),
      accountRoles: z.array(accountRole).optional(),
    })
    .optional(),
  sendback: admitOnly.optional(),
  fanout: z.enum(['members', 'self']).optional(),
})
export type ManualIntervention = z.infer<typeof manualIntervention>

const planDecl = z.strictObject({
  createdBy: ident,
  repoSetBy: ident,
  memberWorkflow: z.literal('self'),
  memberEntry: ident,
  mergedAt: ident,
  relay: z.enum(['providerFirst', 'sequential']),
  onMemberHold: z.enum(['leadWaits', 'allHold']),
  actions: z.strictObject({
    confirmOrder: actionPolicy,
    dropGroup: actionPolicy,
    closePartial: actionPolicy,
    retryMember: actionPolicy,
    reselectRepoSet: actionPolicy.extend({ target: ident }),
  }),
})

const holdRelease = z.strictObject({
  targets: z
    .array(
      z.strictObject({
        reason: holdReason,
        counter: z.string().optional(),
        fault: ident.optional(),
        effect: ident.optional(),
        atStation: ident.optional(),
        target: z.union([
          z.literal('originalVisit'),
          z.literal('sendbackTarget'),
          z.strictObject({ station: ident, reopen: reopenSpec.optional() }),
        ]),
      }),
    )
    .optional(),
  policies: z.partialRecord(holdReason, humanPolicy).optional(),
  deadline: z.partialRecord(holdReason, deadline).optional(),
})

const configDecl = z.strictObject({
  key: z.string().regex(/^[a-z][a-zA-Z0-9.-]{0,60}$/, 'config key'),
  type: z.enum(['boolean', 'number', 'string']),
  default: z.union([z.boolean(), z.number(), z.string()]),
  scope: z.enum(['workflow', 'repo']).optional(),
  description: z.string(),
})

export const workflowSourceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  name: z.string(), // V-03
  description: z.string().optional(),
  ticket: z.strictObject({ kind: z.enum(['real', 'synthetic']) }),
  start: z.strictObject({
    by: z.enum(['intake', 'human']),
    intake: z
      .strictObject({
        source: pluginRef,
        repoFrom: z.enum(['ticket', 'fixed']),
        repo: z.string().optional(),
      })
      .optional(),
    admit: z.array(ruleExpr),
    accountRoles: z.array(accountRole).optional(),
    entry: ident,
    repoBinding: z.enum(['required', 'absent']).optional(),
  }),
  multiRepo: planDecl.optional(),
  stationRoles: z.array(stationRoleDecl),
  signals: z.array(signalDecl),
  stations: z.array(station).min(1),
  transitions: z.array(transition),
  repeats: z.array(repeat).optional(),
  manualIntervention,
  holdRelease: holdRelease.optional(),
  counters: z.array(counterDecl).optional(),
  budget: z
    .strictObject({
      cost: z.strictObject({ amount: z.number(), currency: z.literal('USD') }).optional(),
    })
    .optional(),
  effects: z.array(effect).optional(),
  throttles: z
    .array(
      z.strictObject({
        name: ident,
        subject: ident,
        max: z.number().int().positive(),
        per: z.literal('day'),
        scope: z.enum(['run', 'workflow']),
      }),
    )
    .optional(),
  dispatchHold: z.strictObject({
    toggle: actionPolicy.extend({ accountRoles: z.array(accountRole) }),
  }),
  owner: z.array(principal),
  config: z.array(configDecl).optional(),
})
export type WorkflowSource = z.infer<typeof workflowSourceSchema>
