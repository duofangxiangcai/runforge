import type {
  AccountRole,
  ActionRequest,
  HumanActionName,
  RefusalKind,
  ServerPrincipal,
} from './hac.types'

// HAC §5.2: the admit pipeline as a pure function over pre-read facts. Fixed order; the first
// failing check decides the RefusalKind, every failing check goes into the refusal record. No I/O
// here: the service reads the facts (views, WFR, PH rules, external evidence) before calling it.

export interface CheckFail {
  check: number
  kind: RefusalKind
  text: string
}

export interface SignerPolicy {
  signers: string[] // WFR Principals: user:<name> | email:<addr> | accountRole:<Role>
  quorum: number
  excludeExecutor: boolean
  excludeBot: boolean
  override: boolean
}

export interface AdmitFacts {
  versionOk: boolean // check 2: entryKey / planVersion / item version / ledger version is current
  versionText: string
  state: CheckFail[] // check 3 (allowedHere for run targets; loader-computed for the others)
  roles: { required: AccountRole[]; orPrincipals?: string[] } | null // check 4; null = no role restriction
  policy: SignerPolicy | null // check 5 (HumanPolicy actions only)
  signersResolvable: boolean // false → core/human-action:signer-unresolvable
  executors: string[] // principals that executed an Attempt of this Visit (VEX view)
  questions: string[] | null // non-null iff the open Hold's reason is question
  openFindingRefs: string[] // check 7
  boundTo: CheckFail[] // check 8
  admitRule: CheckFail[] // check 9
  specific: CheckFail[] // check 10
  quorum?: { need: number; have: number; alreadySigned: boolean } // gate accept/sendback with quorum > 1
}

export type AdmitResult =
  | { kind: 'admit' }
  | { kind: 'partial'; recordKind: 'sign' | 'answer'; quorum?: { have: number; need: number } }
  | { kind: 'refuse'; refusal: CheckFail; checks: CheckFail[] }

export function matchesPrincipal(p: string, who: ServerPrincipal): boolean {
  const i = p.indexOf(':')
  if (i < 0) return false
  const scheme = p.slice(0, i)
  const value = p.slice(i + 1)
  if (!value) return false
  if (scheme === 'user') return value === who.userId
  if (scheme === 'email') return !!who.email && value.toLowerCase() === who.email.toLowerCase()
  if (scheme === 'accountRole') return who.accountRoles.includes(value as AccountRole)
  return false
}

