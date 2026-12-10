import { userRef } from '../../core/logging/user-ref'
import { createHash, randomBytes } from 'node:crypto'
import { Injectable, Logger, Optional } from '@nestjs/common'
import { AuditStore } from '../../core/audit/audit.store'
import { frappeFetch, frappeRateLimiter } from '../../core/connectors/frappe-rate-limit'
import type { RateLimiter } from '../../core/connectors/rate-limiter'
import { GovernanceService } from '../../core/governance/governance.service'
import type { Identity } from '../../core/governance/identity'
import { IntegrationSettings } from '../../core/settings/integration-settings'
import { SingleFlight } from '../../core/util/single-flight'
import {
  ClientRejectedError,
  GrantRefusedError,
  hostChanged,
  type ConnectorId,
  type RevokeOutcome,
} from '../connector-access.service'
import { ConnectorCredentialStore, type OAuthConnectorSecret } from '../connector-credential'
import {
  OAuthFlowStore,
  type OAuthFlow,
  type Outcome,
  type OutcomeReason,
} from './oauth-flow-store'
import {
  OAUTH_CONNECTORS,
  OAUTH_PROVIDERS,
  connectorOrigin,
  oauthClient,
  oauthErrorKind,
  oauthRedirectUri,
  probeOAuthClient,
  whoAmI,
  type OAuthClient,
  type OAuthClientProbe,
} from './oauth-providers'

// Every call to a system ends within this; the client probe gets a much shorter budget, so an
// unreachable system costs the login at most PROBE_TIMEOUT_MS.
const TIMEOUT_MS = 10_000
const PROBE_TIMEOUT_MS = 3_000
// A probe result is reused for this long under the same settings version, so a burst of logins
// costs one probe per connector.
const PROBE_TTL_MS = 30_000
// The shared rejected-client flag is read again when this process's copy is older than this.
const CLIENT_STATE_TTL_MS = 10_000

// Why the chain answered no URL (the last connector it skipped and why). A disconnected connector,
// or one that already holds a usable grant, is not a reason worth showing and leaves none.
export type ChainReason =
  | 'not-configured'
  | 'unreachable'
  | 'in-cooldown'
  | 'storage-unavailable'
  | 'client-rejected'

export interface ChainStep {
  url: string | null
  // Set when `url` is null and a connector was skipped for a reason the person can act on.
  reason?: ChainReason
  // Set with `url`: the flow the browser's cookie for `connector` has to name on the way back.
  flowId?: string
  connector?: ConnectorId
}

// Where the browser goes after a callback. `next` is the flow of the connector the chain moves on
// to; `keepCookie` says the callback did not consume the flow the browser's cookie names (a stray
// or forged callback must not end another tab's round trip).
export interface CallbackStep {
  redirect: string
  next?: { flowId: string; connector: ConnectorId }
  keepCookie?: boolean
}

export interface CallbackQuery {
  code?: string
  state?: string
  error?: string
}

interface TokenAnswer {
  accessToken: string
  refreshToken: string
  expiresAt: string
}

// Accepted only as a path on this origin. `//host` and `/\host` are protocol-relative to a browser,
// and a control character can be stripped by one until the path reads as either.
export function safeReturnTo(raw: string): string {
  const local = raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/\\')
  return local && ![...raw].some((c) => c < ' ') ? raw : '/'
}

// The same rule as ConnectorAccess (hostChanged): a grant without an origin predates the binding and
// is taken as the current host's.
const sameHost = (secret: OAuthConnectorSecret, client: OAuthClient): boolean =>
  !hostChanged(secret, new URL(client.base).origin)

const random = (): string => randomBytes(32).toString('base64url')

// The consent URL of one connector, with PKCE (S256) and the flow's state.
function authorizeUrl(
  client: OAuthClient,
  connector: ConnectorId,
  redirectUri: string,
  state: string,
  codeVerifier: string,
): string {
  const url = new URL(`${client.base}${OAUTH_PROVIDERS[connector].authorize}`)
  url.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: OAUTH_PROVIDERS[connector].scope,
    state,
    code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString()
  return url.href
}

// Enough for the person to recognise the account their browser was signed in to, not a colleague's
// full address in a stored row: the first character of the local part, '***@', the domain.
/** @public test-support: exported for connector-oauth.service.spec.ts */
export const maskEmail = (email: string): string => {
  const at = email.lastIndexOf('@')
  return at < 1 ? '***' : `${email[0]}***${email.slice(at)}`
}

