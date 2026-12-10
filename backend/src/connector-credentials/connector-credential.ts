import { Injectable, InternalServerErrorException } from '@nestjs/common'

// A connector credential as presented to its connector at call time. It lives only server-side and
// is never placed on a result, an error, or a log. Two shapes:
// - `manual`: a token pasted on the Settings page. ERPNext/Frappe takes the (apiKey, apiSecret) pair
//   (`Authorization: token <api_key>:<api_secret>`); GitLab takes a PAT in `apiKey` alone.
// - `oauth`: a grant obtained through the system's OAuth flow, refreshed on use by ConnectorAccess.
//   `needsReconnect` marks a grant whose refresh was refused: it is kept, but no longer handed out.
// `origin` is the origin of the connector's base URL when the credential was stored or granted. A
// credential is only ever presented to that origin (ConnectorAccess); a row stored before origins
// were recorded has none until its first read stamps it.
export type ConnectorSecret =
  | { kind: 'manual'; apiKey: string; apiSecret: string; origin?: string }
  | {
      kind: 'oauth'
      accessToken: string
      refreshToken: string
      expiresAt: string
      accountEmail: string
      accountId: string
      needsReconnect?: boolean
      origin?: string
    }

export type OAuthConnectorSecret = Extract<ConnectorSecret, { kind: 'oauth' }>

export interface ConnectorCredentialStatus {
  configured: boolean
  updatedAt?: string
}

// A stored row as one read sees it: the secret and the updatedAt of the same row, so a refresh's
// compare-and-set is conditional on exactly the version it read.
export interface StoredConnectorSecret {
  secret: ConnectorSecret
  updatedAt: string
}

// The one reading of a stored payload, also applied to what is written so only the known fields
// are ever sealed. A payload without `kind` is a row stored before credentials were tagged, and
// every such row is a manual token.
export function connectorSecretFrom(raw: unknown): ConnectorSecret {
  const o = (raw ?? {}) as Record<string, unknown>
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  const origin = str(o.origin) ? { origin: str(o.origin) } : {}
  if (o.kind === 'oauth') {
    return {
      kind: 'oauth',
      accessToken: str(o.accessToken),
      refreshToken: str(o.refreshToken),
      expiresAt: str(o.expiresAt),
      accountEmail: str(o.accountEmail),
      accountId: str(o.accountId),
      ...(o.needsReconnect === true ? { needsReconnect: true } : {}),
      ...origin,
    }
  }
  return { kind: 'manual', apiKey: str(o.apiKey), apiSecret: str(o.apiSecret), ...origin }
}

// Frappe/ERPNext REST token header for an (apiKey, apiSecret) pair. Pure — no I/O.
export function erpnextAuthHeader(secret: { apiKey: string; apiSecret: string }): string {
  return `token ${secret.apiKey}:${secret.apiSecret}`
}

// Jira Cloud REST basic auth: the account email is `apiKey`, the API token is `apiSecret`. Pure — no I/O.
export function jiraAuthHeader(secret: { apiKey: string; apiSecret: string }): string {
  return `Basic ${Buffer.from(`${secret.apiKey}:${secret.apiSecret}`).toString('base64')}`
}

// Atlassian Cloud auth for the KB Confluence source. Scoped API tokens (Atlassian's current token
// type — account settings → "API tokens with scopes") authenticate as a bearer token, not classic
// Basic email:token — the site rejects Basic auth for these with a 401. Pure — no I/O.
export function confluenceAuthHeader(token: string): string {
  return `Bearer ${token}`
}

