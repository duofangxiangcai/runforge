import type { Identity } from '../../core/governance/identity'

export const PRINCIPAL_SCHEMES = ['user', 'role', 'email'] as const
export type PrincipalScheme = (typeof PRINCIPAL_SCHEMES)[number]

export function principalOf(scheme: PrincipalScheme, value: string): string {
  return `${scheme}:${value}`
}

// The principal of an approval task. P1 stored a bare username; from P2 onward it stores a
// scheme-qualified principal, because three of the four approver sources can't produce a
// username: role has no enumerable account directory (auth/group-role.store.ts only answers
// "which role does this group grant", never "who's in it"), ticket gives an ERPNext email, and
// formField could be either.
//
// A principal with no scheme, or an unknown scheme, **never** matches. Loose matching here
// would be a hole in an authorization gate: if a legacy row stored as bare `alice` were treated
// as `user:alice`, any row the migration missed would silently keep working, and no one would
// notice the migration hadn't finished.
export function matchesPrincipal(principal: string, identity: Identity): boolean {
  const sep = principal.indexOf(':')
  if (sep < 0) return false
  const scheme = principal.slice(0, sep)
  // Split only on the first colon: everything after it belongs to the value itself.
  const value = principal.slice(sep + 1)
  if (value.length === 0) return false

  if (scheme === 'user') return identity.username === value
  if (scheme === 'role') return identity.role === value
  if (scheme === 'email') {
    // email compares only against Identity.email — the one SSO has verified. Never fall back to
    // username: the two are different identity spaces that only coincide on SSO logins (see the
    // comment in core/governance/identity.ts).
    return !!identity.email && identity.email.toLowerCase() === value.toLowerCase()
  }
  return false
}

/** A principal phrased for humans. A role isn't a person, so it can't be described as a name. */
export function describePrincipal(principal: string): string {
  const sep = principal.indexOf(':')
  if (sep < 0) return principal
  const scheme = principal.slice(0, sep)
  const value = principal.slice(sep + 1)
  return scheme === 'role' ? `anyone with the role "${value}"` : value
}
