// The refusal vocabulary of the gateway (design P§3.2) and the call context. A leaf with no
// module imports, so resolve.ts and routes.ts can use it without loading index.ts.
import type { PurposeId } from './purposes'

export type RefusalCode =
  | 'purpose-unassigned'
  | 'provider-disabled'
  | 'model-disabled'
  | 'credential-missing'
  | 'price-missing'
  | 'wire-mismatch'
  | 'local-only'
  | 'paid-call-denied'
  | 'token-invalid'
  | 'token-scope'
  | 'gateway-secret-missing'
  | 'budget-account'
  | 'budget-day'
  | 'budget-attempt'
  | 'upstream-exhausted'
  | 'upstream-refused'
  | 'upstream-unavailable'
  | 'rate-limited'
  | 'shutting-down'
  | 'not-independent' // reviewer or judge resolves to the author's or worker's model
  | 'upstream-credential-rejected' // upstream 401: blocks the provider like a 402
  | 'ledger-unavailable' // the admission INSERT failed
  | 'gateway-instance-busy' // another backend holds the schema's gateway lock
  | 'liveness-unbound' // no attempt-liveness port registered: no attempt token

/** HTTP status of each refusal code (design P§3.2). Exhaustive: a new code fails to compile here. */
export function refusalStatus(code: RefusalCode): number {
  switch (code) {
    case 'purpose-unassigned':
    case 'provider-disabled':
    case 'model-disabled':
    case 'credential-missing':
    case 'price-missing':
    case 'wire-mismatch':
    case 'gateway-secret-missing':
    case 'not-independent':
    case 'liveness-unbound': // launch-time only; never answered over HTTP, 400 is the nearest
      return 400
    case 'token-invalid':
      return 401
    case 'token-scope':
    case 'paid-call-denied':
    case 'local-only':
    case 'upstream-refused':
      return 403
    case 'budget-account':
    case 'budget-day':
    case 'budget-attempt':
    case 'upstream-exhausted':
      return 402
    case 'upstream-credential-rejected':
    case 'upstream-unavailable':
      return 502
    case 'rate-limited':
      return 429
    case 'shutting-down':
    case 'ledger-unavailable':
    case 'gateway-instance-busy':
      return 503
    default: {
      const unreachable: never = code
      return unreachable
    }
  }
}

export class GatewayRefusal extends Error {
  constructor(
    readonly code: RefusalCode,
    message: string,
    readonly httpStatus: number = refusalStatus(code),
  ) {
    super(message)
  }
}

export interface CallContext {
  readonly purpose: PurposeId
  readonly ticketId?: string
  readonly attemptId?: number
  readonly jobRunId?: number
  /** Log label, e.g. 'lane:security'. */
  readonly ref?: string
  /** Agent-catalog descriptors only. */
  readonly pin?: { readonly providerId: string; readonly modelId: string }
  readonly localOnly?: boolean
  /** The in-process agent making the call, recorded on the ledger row and never checked. */
  readonly agent?: { readonly id: string; readonly version: string }
}
