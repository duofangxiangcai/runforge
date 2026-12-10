/**
 * The options of a short-lived sign-in flow cookie (the OIDC flow and ticket, a connector OAuth
 * flow): HttpOnly, SameSite=Lax (the identity provider's 302 back is a top-level GET, so a Lax
 * cookie rides along), no longer-lived than the flow it names, and Secure in production unless the
 * public callback is plain http. A browser never sends a Secure cookie back over http, so on an
 * http origin every callback would arrive without its flow cookie and be refused.
 *
 * `redirectUri` is the configured public callback (`OIDC_REDIRECT_URI`, whose origin every
 * connector callback shares); an empty one keeps Secure.
 */
export function flowCookieOptions(redirectUri: string, nodeEnv = process.env.NODE_ENV) {
  return {
    httpOnly: true as const,
    sameSite: 'lax' as const,
    secure: nodeEnv === 'production' && !redirectUri.trim().toLowerCase().startsWith('http://'),
    path: '/',
    maxAge: 10 * 60 * 1000,
  }
}
