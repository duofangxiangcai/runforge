// Verification mode (design I-13): while a lock is on, only a structurally free upstream may be
// sent a request. Decided from the route's own URL, never from a provider id, type or the editable
// `billing` label, which a page edit can change.
import { stripTrailingSlashes } from '../util/trailing-slash'

export type VerificationLock = 'db' | 'env' | 'jest'

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/

function normalised(url: string): string | null {
  try {
    return stripTrailingSlashes(new URL(url).href)
  } catch {
    return null
  }
}

/**
 * True for a loopback base URL, or the operator-set bridge URL (whole URL, trailing slash
 * normalised: the bridge origin alone would admit every other backend route). A proxy denies both.
 */
export function isVerificationSafe(
  route: { baseUrl: string; proxyUrl?: string | null },
  bridgeUrl: string | undefined,
): boolean {
  if (route.proxyUrl) return false
  const own = normalised(route.baseUrl)
  if (own === null) return false
  if (bridgeUrl && own === normalised(bridgeUrl)) return true
  const u = new URL(route.baseUrl)
  return (u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK.test(u.hostname)
}

let dbLock: (() => VerificationLock | null) | undefined

/** The gateway registers its DB switch here; the Pod runner has no gateway and registers nothing. */
export function registerVerificationLock(fn: () => VerificationLock | null): void {
  dbLock = fn
}

/** Env and jest can only lock; the registered callback carries the DB switch. */
export function verificationLock(): VerificationLock | null {
  if (process.env.MODEL_GATEWAY_VERIFICATION === '1') return 'env'
  if (process.env.JEST_WORKER_ID !== undefined) return 'jest'
  return dbLock?.() ?? null
}
