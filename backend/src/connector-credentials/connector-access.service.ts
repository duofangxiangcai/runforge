import { Inject, Injectable, Logger, Optional } from '@nestjs/common'
import type { GitLabTokenKind } from '../core/gitlab/gitlab-http-client'
import { SingleFlight } from '../core/util/single-flight'
import {
  ConnectorCredentialStore,
  erpnextAuthHeader,
  jiraAuthHeader,
  type ConnectorSecret,
  type OAuthConnectorSecret,
  type StoredConnectorSecret,
} from './connector-credential'

// The connectors with an OAuth grant flow and settings of their own (integration settings).
export type ConnectorId = 'gitlab' | 'erpnext'
// Every connector a person can store a credential for. Jira takes a manual token only (account email
// + API token), bound like the others to the host of its base URL (JIRA_BASE_URL).
export type CredentialConnectorId = ConnectorId | 'jira'

// Typed by `satisfies` alone, so the spread below keeps the literal types it is checked against.
const OAUTH_CONNECTOR_IDS = ['gitlab', 'erpnext'] satisfies ConnectorId[]
const CONNECTOR_IDS: readonly string[] = OAUTH_CONNECTOR_IDS
const CREDENTIAL_CONNECTOR_IDS: readonly string[] = [
  ...OAUTH_CONNECTOR_IDS,
  'jira',
] satisfies CredentialConnectorId[]

export function isConnectorId(id: string): id is ConnectorId {
  return CONNECTOR_IDS.includes(id)
}

export function isCredentialConnectorId(id: string): id is CredentialConnectorId {
  return CREDENTIAL_CONNECTOR_IDS.includes(id)
}

const hasOAuth = (c: CredentialConnectorId): c is ConnectorId => c !== 'jira'

// `kind` is the header the credential travels in (GitLabHttpClientOptions.tokenKind).
export interface GitLabToken {
  value: string
  kind: GitLabTokenKind
}

// Why a stored credential is not used: the system refused its refresh, the connector's OAuth client
// is unset, or the connector's base URL now points at another host than the one it was issued for.
export type ReconnectReason = 'refused' | 'client-unset' | 'host-changed'

// What a person may learn about their own stored credential. Never a token.
export interface ConnectorAccessStatus {
  configured: boolean
  kind?: 'manual' | 'oauth'
  accountEmail?: string
  needsReconnect?: boolean
  reconnectReason?: ReconnectReason
  updatedAt?: string
}

// Exchanges a grant's refresh token for a new grant. Rejects with GrantRefusedError when the system
// refuses the refresh (the grant then needs a reconnect); any other rejection is transient (network,
// 5xx, timeout): the grant is kept and only the current call goes without a credential. Bound by the
// OAuth service (CONNECTOR_REFRESH); ConnectorAccess persists what it returns.
export type ConnectorRefresh = (
  owner: string,
  connector: ConnectorId,
  secret: OAuthConnectorSecret,
) => Promise<OAuthConnectorSecret>
export const CONNECTOR_REFRESH = Symbol('CONNECTOR_REFRESH')

// The system said no to a refresh (an OAuth error answer such as invalid_grant). Carries no detail:
// the request it answers held the refresh token.
export class GrantRefusedError extends Error {
  constructor() {
    super('the system refused the grant')
    this.name = 'GrantRefusedError'
  }
}

// The system rejected the connector's OAuth client itself (invalid_client, unauthorized_client): a
// wrong or rotated client secret. The person's grant is not at fault and is kept untouched; only
// the current call goes without a credential.
export class ClientRejectedError extends Error {
  constructor() {
    super('the system rejected the OAuth client')
    this.name = 'ClientRejectedError'
  }
}

// Revokes a grant at its system. Best effort: never rejects. Bound by the OAuth service
// (CONNECTOR_REVOKE); used by Disconnect and by a refresh that lost the race against one. Answers
// whether a revoke was sent and accepted, or why not.
export type RevokeOutcome = 'revoked' | 'other-host' | 'no-client' | 'failed'
export type ConnectorRevoke = (
  connector: ConnectorId,
  secret: OAuthConnectorSecret,
) => Promise<RevokeOutcome>
export const CONNECTOR_REVOKE = Symbol('CONNECTOR_REVOKE')

