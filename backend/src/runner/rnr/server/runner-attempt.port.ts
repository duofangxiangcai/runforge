import type {
  Heartbeat,
  MountPlan,
  ResultCall,
  VerdictKeyAnswer,
  VerdictKeyRequest,
} from '../contract'

// What VEX binds behind the :3002 runner endpoints (VEX §2.3). The endpoints authenticate the call
// (token → Attempt, 403 on a mismatch) and hand VEX an already-bound attemptId; VEX owns the state.
export const RUNNER_ATTEMPT_HANDLER = Symbol('RUNNER_ATTEMPT_HANDLER')

export interface HandlerReply<T = unknown> {
  status: number // 204 / 200 / 202 / 409 / 410 ...
  body?: T
}
export interface BoundAttempt {
  attemptId: string
  runId: string
  ticketRef?: string
}

export interface RunnerAttemptHandler {
  started(a: BoundAttempt, body: { podName: string; startedAt: string }): Promise<HandlerReply>
  heartbeat(a: BoundAttempt, hb: Heartbeat): Promise<HandlerReply>
  ping(a: BoundAttempt): Promise<HandlerReply>
  mount(a: BoundAttempt): Promise<HandlerReply<MountPlan>>
  verdictKeys(a: BoundAttempt, req: VerdictKeyRequest): Promise<HandlerReply<VerdictKeyAnswer>>
  tool(a: BoundAttempt, input: string, args: unknown): Promise<HandlerReply>
  result(a: BoundAttempt, call: ResultCall): Promise<HandlerReply>
}
