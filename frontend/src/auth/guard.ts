export interface GuardRedirect {
  path: string
  query?: Record<string, string>
}

// Paths that are reachable without being signed in.
const PUBLIC_PATHS: ReadonlySet<string> = new Set([
  '/login',
  '/auth/callback',
  '/connectors/start',
  '/connectors/done',
])

// Pure route-guard decision (DOM-free, unit-testable). Returns a redirect target, or null to allow.
// - unauthenticated → /login (carrying ?redirect=<intended path>), unless the path is public
// - authenticated visiting /login → bounce to the ticket desk
// - a route marked adminOnly (route meta) visited by a non-admin → bounce to the ticket desk
export function guardDecision(
  toPath: string,
  toFullPath: string,
  isAuthenticated: boolean,
  adminBlocked = false,
): GuardRedirect | null {
  if (!PUBLIC_PATHS.has(toPath) && !isAuthenticated) {
    return { path: '/login', query: { redirect: toFullPath } }
  }
  if (toPath === '/login' && isAuthenticated) {
    return { path: '/pipeline/tickets' }
  }
  if (adminBlocked) return { path: '/pipeline/tickets' }
  return null
}