// `otherAccount` is masked here, the one place an outcome gets it, so neither the state store nor
// the outcomes answer ever sees the full address.
// Why a refresh failed, when the person can act on it; null for anything else.
function refreshFailureReason(err: unknown): 'refused' | 'client-rejected' | null {
  if (err instanceof GrantRefusedError) return 'refused'
  return err instanceof ClientRejectedError ? 'client-rejected' : null
}

const skipped = (reason: OutcomeReason, otherAccount?: string): Omit<Outcome, 'at'> => ({
  result: 'skipped',
  reason,
  ...(otherAccount ? { otherAccount: maskEmail(otherAccount) } : {}),
})

// The per-person OAuth connect chain for GitLab and ERPNext (design §4): authorize with PKCE S256
// and state, exchange the code, check the token belongs to the signed-in person, store the grant.
// Runs after the SSO login, never inside it: every failure skips the connector and moves on, and an
// unreachable system costs at most the probe. Tokens, codes, the verifier and the client secret
// appear only in the requests to the system itself; never in a log, an error, an outcome, an audit
// row or a redirect.
@Injectable()
export class ConnectorOAuthService {
  private readonly logger = new Logger(ConnectorOAuthService.name)
  // Per connector: this process's copy of the shared rejected-client flag (OAuthStateStore, so the
  // admin page of every process shows the same) and when it was read or written.
  // ponytail: read again on demand when older than CLIENT_STATE_TTL_MS, so a flag another process
  // raised or cleared reaches this one within that time at most.
  private readonly clientState = new Map<ConnectorId, { fingerprint: string | null; at: number }>()
  private readonly clientReads = new SingleFlight<void>()
  private readonly probes = new Map<
    ConnectorId,
    { version: number; at: number; result: OAuthClientProbe }
  >()

  // `fetchFn`, `env` and `probeTimeoutMs` are not Nest-injected (`@Optional()` lets the defaults apply, as in
  // OidcService); tests pass fakes.
  constructor(
    private readonly store: ConnectorCredentialStore,
    private readonly settings: IntegrationSettings,
    private readonly gov: GovernanceService,
    private readonly flows: OAuthFlowStore,
    private readonly audit: AuditStore,
    @Optional() private readonly fetchFn: typeof fetch = fetch,
    @Optional() private readonly env: NodeJS.ProcessEnv = process.env,
    @Optional() private readonly probeTimeoutMs: number = PROBE_TIMEOUT_MS,
    // The ERPNext calls count against the site's rate limit like every other ERPNext request.
    @Optional()
    private readonly erpnextLimiter: (url: string) => RateLimiter = frappeRateLimiter,
  ) {}

  // The fetch a connector's calls go out through: ERPNext's through its site limiter.
  private fetchFor(connector: ConnectorId): typeof fetch {
    return connector === 'erpnext' ? frappeFetch(this.fetchFn, this.erpnextLimiter) : this.fetchFn
  }

  // The callback URL registered at the system (`oauthRedirectUri`). Null when it is not configured.
  redirectUri(connector: ConnectorId): string | null {
    return oauthRedirectUri(this.env, connector)
  }

  // The first authorize redirect of the chain, or null when nothing is to be connected. Without
  // `only`: every configured connector, skipping one in cooldown, holding a usable grant or
  // disconnected by the person. With `only` (the Connect button): that connector, whatever its
  // cooldown or stored credential, and the automatic chain may offer it again from now on.
  // A Connect is audited as `connector.oauth.start` (a read: nothing is stored until the callback).
  async chain(identity: Identity, returnTo: string, only?: ConnectorId): Promise<ChainStep> {
    if (!only) return this.next(identity, [...OAUTH_CONNECTORS], safeReturnTo(returnTo), false)
    return this.gov.govern(
      { identity, action: 'connector.oauth.start', target: only },
      async () => {
        await this.flows.clearDisconnected(identity.username, only)
        return this.next(identity, [only], safeReturnTo(returnTo), true)
      },
    )
  }

