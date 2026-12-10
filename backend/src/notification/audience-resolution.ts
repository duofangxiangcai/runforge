import { Logger } from '@nestjs/common'
import type { User } from '../users/user.model'
import type { NotificationAudience } from './notification.model'

// A resolver, not a gate, but it answers the same question an authorization gate answers — "is this
// principal this person" — so it obeys the same rules. `workflow/approval/principal.ts` is the
// authority on those rules and this file follows it exactly: `user:` compares the account username,
// `role:` compares the role, `email:` compares the verified email, and a principal with NO scheme or
// an UNKNOWN scheme matches nobody. That last one is the rule worth not softening: a resolver that
// guessed `user:` for a bare value would let a row the principal migration missed keep working, and
// nothing would report that the migration had not finished.
//
// Not silently, though. A principal that reaches this file and resolves to nobody is either a bug in
// a producer or an account that no longer exists, and both look identical to a notification that was
// simply never delivered. It is logged here, and the drain records an execution detail for it, so
// the log can still answer "why did this never arrive".
const logger = new Logger('AudienceResolution')

// The `users` table carries no username column — `id, name, email, role` is the whole row
// (`users/user.model.ts`) — so `user:<username>` is resolved through the account-email convention
// instead. This is `inbox.controller.ts`'s `subscriberIdFor` run in reverse and it MUST stay
// consistent with it, including the correction that method already carries: a username that already
// contains `@` IS the address (an SSO `identity.username` is the Keycloak email), and appending a
// domain to it produces `alice@example.com@de.example.com`, which matches nothing. `users.service.ts`'s
// `reconcileRealUsers` writes `${username}@de.example.com` for every non-SSO account, which is the other
// half of the same convention.
export function accountEmailFor(username: string): string {
  return (username.includes('@') ? username : `${username}@de.example.com`).toLowerCase()
}

// The email a signed-in account's member row is found under: the account's stored email when it has
// one, the username convention above otherwise. The one spelling of that rule, shared by the inbox's
// `subscriberIdFor` (who is calling) and the boot-time member provisioning (which rows have to
// exist), so a row provisioned for an account is the row its inbox calls then find.
export function memberEmailFor(account: { username: string; email?: string | null }): string {
  return account.email ? account.email.toLowerCase() : accountEmailFor(account.username)
}

/** The audience phrased for a log line or an execution detail — what was addressed, verbatim. */
export function describeAudience(audience: NotificationAudience): string {
  switch (audience.kind) {
    case 'everyone':
      return 'everyone'
    case 'role':
      return `role:${audience.role}`
    case 'principal':
      return audience.principal
  }
}

// Pure apart from the warning above. `users` is read by the caller and passed down — the shape
// approver-resolution.ts uses, and `users` is the ONLY table consulted: `role:` is a filter on
// `users.role`, which is the role the last SSO sign-in resolved and wrote. `sso_group_role` grants
// that role and is deliberately not read here — it would answer for somebody whose account has not
// signed in since the mapping changed. That `users` already answers both "who is a person" and "who
// holds this role" is also why there is no subscriber table: a stored recipient list would be a
// second answer to a question that has one.
export function resolveAudience(audience: NotificationAudience, users: User[]): string[] {
  switch (audience.kind) {
    case 'everyone':
      return users.map((u) => String(u.id))
    case 'role':
      return holdersOfRole(audience.role, users)
    case 'principal':
      return resolvePrincipal(audience.principal, users)
  }
}

function resolvePrincipal(principal: string, users: User[]): string[] {
  const separator = principal.indexOf(':')
  if (separator < 0) {
    logger.warn(
      `Audience principal "${principal}" carries no scheme and therefore addresses nobody. ` +
        `Producers must publish a scheme-qualified principal (workflow/approval/principal.ts).`,
    )
    return []
  }
  const scheme = principal.slice(0, separator)
  // Split on the FIRST colon only: everything after it belongs to the value, which matters for
  // `email:` values and for role names that could one day contain one.
  const value = principal.slice(separator + 1)
  if (value.length === 0) {
    logger.warn(`Audience principal "${principal}" has an empty value and addresses nobody.`)
    return []
  }

  switch (scheme) {
    case 'user':
      return byEmail(accountEmailFor(value), users)
    // First class, not a special case of `user:`. Three of the four approver sources cannot produce
    // a username (principal.ts's own comment), so an overdue approval assigned to a role arrives
    // here as `role:<name>` and has to reach everyone who holds it.
    case 'role':
      return holdersOfRole(value, users)
    case 'email':
      return byEmail(value.toLowerCase(), users)
    default:
      logger.warn(
        `Audience principal "${principal}" uses the unknown scheme "${scheme}" and addresses ` +
          `nobody. Known schemes: user, role, email (workflow/approval/principal.ts).`,
      )
      return []
  }
}

function holdersOfRole(role: string, users: User[]): string[] {
  return users.filter((u) => u.role === role).map((u) => String(u.id))
}

// Every match, not the first: two rows sharing an address would otherwise silently drop one, and
// `users.email` is unique in practice rather than by a constraint this file can see.
function byEmail(email: string, users: User[]): string[] {
  return users.filter((u) => u.email.toLowerCase() === email).map((u) => String(u.id))
}
