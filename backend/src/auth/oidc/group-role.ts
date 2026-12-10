import { ADMIN_ROLE, VIEWER_ROLE, demoAccounts } from '../../core/governance/demo-accounts'
import { byCodeUnit } from '../../core/order.util'

// The roles a group mapping may point at, derived from demo-accounts.ts (the single source of the
// role strings) rather than repeated as literals, so a renamed or added role cannot drift from this
// list. Only ADMIN_ROLE actually gates; VIEWER_ROLE is the auto-provisioned default.
export const KNOWN_ROLES: readonly string[] = [
  ...new Set([ADMIN_ROLE, VIEWER_ROLE, ...demoAccounts.map((a) => a.role)]),
]

// Converts the `groups` claim of the Keycloak id_token into a workbench role. This is the only
// authorization decision in this rework, and it is deliberately built as an I/O-free pure function
// so that it can be tested exhaustively.
//
// Rules (the order is the priority):
//   0. Claim missing or no match -> Viewer (login is not rejected: admission is handled by the
//      email domain allowlist; mixing up "can get in" and "has permissions" makes troubleshooting
//      harder)
//   1. Any match that maps to Admin -> Admin (Admin is the only role that really gates
//      permissions, so it has to win)
//   2. Otherwise take the first match in lexicographic order of the group path — this guarantees
//      that the same person gets the same role on every login
export function roleForGroups(
  groups: string[] | undefined,
  mapping: Record<string, string>,
): string {
  const matched = (groups ?? [])
    .filter((g) => Object.hasOwn(mapping, g))
    .sort(byCodeUnit)
    .map((g) => mapping[g])

  if (matched.length === 0) return VIEWER_ROLE
  if (matched.includes(ADMIN_ROLE)) return ADMIN_ROLE
  return matched[0]
}