  // Where the browser goes after a system's callback: the next connector's authorize URL, or
  // returnTo. The flow is the one the callback's `state` names, and only when the browser's cookie
  // names that same flow; the owner is the flow's, never anything from the query.
  async callback(
    connector: string,
    flowId: string | undefined,
    query: CallbackQuery,
  ): Promise<CallbackStep> {
    const flow = this.flows.take(query.state, flowId)
    if (!flow) {
      // The browser holds a flow, but this callback is not its answer: record it, keep the flow.
      const held = this.flows.held(flowId)
      if (!held) return { redirect: '/' }
      await this.skip(held, skipped('state-mismatch'))
      return { redirect: held.returnTo, keepCookie: true }
    }
    const outcome =
      connector === flow.connector
        ? await this.connect(flow.identity, flow.connector, flow.codeVerifier, query)
        : skipped('state-mismatch')
    if (outcome.reason) await this.skip(flow, outcome)
    else await this.flows.record(flow.identity.username, flow.connector, outcome)
    const step = await this.next(flow.identity, flow.remaining, flow.returnTo, false)
    return step.url && step.flowId && step.connector
      ? { redirect: step.url, next: { flowId: step.flowId, connector: step.connector } }
      : { redirect: flow.returnTo }
  }

  async outcomes(owner: string): Promise<Partial<Record<ConnectorId, Outcome>>> {
    const all = await Promise.all(
      OAUTH_CONNECTORS.map(async (c) => [c, await this.flows.outcome(owner, c)] as const),
    )
    return Object.fromEntries(all.filter(([, o]) => o !== undefined))
  }

  private async skip(flow: OAuthFlow, outcome: Omit<Outcome, 'at'>): Promise<void> {
    const owner = flow.identity.username
    await this.flows.record(owner, flow.connector, outcome)
    this.logger.warn(`${flow.connector} connect for ${owner} skipped: ${outcome.reason}`)
    // The reason only: `otherAccount` names somebody else and stays on the person's own page.
    this.audit.append({
      actor: owner,
      action: 'connector.oauth.connect',
      target: flow.connector,
      outcome: 'denied',
      detail: { reason: outcome.reason },
    })
  }

  // CONNECTOR_REFRESH. A 400/401 from the token endpoint is the system refusing the grant
  // (GrantRefusedError) or rejecting the client (ClientRejectedError), each audited; anything else
  // (network, 5xx, timeout, an unconfigured client) is transient.
  async refresh(
    owner: string,
    connector: ConnectorId,
    secret: OAuthConnectorSecret,
  ): Promise<OAuthConnectorSecret> {
    const client = oauthClient(this.settings, connector)
    if (!client) throw new Error(`${connector} has no OAuth client configured`)
    // ConnectorAccess already withholds such a grant; this is the line the token itself crosses.
    if (!sameHost(secret, client)) throw new Error(`${connector} grant was issued by another host`)
    const redirectUri = this.redirectUri(connector)
    const answer = await this.token(client, connector, {
      grant_type: 'refresh_token',
      refresh_token: secret.refreshToken,
      ...(redirectUri ? { redirect_uri: redirectUri } : {}),
    }).catch((err: unknown) => {
      const reason = refreshFailureReason(err)
      if (reason) {
        this.audit.append({
          actor: owner,
          action: 'connector.oauth.refresh',
          target: connector,
          outcome: 'error',
          detail: { reason },
        })
      }
      throw err
    })
    return {
      kind: 'oauth',
      accessToken: answer.accessToken,
      refreshToken: answer.refreshToken || secret.refreshToken,
      expiresAt: answer.expiresAt,
      accountEmail: secret.accountEmail,
      accountId: secret.accountId,
      ...(secret.origin ? { origin: secret.origin } : {}),
    }
  }

  // Whether the system rejected the connector's OAuth client under the client settings in effect now,
  // as any process saw it (Test connection, a chain probe, a token-endpoint answer). For the admin
  // page's feature state. Cleared by a green answer of the system anywhere, and by any save or reset
  // of the connector's base URL or client settings (they change the fingerprint). Reads the shared
  // state when this process's copy is older than CLIENT_STATE_TTL_MS; false for an id that is no
  // OAuth connector. Never rejects: an unreadable state store answers from the copy, or false.
  async clientRejected(connector: ConnectorId): Promise<boolean> {
    if (!OAUTH_CONNECTORS.includes(connector)) return false
    return (await this.freshClientState(connector)) === this.clientFingerprint(connector)
  }

