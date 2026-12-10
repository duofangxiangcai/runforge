import { GatewayRefusal, refusalStatus, type RefusalCode } from './refusal'

// A Record<RefusalCode, ...> makes this list exhaustive at compile time.
const EXPECTED: Record<RefusalCode, number> = {
  'purpose-unassigned': 400,
  'provider-disabled': 400,
  'model-disabled': 400,
  'credential-missing': 400,
  'price-missing': 400,
  'wire-mismatch': 400,
  'gateway-secret-missing': 400,
  'not-independent': 400,
  'liveness-unbound': 400,
  'token-invalid': 401,
  'token-scope': 403,
  'paid-call-denied': 403,
  'local-only': 403,
  'upstream-refused': 403,
  'budget-account': 402,
  'budget-day': 402,
  'budget-attempt': 402,
  'upstream-exhausted': 402,
  'upstream-credential-rejected': 502,
  'upstream-unavailable': 502,
  'rate-limited': 429,
  'shutting-down': 503,
  'ledger-unavailable': 503,
  'gateway-instance-busy': 503,
}

describe('refusalStatus', () => {
  it.each(Object.entries(EXPECTED))('%s -> %i', (code, status) => {
    expect(refusalStatus(code as RefusalCode)).toBe(status)
  })

  it('GatewayRefusal defaults its status from the code', () => {
    expect(new GatewayRefusal('budget-day', 'x').httpStatus).toBe(402)
  })
})