// Per-user connector credential custody port. Keyed by (owner, connectorId); the secret is resolved
// by reference, server-side, only at call time. Two bindings: in-memory (tests) and the encrypted
// Postgres store.
export abstract class ConnectorCredentialStore {
  abstract provide(
    owner: string,
    connectorId: string,
    secret: ConnectorSecret,
    now: string,
  ): Promise<void>
  // One read of the row: null when nothing is stored. Throws when a row exists but cannot be opened
  // (no master key, a blob that does not authenticate).
  abstract read(owner: string, connectorId: string): Promise<StoredConnectorSecret | null>
  abstract status(owner: string, connectorId: string): Promise<ConnectorCredentialStatus>
  abstract revoke(owner: string, connectorId: string): Promise<void>
  // Compare-and-set for the refresh path: writes `secret` only while the row's updatedAt is still
  // `expectedUpdatedAt` (the value read before the refresh), and never inserts. False means the row
  // was rewritten or deleted meanwhile (a reconnect, a Disconnect) and nothing was written.
  abstract replaceIfUnchanged(
    owner: string,
    connectorId: string,
    secret: ConnectorSecret,
    expectedUpdatedAt: string,
    now: string,
  ): Promise<boolean>

  // Whether a secret can be stored at all right now (the encrypted store: a master key is set).
  writable(): boolean {
    return true
  }

  // `read` for callers that require the row to exist.
  async resolve(owner: string, connectorId: string): Promise<ConnectorSecret> {
    const row = await this.read(owner, connectorId)
    if (!row) {
      throw new InternalServerErrorException(
        `No credential provisioned for ${owner}/${connectorId}`,
      )
    }
    return row.secret
  }
}

@Injectable()
/** @public test-support: imported by coverage.controller.spec.ts, coverage.service.spec.ts and others */
export class InMemoryConnectorCredentialStore extends ConnectorCredentialStore {
  private readonly rows = new Map<string, { secret: ConnectorSecret; updatedAt: string }>()

  private key(owner: string, connectorId: string): string {
    return `${owner}::${connectorId}`
  }

  async provide(
    owner: string,
    connectorId: string,
    secret: ConnectorSecret,
    now: string,
  ): Promise<void> {
    this.rows.set(this.key(owner, connectorId), {
      secret: connectorSecretFrom(secret),
      updatedAt: now,
    })
  }

  async read(owner: string, connectorId: string): Promise<StoredConnectorSecret | null> {
    const row = this.rows.get(this.key(owner, connectorId))
    return row ? { secret: connectorSecretFrom(row.secret), updatedAt: row.updatedAt } : null
  }

  async status(owner: string, connectorId: string): Promise<ConnectorCredentialStatus> {
    const row = this.rows.get(this.key(owner, connectorId))
    return row ? { configured: true, updatedAt: row.updatedAt } : { configured: false }
  }

  async revoke(owner: string, connectorId: string): Promise<void> {
    this.rows.delete(this.key(owner, connectorId))
  }

  async replaceIfUnchanged(
    owner: string,
    connectorId: string,
    secret: ConnectorSecret,
    expectedUpdatedAt: string,
    now: string,
  ): Promise<boolean> {
    if (this.rows.get(this.key(owner, connectorId))?.updatedAt !== expectedUpdatedAt) return false
    await this.provide(owner, connectorId, secret, now)
    return true
  }
}

// WP-40.1. This port is keyed `(owner, connectorId)` and `owner` has been a person since it was
// written — the credential belongs to whoever configured it. The forge binding needs the opposite:
// the pipeline acts as a MACHINE with bounded rights, not as whoever happened to trigger the run,
// so it needs an owner of its own.
//
// The `machine:` prefix is the whole collision mechanism rather than a naming convention. A GitLab
// username cannot contain a colon, so no person can ever resolve to this key, and the existing
// `(owner, connectorId)` isolation then guarantees the separation without a line of new code.
// Matched case-sensitively, so a lookalike spelling is not quietly admitted to the machine's secret.
/** @public test-support: imported by connector-credential.spec.ts */
export const MACHINE_OWNER = 'machine:harness'

/** @public test-support: imported by connector-credential.spec.ts */
export function isMachineOwner(owner: string): boolean {
  return owner.startsWith('machine:')
}