export function admit(req: ActionRequest, who: ServerPrincipal, f: AdmitFacts): AdmitResult {
  const fails: CheckFail[] = []
  const fail = (check: number, kind: RefusalKind, text: string): void => {
    fails.push({ check, kind, text })
  }

  // 1 reason
  if (typeof req.reason !== 'string' || req.reason.trim() === '')
    fail(1, 'reasonMissing', 'a reason is required for every action')
  // 2 staleness token
  if (!f.versionOk) fail(2, 'staleEntryKey', f.versionText)
  // 3 allowed in the current state
  fails.push(...f.state)
  // 4 AccountRole
  if (f.roles) {
    const byRole = f.roles.required.some((r) => who.accountRoles.includes(r))
    const byPrincipal = (f.roles.orPrincipals ?? []).some((p) => matchesPrincipal(p, who))
    if (!byRole && !byPrincipal) {
      fail(
        4,
        'accountRole',
        `${req.action} needs one of the account roles ${f.roles.required.join(', ')}`,
      )
    }
  }
  // 5 signer eligibility (HI-4: server-side principal only)
  if (f.policy) {
    if (!f.signersResolvable) {
      fail(
        5,
        'notASigner',
        'core/human-action:signer-unresolvable: none of the declared signers resolves to an active person',
      )
    } else if (!f.policy.signers.some((p) => matchesPrincipal(p, who))) {
      fail(5, 'notASigner', `${who.userId} is not among the signers ${f.policy.signers.join(', ')}`)
    }
    if (
      f.policy.excludeExecutor &&
      f.executors.some((p) => p === who.userId || matchesPrincipal(p, who))
    ) {
      fail(
        5,
        'signerIsExecutor',
        `${who.userId} executed an Attempt of this Visit and cannot sign it`,
      )
    }
    if (f.policy.excludeBot && who.bot)
      fail(5, 'signerIsBot', 'a bot or agent principal cannot sign')
  } else if (who.bot && SIGNED_ACTIONS.has(req.action)) {
    fail(5, 'signerIsBot', 'a bot or agent principal cannot take a person decision')
  }
  // 6 answers iff question (HI-6)
  let partialAnswer = false
  if (f.questions === null) {
    if (req.answers && Object.keys(req.answers).length > 0)
      fail(6, 'answerNotAllowed', 'answers are only accepted when the Hold asks a question')
  } else if (!req.answers || Object.keys(req.answers).length === 0) {
    if (req.action === 'resume')
      fail(6, 'answerRequired', `answer the questions ${f.questions.join(', ')}`)
  } else {
    const unknown = Object.keys(req.answers).filter((q) => !f.questions!.includes(q))
    const blank = Object.entries(req.answers).filter(
      ([, a]) => typeof a !== 'string' || a.trim() === '',
    )
    if (unknown.length) fail(6, 'answerNotAllowed', `no such question: ${unknown.join(', ')}`)
    else if (blank.length)
      fail(6, 'answerRequired', `blank answer to ${blank.map(([q]) => q).join(', ')}`)
    else partialAnswer = f.questions.some((q) => !(q in req.answers!))
  }
  // 7 override / finding refs
  if (req.override && !(f.policy?.override ?? false))
    fail(7, 'admitRule', 'override is not allowed by this HumanPolicy')
  const unknownRefs = (req.findingRulings ?? [])
    .map((r) => r.findingRef)
    .filter((r) => !f.openFindingRefs.includes(r))
  if (unknownRefs.length)
    fail(7, 'findingUnknown', `not an open Finding of this Visit: ${unknownRefs.join(', ')}`)
  // 8 boundTo + external evidence, 9 admit Rules, 10 action-specific
  fails.push(...f.boundTo, ...f.admitRule, ...f.specific)

  if (fails.length) {
    fails.sort((a, b) => a.check - b.check)
    return { kind: 'refuse', refusal: fails[0], checks: fails }
  }
  if (partialAnswer) return { kind: 'partial', recordKind: 'answer' }
  if (f.quorum && f.quorum.need > 1) {
    if (f.quorum.alreadySigned) {
      return {
        kind: 'refuse',
        refusal: {
          check: 5,
          kind: 'notASigner',
          text: `${who.userId} already signed this gate; the signature counts once`,
        },
        checks: [{ check: 5, kind: 'notASigner', text: 'already signed' }],
      }
    }
    if (f.quorum.have + 1 < f.quorum.need) {
      return {
        kind: 'partial',
        recordKind: 'sign',
        quorum: { have: f.quorum.have + 1, need: f.quorum.need },
      }
    }
  }
  return { kind: 'admit' }
}

const SIGNED_ACTIONS: ReadonlySet<HumanActionName> = new Set([
  'accept',
  'sendback',
  'rejudge',
  'resume',
])

// ENG §3.2 releaser table: the default actions per Hold reason. HumanPolicy.actions narrow it.
export const HOLD_ACTIONS: Readonly<Record<string, readonly HumanActionName[]>> = {
  decision: ['accept', 'sendback', 'rejudge', 'resume', 'comment'],
  question: ['resume', 'comment'],
  limit: ['resume', 'sendback', 'accept', 'comment'],
  failure: ['resume', 'sendback', 'rejudge', 'comment'],
  stopped: ['resume', 'comment'],
  outOfRepo: ['resume', 'comment'],
  awaiting: ['resume', 'comment'],
  interrupt: ['resume', 'comment'],
}
const POLICY_ACTIONS: ReadonlySet<HumanActionName> = new Set([
  'resume',
  'accept',
  'sendback',
  'rejudge',
  'comment',
])
const INTERVENTIONS: ReadonlySet<HumanActionName> = new Set([
  'advance',
  'kill',
  'stop',
  'repin',
  'sendback',
])

