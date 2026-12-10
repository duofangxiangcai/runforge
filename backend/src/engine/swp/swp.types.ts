import type { MoveRequest, MoveResult } from '../eng/eng.types'

// The part of ENG's RunEngine contract (ENG §2) SWP calls: SWP → ENG is a downward edge (FF-10).
export type SweepMove = MoveRequest
export type EffectOutcomeMove = Extract<MoveRequest, { kind: 'effectOutcome' }>
export type EffectOutcomeKind = EffectOutcomeMove['outcome']

export type CreateRunResult =
  | { kind: 'created'; runId: string; entryKey: string }
  | { kind: 'activeRunExists'; runId: string }
  | { kind: 'workflowNotRegistered' }

export interface SweepEngine {
  reconcile(req: MoveRequest): Promise<MoveResult>
  createRun(req: {
    workflow: string
    ticket: { ref: string } | { synthetic: true }
    repo: string
    by: { kind: 'intake'; eventKey: string }
  }): Promise<CreateRunResult>
}

// Bound to ENG's RunEngine by SwpModule.
export const SWP_ENGINE = Symbol('SWP_ENGINE')

export type WebhookSource = 'gitlab' | 'jira' | 'erpnext' | 'kb'
export const WEBHOOK_SOURCES: readonly WebhookSource[] = ['gitlab', 'jira', 'erpnext', 'kb']