// Whether the connector's OAuth client is configured right now. Bound by the OAuth service
// (CONNECTOR_CLIENT_CONFIGURED). While it is unset, the connector's OAuth grants are not used and
// report needs-reconnect; nothing is written, so setting the client again makes them usable again.
export type ConnectorClientConfigured = (connector: ConnectorId) => boolean
export const CONNECTOR_CLIENT_CONFIGURED = Symbol('CONNECTOR_CLIENT_CONFIGURED')

// The origin of the connector's base URL in effect now, or null when it is unset or unreadable (no
// binding is then checked: with no base URL there is no host to present a credential to). Bound
// from the integration settings (CONNECTOR_ORIGIN).
export type ConnectorOrigin = (connector: CredentialConnectorId) => string | null
export const CONNECTOR_ORIGIN = Symbol('CONNECTOR_ORIGIN')

// Whether a credential was issued for another host than `origin`, the connector's host now. One
// without an origin predates the binding and is taken as the current host's (ConnectorAccess stamps
// it); with no current origin there is no host to present it to, so nothing is checked.
export function hostChanged(secret: { origin?: string }, origin: string | null): boolean {
  return !!origin && !!secret.origin && secret.origin !== origin
}

// Without the OAuth service no grant can be renewed: an expiring grant needs a reconnect.
const noRefresh: ConnectorRefresh = () => Promise.reject(new GrantRefusedError())
const noRevoke: ConnectorRevoke = () => Promise.resolve('no-client')
// Why a Disconnect did not revoke the grant, for its log line.
const NOT_REVOKED = new Map<RevokeOutcome, string>([
  ['other-host', 'issued by another host'],
  ['no-client', 'no OAuth client configured'],
  ['failed', 'the revoke call failed'],
])
const anyClient: ConnectorClientConfigured = () => true
const anyOrigin: ConnectorOrigin = () => null

// A grant expiring within this margin is refreshed before use, so it cannot lapse mid-request.
const REFRESH_MARGIN_MS = 60_000
// After a failed refresh no new one is tried for this long, doubling per failure up to the cap.
const BACKOFF_MIN_MS = 30_000
const BACKOFF_MAX_MS = 5 * 60_000

// The grant itself while its access token has not expired yet, else nothing.
const stillValid = (secret: OAuthConnectorSecret): OAuthConnectorSecret | null =>
  Date.parse(secret.expiresAt) > Date.now() ? secret : null

// The one way a consumer gets a connector credential for a person: a ready-to-send GitLab token or
// ERPNext header, built from either a manual token or an OAuth grant, refreshed on use. `null`
// means "no usable credential" — nothing stored, or a grant that needs a reconnect — and consumers
// treat it exactly as "not configured". Tokens never leave this class except in its return values.
@Injectable()
export class ConnectorAccess {
  private readonly logger = new Logger(ConnectorAccess.name)
  // Per `owner::connector`: concurrent requests on an expiring grant share one refresh, because a
  // refresh token is typically single-use and a second exchange would be refused.
  private readonly refreshes = new SingleFlight<ConnectorSecret | null>()
  // Per `owner::connector`: after a failed refresh, when the next one may be tried.
  // ponytail: per process, cleared by a restart; one extra refresh attempt then.
  private readonly backoff = new Map<string, { until: number; delayMs: number }>()

  constructor(
    private readonly store: ConnectorCredentialStore,
    @Optional() @Inject(CONNECTOR_REFRESH) private readonly refresh: ConnectorRefresh = noRefresh,
    @Optional() @Inject(CONNECTOR_REVOKE) private readonly revokeGrant: ConnectorRevoke = noRevoke,
    @Optional()
    @Inject(CONNECTOR_CLIENT_CONFIGURED)
    private readonly clientConfigured: ConnectorClientConfigured = anyClient,
    @Optional() @Inject(CONNECTOR_ORIGIN) private readonly origin: ConnectorOrigin = anyOrigin,
  ) {}

  // The origin a credential stored now is bound to (see ConnectorSecret.origin).
  currentOrigin(connector: CredentialConnectorId): string | null {
    return this.origin(connector)
  }

