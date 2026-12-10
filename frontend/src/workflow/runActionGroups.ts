import type { HumanActionName, RunListRow } from './contract'
import { HOLD_ACTIONS } from './genericViewsApi'

// Which action buttons a Run shows. A mirror of the backend's admit check 3
// (engine/hac/admit.ts `allowedHere`; the releaser table is genericViewsApi's HOLD_ACTIONS), so a
// button that can only be refused is not offered. It narrows, it never grants: the admit pipeline
// still decides on every request, and whatever it refuses (an undeclared ManualIntervention, the
// wrong role) is shown as a refusal.
export interface ActionGroup {
  name: 'decision' | 'intervention' | 'operator'
  actions: HumanActionName[]
}

type RunFacts = Pick<RunListRow, 'state' | 'visitStage' | 'holdId' | 'holdReason'> & {
  holdEvidence?: { budget?: string } | null
}

export function runActionGroups(run: RunFacts): ActionGroup[] {
  if (run.state === 'cancelled') return [{ name: 'operator', actions: ['startFresh'] }]
  if (run.state === 'done') return []
  // While the Visit's Effects are out, only kill and sendback are taken.
  const busy = run.visitStage !== 'working'
  const keep = (a: HumanActionName) => !busy || a === 'kill' || a === 'sendback'
  const decision: HumanActionName[] =
    run.state === 'held' && run.holdId && run.holdReason
      ? HOLD_ACTIONS[run.holdReason].filter(keep)
      : []
  // A cost Hold(limit): the Admin raises the Run's cost budget and releases it in one action.
  if (!busy && run.holdReason === 'limit' && run.holdEvidence?.budget === 'cost')
    decision.push('raiseCostBudget')
  const intervention = (
    ['advance', 'stop', 'kill', 'repin', 'sendback', 'interrupt.reviseUpstream', 'comment'] as const
  ).filter((a) => keep(a) && !decision.includes(a))
  const operator: HumanActionName[] = busy ? [] : ['operator.sweepNow']
  return [
    { name: 'decision' as const, actions: decision },
    { name: 'intervention' as const, actions: intervention },
    { name: 'operator' as const, actions: operator },
  ].filter((g) => g.actions.length > 0)
}