  // What a client probe answered (Test connection; the chain notes its own probes). `ok: false` means
  // the system rejected the client (probe reason `client-rejected`): an unreachable system says
  // nothing about the client and is not to be noted. `ok: true` clears the flag for every process.
  // Never rejects: a state store that cannot be written leaves the flag as it was, with a warning.
  async noteClientProbe(connector: ConnectorId, ok: boolean): Promise<void> {
    if (!OAUTH_CONNECTORS.includes(connector)) return
    if (ok) await this.clearClientRejected(connector, true)
    else await this.noteClientRejected(connector)
  }

  // CONNECTOR_CLIENT_CONFIGURED: whether the connector has an OAuth client right now.
  clientConfigured(connector: ConnectorId): boolean {
    return oauthClient(this.settings, connector) !== null
  }

  // CONNECTOR_REVOKE. Best effort: never rejects. A grant of another host is left alone: the
  // current host has no business seeing its tokens, and the old one has no client configured here.
  async revokeGrant(connector: ConnectorId, secret: OAuthConnectorSecret): Promise<RevokeOutcome> {
    const client = oauthClient(this.settings, connector)
    if (!client) return 'no-client'
    if (!sameHost(secret, client)) {
      this.logger.warn(`${connector} grant was issued by another host; not revoked`)
      return 'other-host'
    }
    return (await this.revokeTokens(client, connector, secret)) ? 'revoked' : 'failed'
  }

  private async next(
    identity: Identity,
    candidates: ConnectorId[],
    returnTo: string,
    manual: boolean,
  ): Promise<ChainStep> {
    const owner = identity.username
    let reason: ChainReason | undefined
    for (const [i, connector] of candidates.entries()) {
      const client = oauthClient(this.settings, connector)
      const redirectUri = this.redirectUri(connector)
      if (!client || !redirectUri) {
        // The least telling reason: any other skip of the walk replaces it.
        reason ??= 'not-configured'
        continue
      }
      // Without a master key no grant can be stored: sending anyone to the system would only end
      // in a revoked grant. Every connector is skipped, before any redirect.
      if (!this.store.writable()) return { url: null, reason: 'storage-unavailable' }
      const history = manual ? undefined : await this.priorOutcome(owner, connector)
      if (history === 'in-cooldown') reason = 'in-cooldown'
      if (history) continue
      const probe = await this.probe(client, connector, redirectUri)
      if (!probe.ok) {
        reason = await this.recordProbeFailure(owner, connector, probe)
        continue
      }
      const state = random()
      const codeVerifier = random()
      const flowId = this.flows.put({
        identity,
        connector,
        state,
        codeVerifier,
        returnTo,
        remaining: candidates.slice(i + 1),
      })
      // Overwritten by the callback; stays when the person never comes back.
      await this.flows.record(owner, connector, skipped('interrupted'))
      const url = authorizeUrl(client, connector, redirectUri, state, codeVerifier)
      return { url, flowId, connector }
    }
    return reason ? { url: null, reason } : { url: null }
  }

  // Why an automatic walk leaves the connector alone: in cooldown, blocked otherwise, or a grant exists.
  private async priorOutcome(
    owner: string,
    connector: ConnectorId,
  ): Promise<'in-cooldown' | 'skip' | undefined> {
    const blocked = await this.flows.blocked(owner, connector)
    if (blocked === 'in-cooldown') return 'in-cooldown'
    return blocked || (await this.hasGrant(owner, connector)) ? 'skip' : undefined
  }

  // Why a failed probe skips the connector; an unreachable system is also recorded as skipped.
  private async recordProbeFailure(
    owner: string,
    connector: ConnectorId,
    probe: OAuthClientProbe,
  ): Promise<ChainReason> {
    if (probe.reason === 'unreachable') {
      await this.flows.record(owner, connector, skipped('unreachable'))
    }
    return probe.reason === 'client-rejected' ? 'client-rejected' : 'unreachable'
  }

  // The client probe (probeOAuthClient), reused for PROBE_TTL_MS under the same settings version.
  private async probe(
    client: OAuthClient,
    connector: ConnectorId,
    redirectUri: string,
  ): Promise<OAuthClientProbe> {
    const { version } = this.settings
    const cached = this.probes.get(connector)
    if (cached?.version === version && Date.now() - cached.at < PROBE_TTL_MS) {
      return cached.result
    }
    const result = await probeOAuthClient(
      client,
      connector,
      redirectUri,
      this.fetchFor(connector),
      this.probeTimeoutMs,
    )
    if (result.ok) await this.clearClientRejected(connector, false)
    else if (result.reason === 'client-rejected') await this.noteClientRejected(connector)
    this.probes.set(connector, { version, at: Date.now(), result })
    return result
  }

