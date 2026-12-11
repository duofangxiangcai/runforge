import type { Subject, TransportRetryPolicy } from './types'

// Per-call timeouts and transportRetry, the D-07 table (EXT §4.2). Writes retry only on errors that
// prove non-application (connection refused, 429); the wrapper enforces that from `kind`.
const STD: TransportRetryPolicy = {
  maxRetries: 3,
  on429: { max: 3, honourRetryAfterMaxS: 60 },
  backoff: { firstMs: 1_000, factor: 2, jitter: true },
}

export interface SubjectPolicy {
  timeoutMs: number
  retry: TransportRetryPolicy
}

const TABLE: Record<string, SubjectPolicy> = {
  'gitlab-read': { timeoutMs: 30_000, retry: STD },
  'gitlab-write': { timeoutMs: 30_000, retry: STD },
  'gitlab-git': {
    timeoutMs: 60_000,
    retry: {
      maxRetries: 2,
      on429: STD.on429,
      backoff: { firstMs: 10_000, factor: 2, jitter: false },
    },
  },
  'ticket:erpnext': { timeoutMs: 15_000, retry: STD },
  'ticket:jira': { timeoutMs: 15_000, retry: STD },
  'ticket:internal': { timeoutMs: 15_000, retry: STD },
  deploy: { timeoutMs: 15_000, retry: STD },
  wiki: { timeoutMs: 20_000, retry: STD },
  cluster: { timeoutMs: 10_000, retry: STD },
  // Image probe: no retry inside the call; the next round asks again.
  registry: {
    timeoutMs: 180_000,
    retry: { maxRetries: 0, on429: { max: 0, honourRetryAfterMaxS: 0 }, backoff: STD.backoff },
  },
  // Notification retries are the drainer's (5 min doubling), never the wrapper's.
  notify: {
    timeoutMs: 10_000,
    retry: { maxRetries: 0, on429: { max: 0, honourRetryAfterMaxS: 0 }, backoff: STD.backoff },
  },
}

// provider:<name> belongs to MGW's stream rules (first output 180 s, idle 60 s, ≤ 5 / ≤ 20 on 429);
// MGW passes its own spec, this is only the default.
const PROVIDER: SubjectPolicy = {
  timeoutMs: 180_000,
  retry: { maxRetries: 5, on429: { max: 20, honourRetryAfterMaxS: 60 }, backoff: STD.backoff },
}

export function policyOf(subject: Subject): SubjectPolicy {
  return TABLE[subject] ?? PROVIDER
}
