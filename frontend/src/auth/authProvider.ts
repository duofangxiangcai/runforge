import { newRequestId } from '@/logs/requestId'
export type Side = 'CN' | 'DE'

export interface AuthUser {
  username: string
  name: string
  side: Side
  role: string
  // The ERPNext-side identity (an email) — set for SSO logins, unset for demo/local accounts, which
  // have no corresponding ERPNext identity. Ticket creator-comparisons must use THIS, never
  // `username`: the two are different identity spaces that only coincide for SSO.
  email?: string
}

// `token` is the bearer of the server-side session the backend opened for this sign-in. It is random
// and expires; nothing about it can be derived from the user.
//
// A failure says which kind it was, so the view can tell "wrong password" from "slow down" (429,
// `retryAfterSeconds` when the server named a wait) and "try again later" (backend unreachable or
// 5xx), instead of calling every one of them a wrong password.
export type AuthResult =
  | { ok: true; user: AuthUser; token: string }
  | { ok: false; code: 'invalid_credentials' | 'unavailable' }
  | { ok: false; code: 'rate_limited'; retryAfterSeconds?: number }

export interface Credentials {
  username: string
  password: string
}

// The mock | real seam — now wired to the real backend. `authenticate` POSTs the credentials to the
// NestJS login face (`POST /api/auth/login`, proxied to :3001 in dev); on success the backend returns
// the signed-in user's public profile (no password) and the session's bearer token. Any non-2xx (or an unreachable backend) maps to
// `invalid_credentials` without revealing which field was wrong — the backend already denies-by-default.
export interface AuthProvider {
  authenticate(credentials: Credentials): Promise<AuthResult>
  loginMethods(): Promise<LoginMethods>
  completeSso(): Promise<AuthResult>
}

// Which sign-in faces the backend offers: the SSO button and the password form
// (`LOCAL_LOGIN_ENABLED`, off in production). An older backend sends no `localLogin`, which reads as on.
export interface LoginMethods {
  sso: boolean
  local: boolean
}

interface LoginResponse {
  ok: true
  user: AuthUser
  token: string
}

// A 2xx does not mean the body is JSON (a proxy can answer with an HTML error page or nothing at
// all), and it does not mean the body has the `user` this provider promises its callers. Both cases
// must resolve to the provider's own failed-sign-in result, never a raw exception out of
// `authenticate`/`completeSso`.
function isAuthUser(value: unknown): value is AuthUser {
  const u = value as Partial<AuthUser> | null | undefined
  return (
    !!u &&
    typeof u.username === 'string' &&
    typeof u.name === 'string' &&
    (u.side === 'CN' || u.side === 'DE') &&
    typeof u.role === 'string' &&
    (u.email === undefined || typeof u.email === 'string')
  )
}

// Retry-After as delta-seconds; an HTTP date or anything unreadable is "not given".
function retryAfterSeconds(res: Response): number | undefined {
  const raw = res.headers?.get?.('Retry-After')
  const n = raw ? Number(raw) : Number.NaN
  return Number.isInteger(n) && n > 0 ? n : undefined
}

// What a non-2xx answer of the login faces means to the person signing in.
function failureOf(res: Response): AuthResult {
  if (res.status === 429)
    return { ok: false, code: 'rate_limited', retryAfterSeconds: retryAfterSeconds(res) }
  if (res.status >= 500) return { ok: false, code: 'unavailable' }
  return { ok: false, code: 'invalid_credentials' }
}

async function parseLoginResult(res: Response): Promise<AuthResult> {
  let body: unknown
  try {
    body = (await res.json()) as LoginResponse
  } catch {
    return { ok: false, code: 'invalid_credentials' }
  }
  const user = (body as Partial<LoginResponse> | null)?.user
  const token = (body as Partial<LoginResponse> | null)?.token
  // No token, no sign-in: the session token is the only bearer the app can have, so a user without
  // one would be signed in to a UI whose every call is refused.
  if (!isAuthUser(user) || typeof token !== 'string' || token === '') {
    return { ok: false, code: 'invalid_credentials' }
  }
  return { ok: true, user, token }
}

export const authProvider: AuthProvider = {
  async authenticate({ username, password }) {
    let res: Response
    try {
      res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-request-id': newRequestId() },
        body: JSON.stringify({ username, password }),
      })
    } catch {
      // Network / backend unreachable — a failed sign-in, not an exception into the view.
      return { ok: false, code: 'unavailable' }
    }
    if (!res.ok) return failureOf(res)
    return parseLoginResult(res)
  },

  // A failed probe offers the password form and no SSO button: the backend still refuses a password
  // sign-in that is switched off, so the fallback can show a form that does not work, never open one.
  async loginMethods() {
    const fallback: LoginMethods = { sso: false, local: true }
    try {
      const res = await fetch('/api/auth/oidc/enabled', {
        headers: { 'x-request-id': newRequestId() },
      })
      if (!res.ok) return fallback
      const body = (await res.json()) as { enabled?: boolean; localLogin?: boolean }
      return { sso: Boolean(body.enabled), local: body.localLogin !== false }
    } catch {
      return fallback
    }
  },

  // Redeem the one-shot SSO ticket cookie set by the backend callback. credentials:'include' so the
  // httpOnly ticket cookie is sent; a missing/expired ticket maps to a failed sign-in, not a throw.
  async completeSso() {
    let res: Response
    try {
      res = await fetch('/api/auth/oidc/complete', {
        method: 'POST',
        credentials: 'include',
        headers: { 'x-request-id': newRequestId() },
      })
    } catch {
      return { ok: false, code: 'unavailable' }
    }
    if (!res.ok) return failureOf(res)
    return parseLoginResult(res)
  },
}
