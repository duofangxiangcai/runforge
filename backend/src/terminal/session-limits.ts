// Session bounding (DESIGN-0022 §Bounded sessions / §NFR Scale). A real SSH session is an expensive,
// long-lived resource (1 WebSocket + 1 PTY + 1 ssh2 conn), so a user is capped to N concurrent
// sessions and the whole proxy to a global cap. Pure accounting over the currently-active sessions —
// the proxy holds the live list; this only decides whether one more may open.

// Default bounds (DESIGN-0022 §Open questions left these to ops; these are the demo defaults).
export const DEFAULT_PER_USER_LIMIT = 3
export const DEFAULT_GLOBAL_CAP = 50
// Idle sessions are reclaimed after this long with no I/O (PTY disposed, audited ssh.close).
export const TERMINAL_IDLE_TIMEOUT_MS = 15 * 60 * 1000

export interface SessionLimits {
  perUserLimit: number
  globalCap: number
}

export const DEFAULT_LIMITS: SessionLimits = {
  perUserLimit: DEFAULT_PER_USER_LIMIT,
  globalCap: DEFAULT_GLOBAL_CAP,
}

export type OpenDecision =
  | { allowed: true }
  | { allowed: false; reason: 'per-user-limit' | 'global-cap' }

// Decide whether `owner` may open one more session given the active count overall and theirs.
export function canOpenSession(
  activeTotal: number,
  activeForOwner: number,
  limits: SessionLimits = DEFAULT_LIMITS,
): OpenDecision {
  if (activeTotal >= limits.globalCap) {
    return { allowed: false, reason: 'global-cap' }
  }
  if (activeForOwner >= limits.perUserLimit) {
    return { allowed: false, reason: 'per-user-limit' }
  }
  return { allowed: true }
}

// Whether a session whose last activity was `lastActivityAt` is now idle past the timeout.
export function isIdleExpired(
  lastActivityAt: number,
  now: number,
  idleTimeoutMs: number = TERMINAL_IDLE_TIMEOUT_MS,
): boolean {
  return now - lastActivityAt >= idleTimeoutMs
}
