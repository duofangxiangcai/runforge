import type {
  ConnectorAccess,
  CredentialConnectorId,
} from '../../../../connector-credentials/connector-access.service'
import { isCredentialConnectorId } from '../../../../connector-credentials/connector-access.service'
import type { Identity as AuthIdentity } from '../../../../core/governance/identity'
import { resolveAudience } from '../../../../notification/audience-resolution'
import type { User } from '../../../../users/user.model'
import { mask } from '../mask'
import { failedRead } from '../port-support'
import type { CallContext, DbTime, PortRead, Principal, Subject } from '../types'

// Identity (EXT §2.2): server-side only (K-130), never derived from commit trailers or request
// bodies. Built on the authenticated request (AuthGuard's `request.identity`), the users table and
// the notification module's principal resolution (one rule for "who is user:/role:/email:").
// ConnectorOAuth (EXT §2.4, K-393): wiring over connector-credentials' ConnectorAccess, which
// already does the single-flight refresh, backoff, host binding and revoke-on-disconnect.

export interface BotIdentity {
  name: string
  email: string
  credentialId: string
}

export interface ResolvedPrincipal {
  principal: Principal
  userIds: string[]
  active: boolean
  bot: boolean
}

export interface IdentityPort {
  principalOf(req: { identity?: AuthIdentity }): Promise<Principal>
  resolvePrincipals(p: Principal[]): Promise<ResolvedPrincipal[]>
  byRole(role: 'Admin' | 'operations'): Promise<Principal[]>
  bot(subject: Subject): BotIdentity
}

export const IDENTITY_PORT = Symbol('IDENTITY_PORT')

export interface IdentityDeps {
  users: () => Promise<User[]>
  bots: Partial<Record<'gitlab' | 'ticket' | 'wiki' | 'cluster' | 'notify', BotIdentity>>
  operationsRole: string
}

export class UsersIdentity implements IdentityPort {
  constructor(private readonly deps: IdentityDeps) {}

  async principalOf(req: { identity?: AuthIdentity }): Promise<Principal> {
    const id = req.identity
    if (!id?.username) throw new Error('request carries no authenticated identity')
    return `user:${id.username}`
  }

  async resolvePrincipals(ps: Principal[]): Promise<ResolvedPrincipal[]> {
    const users = await this.deps.users()
    const botNames = new Set(
      Object.values(this.deps.bots).flatMap((b) =>
        b ? [`user:${b.name}`, `email:${b.email}`] : [],
      ),
    )
    return ps.map((principal) => {
      const userIds = resolveAudience({ kind: 'principal', principal }, users)
      const bot = botNames.has(principal)
      return { principal, userIds, active: userIds.length > 0 || bot, bot }
    })
  }

  async byRole(role: 'Admin' | 'operations'): Promise<Principal[]> {
    const name = role === 'Admin' ? 'Admin' : this.deps.operationsRole
    return (await this.deps.users())
      .filter((u) => u.role === name && u.email)
      .map((u) => `email:${u.email.toLowerCase()}`)
  }

  bot(subject: Subject): BotIdentity {
    const family = subject.startsWith('gitlab')
      ? 'gitlab'
      : subject.startsWith('ticket')
        ? 'ticket'
        : subject === 'wiki'
          ? 'wiki'
          : subject === 'cluster' || subject === 'registry'
            ? 'cluster'
            : 'notify'
    const b = this.deps.bots[family]
    if (!b) throw new Error(`no bot identity configured for ${subject}`)
    return b
  }
}

// ---------------------------------------------------------------- ConnectorOAuth

export interface ConnectorOAuthPort {
  // grantId = `<owner>::<connector>` (owner = the account username the credential is stored under).
  accessToken(grantId: string, ctx: CallContext): Promise<PortRead<string>>
  disconnect(grantId: string, by: Principal): Promise<void>
  confirmRebind(grantId: string, by: Principal): Promise<void>
  testConnection(grantId: string): Promise<{ ok: boolean; status?: 502 | 503; error?: string }>
}

export const CONNECTOR_OAUTH_PORT = Symbol('CONNECTOR_OAUTH_PORT')

type AccessLike = Pick<
  ConnectorAccess,
  'gitlabToken' | 'erpnextAuthHeader' | 'jiraAuthHeader' | 'status' | 'disconnect'
>

export function parseGrant(
  grantId: string,
): { owner: string; connector: CredentialConnectorId } | null {
  const i = grantId.lastIndexOf('::')
  if (i <= 0) return null
  const connector = grantId.slice(i + 2)
  return isCredentialConnectorId(connector) ? { owner: grantId.slice(0, i), connector } : null
}

export class ConnectorAccessOAuth implements ConnectorOAuthPort {
  constructor(
    private readonly access: AccessLike | null,
    private readonly dbNow: () => Promise<DbTime>,
  ) {}

  // The usable credential as the source wants it in a header value; absent 'not-yet' when the user
  // has none or it needs a reconnect (reconnectNeeded / rebindPending).
  async accessToken(grantId: string, _ctx: CallContext): Promise<PortRead<string>> {
    const g = parseGrant(grantId)
    if (!this.access)
      return failedRead(
        'gitlab-read',
        'oauth.accessToken',
        'core/plugin-host:port-unconfigured',
        'connector credentials are not wired',
      )
    if (!g)
      return failedRead(
        'gitlab-read',
        'oauth.accessToken',
        'core/external:malformed',
        `not a grant id: ${grantId}`,
      )
    try {
      const token =
        g.connector === 'gitlab'
          ? ((await this.access.gitlabToken(g.owner))?.value ?? null)
          : g.connector === 'erpnext'
            ? await this.access.erpnextAuthHeader(g.owner)
            : await this.access.jiraAuthHeader(g.owner)
      if (!token) return { kind: 'absent', why: 'not-yet' }
      return { kind: 'content', value: token, observedAt: await this.dbNow(), fromCache: false }
    } catch (err) {
      return failedRead(
        'gitlab-read',
        'oauth.accessToken',
        'core/external:transient',
        (err as Error).message,
      )
    }
  }

  async disconnect(grantId: string, _by: Principal): Promise<void> {
    const g = parseGrant(grantId)
    if (!g || !this.access) throw new Error(`cannot disconnect ${grantId}`)
    await this.access.disconnect(g.owner, g.connector)
  }

  // Admin confirms a rebind after a master-key change or base-URL change: valid only once the stored
  // credential is usable again; otherwise the owner has to reconnect, and this says so.
  async confirmRebind(grantId: string, _by: Principal): Promise<void> {
    const g = parseGrant(grantId)
    if (!g || !this.access) throw new Error(`cannot rebind ${grantId}`)
    const s = await this.access.status(g.owner, g.connector)
    if (!s.configured || s.needsReconnect) {
      throw new Error(
        `grant ${grantId} cannot be rebound (${s.reconnectReason ?? 'not configured'}): the owner must reconnect`,
      )
    }
  }

  async testConnection(
    grantId: string,
  ): Promise<{ ok: boolean; status?: 502 | 503; error?: string }> {
    const g = parseGrant(grantId)
    if (!g || !this.access)
      return { ok: false, status: 503, error: 'connector credentials are not wired' }
    try {
      const s = await this.access.status(g.owner, g.connector)
      if (!s.configured) return { ok: false, status: 503, error: 'not configured' }
      if (s.needsReconnect)
        return {
          ok: false,
          status: 502,
          error: `reconnect needed (${s.reconnectReason ?? 'unknown'})`,
        }
      return { ok: true }
    } catch (err) {
      return { ok: false, status: 503, error: mask((err as Error).message) }
    }
  }
}
