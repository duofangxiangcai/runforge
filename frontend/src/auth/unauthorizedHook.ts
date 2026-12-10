import { useAuthStore } from '@/stores/auth'

// The code the backend's session refusals carry (core/governance/auth.service.ts).
const SESSION_INVALID_CODE = 'session-invalid'

// The sign-in endpoints answer 401 as part of their own contract (a wrong password, an expired SSO
// ticket), and logout is what the sign-out itself calls; those never trigger a sign-out. The Admin
// account face under /api/auth/ is an ordinary authenticated API and is NOT exempt.
const EXEMPT: ReadonlySet<string> = new Set(['/api/auth/login', '/api/auth/logout'])
const EXEMPT_PREFIX = '/api/auth/oidc/'

function exempt(pathname: string): boolean {
  return EXEMPT.has(pathname) || pathname.startsWith(EXEMPT_PREFIX)
}

function rawUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

function requestUrl(input: RequestInfo | URL): URL | null {
  try {
    return new URL(rawUrl(input), window.location.origin)
  } catch {
    return null
  }
}

// One global place that notices a lost session: wraps `window.fetch` so that a 401 from this app's
// own API, while signed in, signs the user out (backend logout, cleared stores, full reload onto
// /login). Every data client in the app goes through `fetch`, so this covers them all without
// touching each one. WebSocket and EventSource failures are not seen here; the reload a sign-out
// does closes them anyway.
//
// The response is always handed back unchanged, so a caller's own error handling still runs.
// Returns a function that restores the previous `fetch` (for tests).
// Only a 401 that says the SESSION is gone signs the user out: the backend marks every refusal of
// the session itself with `code: "session-invalid"`. Any other 401 (a route's own refusal, an
// account without a member row) is left to the caller; signing out on it was a login loop. The body
// is read from a clone, so the caller still gets the response untouched.
async function signOutIfSessionGone(res: Response): Promise<void> {
  let body: unknown
  try {
    body = await res.clone().json()
  } catch {
    return
  }
  if ((body as { code?: unknown } | null)?.code !== SESSION_INVALID_CODE) return
  await useAuthStore().handleUnauthorized()
}

export function installUnauthorizedHook(): () => void {
  const original = window.fetch
  const wrapped: typeof window.fetch = async (input, init) => {
    const res = await original(input, init)
    if (res.status === 401) {
      const url = requestUrl(input)
      if (
        url !== null &&
        url.origin === window.location.origin &&
        url.pathname.startsWith('/api/') &&
        !exempt(url.pathname)
      ) {
        void signOutIfSessionGone(res)
      }
    }
    return res
  }
  window.fetch = wrapped
  return () => {
    if (window.fetch === wrapped) window.fetch = original
  }
}