  async gitlabToken(owner: string): Promise<GitLabToken | null> {
    const secret = await this.usable(owner, 'gitlab')
    if (!secret) return null
    return secret.kind === 'oauth'
      ? { value: secret.accessToken, kind: 'bearer' }
      : { value: secret.apiKey, kind: 'private' }
  }

  // Whether the person has stored a credential for the connector at all, usable or not. Tells "never
  // set up", where a deployment-wide credential may stand in, from "set up but needs attention",
  // where it may not: that would switch who the person is in the system without telling them.
  async hasStored(owner: string, connector: CredentialConnectorId): Promise<boolean> {
    return (await this.store.read(owner, connector)) !== null
  }

  async erpnextAuthHeader(owner: string): Promise<string | null> {
    const secret = await this.usable(owner, 'erpnext')
    if (!secret) return null
    return secret.kind === 'oauth' ? `Bearer ${secret.accessToken}` : erpnextAuthHeader(secret)
  }

  // Jira has no OAuth flow: only a manual token is ever stored for it, and anything else is unusable,
  // as is a token issued for another host than JIRA_BASE_URL's.
  async jiraAuthHeader(owner: string): Promise<string | null> {
    const row = await this.store.read(owner, 'jira')
    if (!row) return null
    const { secret, hostChanged } = await this.bound(owner, 'jira', row)
    return !hostChanged && secret.kind === 'manual' ? jiraAuthHeader(secret) : null
  }

  private reconnectReason(
    connector: CredentialConnectorId,
    changedHost: boolean,
    refused: boolean,
  ): ReconnectReason | undefined {
    if (changedHost) return 'host-changed'
    if (refused) return 'refused'
    if (!hasOAuth(connector) || !this.clientConfigured(connector)) return 'client-unset'
    return undefined
  }

  async status(owner: string, connector: CredentialConnectorId): Promise<ConnectorAccessStatus> {
    let row: StoredConnectorSecret | null
    try {
      row = await this.store.read(owner, connector)
    } catch {
      // No master key, or a row it cannot open: the row still exists, so the page can offer Clear.
      const stored = await this.store.status(owner, connector)
      return stored.configured ? { configured: true, updatedAt: stored.updatedAt } : stored
    }
    if (!row) return { configured: false }
    const { secret, hostChanged } = await this.bound(owner, connector, row)
    const { updatedAt } = row
    const hostReason = hostChanged
      ? ({ needsReconnect: true, reconnectReason: 'host-changed' } as const)
      : {}
    if (secret.kind === 'manual')
      return { configured: true, kind: 'manual', ...hostReason, updatedAt }
    const reason = this.reconnectReason(connector, hostChanged, secret.needsReconnect === true)
    return {
      configured: true,
      kind: 'oauth',
      accountEmail: secret.accountEmail,
      needsReconnect: reason !== undefined,
      ...(reason ? { reconnectReason: reason } : {}),
      updatedAt,
    }
  }

  // Disconnect: an OAuth grant is revoked at its system (best effort), then the row is deleted
  // whatever it holds, including a row that can no longer be decrypted.
  async disconnect(owner: string, connector: CredentialConnectorId): Promise<void> {
    const row = await this.store.read(owner, connector).catch(() => null)
    if (row?.secret.kind === 'oauth' && hasOAuth(connector)) {
      const outcome = await this.revokeGrant(connector, row.secret).catch(
        (): RevokeOutcome => 'failed',
      )
      this.logger.log(
        outcome === 'revoked'
          ? `${connector} grant of ${owner} disconnected and revoked`
          : `${connector} grant of ${owner} disconnected (not revoked: ${NOT_REVOKED.get(outcome) ?? outcome})`,
      )
    }
    await this.store.revoke(owner, connector)
  }

  private async usable(owner: string, connector: ConnectorId): Promise<ConnectorSecret | null> {
    const found = await this.read(owner, connector)
    if (!('expiring' in found)) return found.use
    const key = `${owner}::${connector}`
    if ((this.backoff.get(key)?.until ?? 0) > Date.now()) return stillValid(found.expiring)
    return this.refreshes.run(key, () => this.renew(owner, connector))
  }

