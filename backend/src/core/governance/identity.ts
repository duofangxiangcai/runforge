// Who is acting. In the demo this is supplied by the caller; the real gateway (DESIGN-0014) resolves
// it from the HTTP/MCP request context. Kept tiny on purpose — fine-grained RBAC is a later REQ.
//
// Read-only: an Identity is captured once (at authentication) and then carried for authorization
// and audit attribution, so a consumer that wants a different principal builds a new object (as
// `asAgent` does) instead of rewriting the one it was handed.
export interface Identity {
  readonly username: string
  readonly role: string
  // The ERPNext-side identity (raised_by/owner is typically an email in Frappe) — set for SSO logins
  // (where it equals the verified email), left unset for demo/local accounts. Creator-comparisons
  // (e.g. relay ticket Edit/Cancel guards) must compare against THIS, never `username`: the two are
  // different identity spaces and only coincide for SSO.
  readonly email?: string
  readonly side?: Side
  // Set when the principal is acting *through* an agent run (DESIGN-0014-A §principal): the agent
  // acts under this user's identity, with attribution stamped on the audit record.
  readonly via?: 'agent'
}

// The two sides of the cross-border team. The one declaration; accounts, profiles and the demo seed
// take it from here.
export type Side = 'CN' | 'DE'

// The actor on a `denied` audit row for a caller who never identified themselves. A name, not an
// empty string: the row says a write was attempted and refused, and a blank actor column reads as
// data loss rather than as the fact it is. Declared here, beside the other service identities, so
// `SYSTEM_USERNAMES` and the governance envelope (which re-exports it) name the same string.
export const ANONYMOUS_ACTOR = 'anonymous'

// The role that declares an account an agent account (ruling D1, WP-41.40): a convention on
// `auth_user.role`, no schema change. identityOfProfile is the one place that turns it into
// `via: 'agent'`; an account-type column is the upgrade path if a bare string proves too weak.
export const AGENT_ROLE = 'Agent'

// The service principal of an MCP session that carries no person (`gateway/mcp/mcp-server.factory.ts`).
// Named once so a tool can ask "is there a person behind this call" without importing the gateway.
export const MCP_SERVICE_USERNAME = 'mcp-service'

// An identity as seen through the agent lane (ruling D3, WP-41.40): whoever is named, the request is
// an agent acting for them, so it can never pass a human-approval route.
export const asAgent = (identity: Identity): Identity => ({ ...identity, via: 'agent' })

// An agent principal: the agent lane or an agent account. The test the relay write guards use (the
// MCP relay connector and the /api/relay internal-ticket guard); `actorKindOf` is the wider reading.
export const isAgentIdentity = (identity: Identity): boolean =>
  identity.via === 'agent' || identity.role === AGENT_ROLE

// Who stands behind an identity, or behind the actor of an audit row: a person acting in their own
// session, an agent (the agent lane, an agent account, the MCP service of a session that carries no
// person), or the system (a `system` role, the engine's `-bot` identities, and the service
// identities named below). One rule for every reader that tells a person's action from the
// machine's: who entered a station (`stationEntrantOf`) and the run's history.
export type ActorKind = 'person' | 'agent' | 'system'

// The service identities that act for no person and carry neither a `-bot` suffix nor the `system`
// role. `ANONYMOUS_ACTOR` is the actor a refused call without an identity is audited under.
const SYSTEM_USERNAMES: ReadonlySet<string> = new Set([
  ANONYMOUS_ACTOR,
  'agent-runner',
  'system',
  'sweep',
])

export function actorKindOf(
  actor: Pick<Identity, 'username'> & Partial<Pick<Identity, 'role' | 'via'>>,
): ActorKind {
  if (
    actor.via === 'agent' ||
    actor.role === AGENT_ROLE ||
    actor.username === MCP_SERVICE_USERNAME
  ) {
    return 'agent'
  }
  if (
    actor.role === 'system' ||
    actor.username.endsWith('-bot') ||
    SYSTEM_USERNAMES.has(actor.username)
  ) {
    return 'system'
  }
  return 'person'
}
