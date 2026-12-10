// `?redirect=` is attacker-controllable, so only a site-relative PATH is followed; anything else
// lands on the app root. A leading `//` or `/\` is read by the browser as an authority rather than
// a path, and it strips tabs and line breaks before parsing, so `startsWith('/')` alone is not the
// check it looks like. A repeated query parameter arrives as an array, hence the type check first.
export function safeRedirect(raw: unknown): string {
  if (typeof raw !== 'string') return '/'
  // eslint-disable-next-line no-control-regex
  if (!/^\/(?![/\\])/.test(raw) || /[\u0000-\u001f\u007f]/.test(raw)) return '/'
  return raw
}

// The page a person was going to survives the SSO round trip in sessionStorage (the provider's page
// sits in between); AuthCallbackView takes it back out. Storage can throw, then the app root wins.
const SSO_RETURN_KEY = 'sso.returnTo'

export function rememberSsoReturn(raw: unknown): void {
  try {
    sessionStorage.setItem(SSO_RETURN_KEY, safeRedirect(raw))
  } catch {
    // no storage: the sign-in lands on the app root
  }
}

// A trip to a connector's authorization page reloads the app, and the session lives in memory only.
// An SSO session marks the trip before it leaves; the login page then resumes the SSO sign-in on the
// way back (the identity provider still holds the session, so nobody types anything) and lands on
// the marked page. A password session is never marked: SSO would sign in a different identity.
const SSO_RESUME_KEY = 'sso.resume'

export function rememberSsoResume(returnTo: string): void {
  try {
    sessionStorage.setItem(SSO_RESUME_KEY, safeRedirect(returnTo))
  } catch {
    // no storage: the person signs in again on the way back
  }
}

// One-shot: the mark is removed on read, so a failed resume shows the login page, never a loop.
export function takeSsoResume(): string | null {
  try {
    const v = sessionStorage.getItem(SSO_RESUME_KEY)
    sessionStorage.removeItem(SSO_RESUME_KEY)
    return v === null ? null : safeRedirect(v)
  } catch {
    return null
  }
}

export function takeSsoReturn(): string {
  try {
    const v = sessionStorage.getItem(SSO_RETURN_KEY)
    sessionStorage.removeItem(SSO_RETURN_KEY)
    return safeRedirect(v)
  } catch {
    return '/'
  }
}
