// Downward ports HAC calls (HAC §13, §14), typed with the callee's names. Each owner binds its token
// from its own module (`{ provide: HAC_ENGINE, useExisting: ... }`). An unbound port is fail-closed:
// the action that needs it is refused with the reason in the text, nothing moves.

// ---- ENG (ENG §2): ENG's own types --------------------------------------------------------------
import type {
  MoveRequest,
  MoveResult,
  MoveSummary,
  ReconcileOptions,
  ResolvedRoute,
} from '../eng/eng.types'
export type { MoveResult, MoveSummary, ReconcileOptions, ResolvedRoute }

export type HumanPrincipal = string
// The MoveRequest kinds HAC sends.
export type HacMoveRequest = Extract<
  MoveRequest,
  { kind: 'release' | 'human' | 'sendback' | 'interruptRequest' | 'hold' }
>

export interface RunEnginePort {
  reconcile(req: HacMoveRequest, opts?: ReconcileOptions): Promise<MoveResult>
  createRun(
    req: {
      workflow: string
      ticket: { ref: string } | { synthetic: true }
      repo: string
      by: { kind: 'human'; principal: HumanPrincipal }
      startFresh?: { previousRunId: string }
    },
    opts?: ReconcileOptions,
  ): Promise<
    | { kind: 'created'; runId: string; entryKey: string }
    | { kind: 'activeRunExists'; runId: string }
    | { kind: 'workflowNotRegistered' }
  >
  setDispatchHold(
    req: { workflow: string; on: boolean; reason: string; principal: HumanPrincipal },
    opts?: ReconcileOptions,
  ): Promise<{ kind: 'set' } | { kind: 'refused'; why: 'reasonMissing' }>
  // Optional until ENG implements Plan actions (ENG §2 planAction); absent → plan.* is refused.
  planAction?(
    req: {
      planId: string
      action: string
      principal: HumanPrincipal
      args: Record<string, unknown>
    },
    opts?: ReconcileOptions,
  ): Promise<MoveResult>
  actOnPendingItem(
    req: { pendingItemId: string; version: number; action: string; principal: HumanPrincipal },
    opts: ReconcileOptions,
  ): Promise<
    | { kind: 'applied'; outbox: number[] }
    | { kind: 'versionConflict' }
    | Extract<MoveResult, { kind: 'aborted' }>
  >
}
export const HAC_ENGINE = 'HAC_ENGINE'

// ---- VEX (VEX §2.1; HAC §14) --------------------------------------------------------------------
export type RouteRefusal = { kind: 'route-missing' | 'target-invalid' | 'stale'; detail?: string }
export interface VexHumanPort {
  resolveRoute(req: {
    runId: string
    entryKey: string
    source: 'human'
    routeId?: string
    target?: string
    reopen?: unknown
  }): Promise<{ ok: true; route: ResolvedRoute } | { ok: false; refusal: RouteRefusal }>
  prepareRejudge(req: {
    runId: string
    entryKey: string
  }): Promise<{ ok: true } | { ok: false; why: string }>
  // §9.12 manual mode (K-077): claim returns the allow-listed env once (never stored); done only with an
  // admitted action's record id. Optional: absent → manual.* is refused.
  claimManual?(req: {
    attemptId: string
    claimant: string
    actionRecordId: string
  }): Promise<
    | { attemptId: string; env: Record<string, string>; spec: unknown; windowUntil: string }
    | { refused: string }
  >
  manualDone?(req: {
    attemptId: string
    actionRecordId: string
  }): Promise<{ ok: boolean; why?: string }>
  revokeClaim?(req: {
    attemptId: string
    actionRecordId: string
  }): Promise<{ ok: boolean; why?: string }>
}
export const HAC_VEX = 'HAC_VEX'

// ---- EXT.ports external evidence (GitHostPort.readApprovals / readPipelines, K-187) ----------------
export interface ExternalEvidencePort {
  // Fresh read of the approvals and the head pipeline behind a Run's change.
  read(req: { runId: string; entryKey: string; station: string }): Promise<
    | {
        ok: true
        approvedAt: string | null
        approvers: string[]
        headPushedAt: string
        headPipeline?: { id: number; status: string }
      }
    | { ok: false; error: string }
  >
}
export const HAC_EXTERNAL_EVIDENCE = 'HAC_EXTERNAL_EVIDENCE'

// ---- EXT.drain OperatorEffectActions (D-13.11) ----------------------------------------------------
export interface OperatorEffectActions {
  retryNow(
    executionId: number,
    by: string,
    expectState: string,
  ): Promise<{ ok: boolean; text?: string }>
  markResolvedExternally(
    executionId: number,
    by: string,
    note: string,
  ): Promise<{ ok: boolean; text?: string }>
}
export const HAC_OPERATOR_EFFECTS = 'HAC_OPERATOR_EFFECTS'

// ---- SWP ----------------------------------------------------------------------------------------
export interface SweepRoundPort {
  requestRound(target: { runId: string } | { slotKey: string }, by: string): Promise<void>
}
export const HAC_SWEEP = 'HAC_SWEEP'

// ---- CAP DebugTerminalPort (D-13.5): CAP's own type ------------------------------------------------
import type { DebugTerminalPort, TerminalStream } from '../../runtime/cap/cap.types'
export type { DebugTerminalPort, TerminalStream }
export const HAC_TERMINAL = 'HAC_TERMINAL'

// ---- MGW (assist, K-136): adapted over MGW's ModelGateway in hac.module.ts --------------------------
export interface AssistModelPort {
  call(
    ctx: {
      attribution: {
        runId: string
        entryKey: string
        ticketId: string
        agentId: string
        agentVersion: string
      }
    },
    req: { purpose: string; kind: 'translate' | 'draft'; input: string },
  ): Promise<{ ok: true; text: string; usageLogId?: string } | { ok: false; error: string }>
}
export const HAC_ASSIST_MODEL = 'HAC_ASSIST_MODEL'

// ---- MGW (D-13.7): an Admin's pseudonym reversal; MGW records it in pseudonym_reversal ---------------
export interface PseudonymReversalPort {
  reversePseudonym(req: {
    ticketId: string
    pseudonym: string
    actor: string
    reason: string
  }): Promise<string>
}
export const HAC_PSEUDONYMS = 'HAC_PSEUDONYMS'

// ---- SAT (HAC §13/§14, SAT §2): kill switches and advisor suggestions; SAT binds the tokens --------
export { SAT_ADVISOR, SAT_SWITCHES } from '../../edges/sat/sat.types'
export interface SatSwitchesPort {
  set(service: string, on: boolean, by: string, reason: string): Promise<void>
}
export interface AdvisorDecidePort {
  decide(
    suggestionId: string,
    decision: 'accept' | 'reject',
    by: string,
    expect: number,
  ): Promise<'ok' | 'stale'>
}