  private async connect(
    identity: Identity,
    connector: ConnectorId,
    codeVerifier: string,
    query: CallbackQuery,
  ): Promise<Omit<Outcome, 'at'>> {
    if (query.error) return skipped('denied')
    const client = oauthClient(this.settings, connector)
    const redirectUri = this.redirectUri(connector)
    if (!query.code || !client || !redirectUri) return skipped('exchange-failed')
    let grant: TokenAnswer
    try {
      grant = await this.token(client, connector, {
        grant_type: 'authorization_code',
        code: query.code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      })
    } catch {
      return skipped('exchange-failed')
    }
    // Anything but a stored grant ends with the grant revoked: nothing unowned stays live.
    const discard = async (reason: OutcomeReason, otherAccount?: string) => {
      await this.revokeTokens(client, connector, grant)
      return skipped(reason, otherAccount)
    }
    if (!grant.refreshToken) return discard('no-refresh-token')
    const account = await whoAmI(connector, client.base, grant.accessToken, (url, token) =>
      this.getJson(connector, url, token),
    ).catch(() => null)
    if (!account) return discard('identity-lookup-failed')
    const me = identity.username.toLowerCase()
    if (!account.emails.some((e) => e.toLowerCase() === me)) {
      return discard('identity-mismatch', account.email)
    }
    // The grant this one replaces, revoked once the new one is stored: no row owns it any more.
    const replaced = await this.store.read(identity.username, connector).catch(() => null)
    try {
      await this.gov.govern(
        { identity, action: 'connector.oauth.connect', write: true, target: connector },
        () =>
          this.store.provide(
            identity.username,
            connector,
            {
              kind: 'oauth',
              ...grant,
              accountEmail: account.email,
              accountId: account.id,
              origin: new URL(client.base).origin,
            },
            new Date().toISOString(),
          ),
      )
    } catch {
      return discard('storage-unavailable')
    }
    if (replaced?.secret.kind === 'oauth') await this.revokeGrant(connector, replaced.secret)
    this.logger.log({ userRef: userRef(identity.username), connector }, 'connector connected')
    return { result: 'connected' }
  }

  // A stored grant that is valid or refreshable. A manual token does not count, so the chain
  // replaces it; a row that cannot be read does not count either, nor does a grant of another host
  // (kept for a revert of the base URL, but never used), so the chain reconnects at the current host.
  private async hasGrant(owner: string, connector: ConnectorId): Promise<boolean> {
    try {
      const secret = (await this.store.read(owner, connector))?.secret
      return (
        secret?.kind === 'oauth' &&
        !secret.needsReconnect &&
        !hostChanged(secret, connectorOrigin(this.settings, connector))
      )
    } catch {
      return false
    }
  }