export interface RunState {
  state: 'active' | 'held' | 'done' | 'cancelled'
  visitStage: 'working' | 'effecting' | 'acting'
  planId: string | null
}
export interface HoldState {
  reason: string
  gate?: string
}
export interface StateDecl {
  policyActions: readonly string[] | null // declared HumanPolicy.actions keys for this Hold, null = not narrowed
  interventions: readonly string[] // ManualIntervention entries declared by the workflow
  planScopedAct: boolean // the gate's accept act names a scope: plan Effect
  fanoutContext: boolean // the request carries a lead fan-out or completes a waiting one
}

// Check 3 for run targets (HAC §5.2 row 3; ENG §3.1, §3.2, §6.1).
export function allowedHere(
  action: HumanActionName,
  run: RunState,
  hold: HoldState | null,
  d: StateDecl,
): CheckFail[] {
  const no = (kind: RefusalKind, text: string): CheckFail[] => [{ check: 3, kind, text }]
  if (run.state === 'done' || run.state === 'cancelled')
    return no('actionNotAllowedHere', `the Run has ended (${run.state})`)
  if (run.visitStage !== 'working' && action !== 'kill' && action !== 'sendback') {
    return no(
      'actionNotAllowedHere',
      `the Visit is ${run.visitStage}: only kill and sendback are allowed until its Effects are back`,
    )
  }
  if (action === 'comment') return []
  if (INTERVENTIONS.has(action) && (action !== 'sendback' || !hold)) {
    return d.interventions.includes(action)
      ? []
      : no(
          'actionNotAllowedHere',
          `${action} is not a declared ManualIntervention of this workflow`,
        )
  }
  if (!POLICY_ACTIONS.has(action))
    return no('actionNotAllowedHere', `${action} is not a Run action`)
  if (!hold) {
    return action === 'accept' || action === 'rejudge'
      ? no('gateClosed', 'no gate or Hold is open on this Visit any more')
      : no('actionNotAllowedHere', `${action} needs an open Hold`)
  }
  if (!(HOLD_ACTIONS[hold.reason] ?? []).includes(action)) {
    return no('actionNotAllowedHere', `${action} does not release a Hold(${hold.reason})`)
  }
  if (d.policyActions && action !== 'resume' && !d.policyActions.includes(action)) {
    return no('actionNotAllowedHere', `${action} is not declared on this HumanPolicy`)
  }
  if (action === 'accept' && run.planId && d.planScopedAct && !d.fanoutContext) {
    return no(
      'planConflict',
      'this gate acts on the whole Plan: accept it on the lead with fanout members',
    )
  }
  return []
}

// Check 4 defaults (HAC §5.2 row 4, ENG §3.2 releasers). Returns null when the HumanPolicy signer
// check is the only gate.
export function defaultRoles(
  action: HumanActionName,
  hold: {
    reason: string
    evidence: { owner?: string[]; budget?: string; requester?: string }
  } | null,
): { required: AccountRole[]; orPrincipals?: string[] } | null {
  const admin: AccountRole[] = ['Admin']
  if (action === 'repin' || action.startsWith('operator.')) return { required: admin }
  if (action !== 'resume' && action !== 'sendback' && action !== 'accept' && action !== 'rejudge')
    return null
  if (!hold) return null
  switch (hold.reason) {
    case 'outOfRepo':
    case 'interrupt':
      return { required: admin }
    case 'limit':
      return hold.evidence.budget === 'cost'
        ? { required: admin }
        : { required: ['Admin', 'Operator', 'Developer'] }
    case 'failure':
      return { required: ['Admin', 'Operator'], orPrincipals: hold.evidence.owner ?? [] }
    case 'stopped':
    case 'awaiting':
      return { required: ['Admin', 'Operator', 'Developer'] }
    case 'question':
      // K-196: the requester (the person who started the Run for the ticket) answers, or an Operator / Admin.
      return {
        required: ['Admin', 'Operator'],
        orPrincipals: hold.evidence.requester ? [hold.evidence.requester] : [],
      }
    default:
      return null
  }
}