  // The stored credential as it can be used now (`null`: nothing usable), or the grant that has to
  // be refreshed first together with the row's updatedAt, which the refresh's write is conditional on.
  private async read(
    owner: string,
    connector: ConnectorId,
  ): Promise<
    { use: ConnectorSecret | null } | { expiring: OAuthConnectorSecret; updatedAt: string }
  > {
    const row = await this.store.read(owner, connector)
    if (!row) return { use: null }
    const { secret, hostChanged } = await this.bound(owner, connector, row)
    const { updatedAt } = row
    if (hostChanged) return { use: null }
    if (secret.kind === 'manual') return { use: secret }
    if (secret.needsReconnect || !this.clientConfigured(connector)) return { use: null }
    // An unparseable expiry counts as expired: refreshing once too often beats sending a dead token.
    const fresh = Date.parse(secret.expiresAt) - Date.now() >= REFRESH_MARGIN_MS
    return fresh ? { use: secret } : { expiring: secret, updatedAt }
  }

  // The row's secret checked against the host it was issued for. A row of another host is kept but
  // never used (a revert of the base URL makes it usable again; a new credential overwrites it). A
  // row without an origin predates the binding and is stamped with the current one; the stamp keeps
  // updatedAt, so a refresh in flight still matches it. Losing that write to a concurrent one is
  // harmless: it is a stamp.
  private async bound(
    owner: string,
    connector: CredentialConnectorId,
    { secret, updatedAt }: StoredConnectorSecret,
  ): Promise<{ secret: ConnectorSecret; hostChanged: boolean }> {
    const origin = this.currentOrigin(connector)
    if (hostChanged(secret, origin)) return { secret, hostChanged: true }
    if (!origin || secret.origin) return { secret, hostChanged: false }
    const stamped = { ...secret, origin }
    await this.store.replaceIfUnchanged(owner, connector, stamped, updatedAt, updatedAt)
    return { secret: stamped, hostChanged: false }
  }

  private async renew(owner: string, connector: ConnectorId): Promise<ConnectorSecret | null> {
    // Read again inside the single flight: a request that read the old grant just before another
    // request's refresh finished would otherwise spend the already-rotated refresh token, be
    // refused, and mark a grant that was just renewed as needing a reconnect.
    const found = await this.read(owner, connector)
    if (!('expiring' in found)) return found.use
    const { expiring: secret, updatedAt } = found
    // Both writes below are conditional on the row read above, so a Disconnect or a reconnect that
    // lands while the refresh is in flight is never overwritten.
    const key = `${owner}::${connector}`
    let renewed: OAuthConnectorSecret
    try {
      renewed = await this.refresh(owner, connector, secret)
    } catch (err) {
      // Owner and connector only: the error may quote the request, and the request held the token.
      if (err instanceof GrantRefusedError) {
        this.backoff.delete(key)
        this.logger.warn(`${connector} grant of ${owner} was refused; it needs a reconnect`)
        await this.store.replaceIfUnchanged(
          owner,
          connector,
          { ...secret, needsReconnect: true },
          updatedAt,
          new Date().toISOString(),
        )
        return null
      }
      this.backOff(key)
      if (err instanceof ClientRejectedError) return null
      this.logger.warn(`${connector} grant of ${owner} could not be refreshed now; kept`)
      return stillValid(secret)
    }
    this.backoff.delete(key)
    this.logger.debug(`${connector} grant of ${owner} refreshed`)
    const kept = await this.store.replaceIfUnchanged(
      owner,
      connector,
      renewed,
      updatedAt,
      new Date().toISOString(),
    )
    if (kept) return renewed
    // Lost the race: the row this grant would replace is gone or newer, so the new grant is unowned.
    await this.revokeGrant(connector, renewed).catch(() => undefined)
    return null
  }

  private backOff(key: string): void {
    const delayMs = Math.min(
      (this.backoff.get(key)?.delayMs ?? BACKOFF_MIN_MS / 2) * 2,
      BACKOFF_MAX_MS,
    )
    this.backoff.set(key, { until: Date.now() + delayMs, delayMs })
  }
}