  private async token(
    client: OAuthClient,
    connector: ConnectorId,
    params: Record<string, string>,
  ): Promise<TokenAnswer> {
    const res = await this.fetchFor(connector)(
      `${client.base}${OAUTH_PROVIDERS[connector].token}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          client_id: client.clientId,
          client_secret: client.clientSecret,
          ...params,
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    )
    if (res.status === 400 || res.status === 401) {
      if ((await oauthErrorKind(res)) === 'refused') throw new GrantRefusedError()
      await this.noteClientRejected(connector)
      throw new ClientRejectedError()
    }
    if (!res.ok) throw new Error(`${connector} token endpoint answered ${res.status}`)
    await this.clearClientRejected(connector, false)
    const body = (await res.json()) as Record<string, unknown>
    const str = (v: unknown) => (typeof v === 'string' ? v : '')
    if (!str(body.access_token)) throw new Error(`${connector} token answer has no access token`)
    // A missing or unreadable lifetime counts as already expiring: the next use refreshes it.
    const lifetime = Number(body.expires_in)
    return {
      accessToken: str(body.access_token),
      refreshToken: str(body.refresh_token),
      expiresAt: new Date(Date.now() + (lifetime > 0 ? lifetime * 1000 : 0)).toISOString(),
    }
  }

  // What the rejected-client flag is valid under: where each of the connector's base URL and client
  // settings comes from and when it was last saved on the page. Never a value: it is stored. The save
  // time is the stored row's, so every process computes the same fingerprint.
  private clientFingerprint(connector: ConnectorId): string {
    const keys = Object.values(OAUTH_PROVIDERS[connector].keys)
    return JSON.stringify(
      keys.map((k) => [k, this.settings.source(k), this.settings.meta(k)?.updatedAt ?? null]),
    )
  }

  // The shared flag's fingerprint (null: not flagged), read again when the copy is old; undefined when
  // it was never read and cannot be.
  private async freshClientState(connector: ConnectorId): Promise<string | null | undefined> {
    const cached = this.clientState.get(connector)
    if (!cached || Date.now() - cached.at >= CLIENT_STATE_TTL_MS) {
      await this.readClientState(connector).catch(() => undefined)
    }
    return this.clientState.get(connector)?.fingerprint
  }

  private readClientState(connector: ConnectorId): Promise<void> {
    return this.clientReads.run(connector, async () => {
      const started = Date.now()
      const fingerprint = await this.flows.clientRejection(connector)
      // A note or clear of this process after the read began is newer than what the read found.
      if ((this.clientState.get(connector)?.at ?? -Infinity) < started) {
        this.clientState.set(connector, { fingerprint, at: started })
      }
    })
  }

  private async writeClientState(
    connector: ConnectorId,
    fingerprint: string | null,
  ): Promise<void> {
    this.clientState.set(connector, { fingerprint, at: Date.now() })
    await this.flows.setClientRejection(connector, fingerprint).catch(() => {
      this.logger.warn(`${connector} OAuth client state could not be stored`)
    })
  }

  // One ERROR line per connector and client settings in a process, however many grants hit it; one
  // write while this process's copy is fresh.
  private async noteClientRejected(connector: ConnectorId): Promise<void> {
    const fingerprint = this.clientFingerprint(connector)
    const cached = this.clientState.get(connector)
    if (cached?.fingerprint === fingerprint && Date.now() - cached.at < CLIENT_STATE_TTL_MS) return
    if (cached?.fingerprint !== fingerprint) {
      this.logger.error(
        `${connector} OAuth client was rejected by the system (invalid_client); check its client id and secret`,
      )
    }
    await this.writeClientState(connector, fingerprint)
  }

  // `force` (Test connection) clears whatever this process's copy says. The frequent green answers
  // (every refresh, every chain probe) write only when the shared state holds a flag, read again
  // first when the copy is old.
  private async clearClientRejected(connector: ConnectorId, force: boolean): Promise<void> {
    if (!force && ((await this.freshClientState(connector)) ?? null) === null) return
    await this.writeClientState(connector, null)
  }

  private async getJson(
    connector: ConnectorId,
    url: string,
    accessToken: string,
  ): Promise<unknown> {
    const res = await this.fetchFor(connector)(url, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`identity lookup answered ${res.status}`)
    return res.json()
  }

  // Refresh token first: RFC 7009 lets a system keep it when only the access token is revoked.
  private async revokeTokens(
    client: OAuthClient,
    connector: ConnectorId,
    grant: { accessToken: string; refreshToken: string },
  ): Promise<boolean> {
    const refresh =
      !grant.refreshToken ||
      (await this.revokeToken(client, connector, grant.refreshToken, 'refresh_token'))
    const access = await this.revokeToken(client, connector, grant.accessToken, 'access_token')
    return refresh && access
  }

  private async revokeToken(
    client: OAuthClient,
    connector: ConnectorId,
    token: string,
    hint: 'refresh_token' | 'access_token',
  ): Promise<boolean> {
    try {
      const res = await this.fetchFor(connector)(
        `${client.base}${OAUTH_PROVIDERS[connector].revoke}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: client.clientId,
            client_secret: client.clientSecret,
            token,
            token_type_hint: hint,
          }),
          redirect: 'manual',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      )
      res.body?.cancel().catch(() => undefined)
      if (!res.ok) {
        this.logger.warn(`${connector} ${hint} revoke answered ${res.status}; it may still be live`)
      }
      return res.ok
    } catch {
      this.logger.warn(`${connector} ${hint} could not be revoked at the system`)
      return false
    }
  }
}
