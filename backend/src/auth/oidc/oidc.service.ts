import { randomUUID } from 'node:crypto'
import { Injectable, Optional } from '@nestjs/common'
import * as client from 'openid-client'
import type { AuthAccountProfile } from '../../core/governance/auth-account.store'
import { loadOidcConfig, oidcConfigProblems, type OidcConfig } from './oidc.config'

const SCOPES = 'openid profile email'

// Both maps are filled by requests that carry no authentication (`/start` mints a flow, the callback
// mints a ticket), so each entry lives at most ENTRY_TTL_MS and each map holds at most
// DEFAULT_MAX_ENTRIES; past the cap the oldest entry is evicted first. Ten minutes comfortably covers
// an interactive sign-in (MFA included) and the redirect that redeems the ticket.
const ENTRY_TTL_MS = 10 * 60 * 1000
const DEFAULT_MAX_ENTRIES = 10_000

export interface OidcLimits {
  maxEntries?: number
}

interface PendingFlow {
  state: string
  nonce: string
  codeVerifier: string
}

export interface SsoClaims {
  email: string
  name: string
  groups: string[]
}

// Backend adapter over openid-client's authorization-code flow against Keycloak. Keycloak is the only
// broker: Entra (and its MFA) is reached through the realm's federation, never directly — so this
// file knows nothing about Microsoft. openid-client validates the id_token signature against the
// realm's JWKS and checks state + nonce for us; the flow ids and login tickets stay in-memory,
// short-lived and capped, consistent with the in-memory AuthService seam (single-instance demo).
@Injectable()
export class OidcService {
  private readonly cfg: OidcConfig
  private readonly pending: ExpiringMap<PendingFlow>
  private readonly tickets: ExpiringMap<AuthAccountProfile>
  private discovered?: Promise<client.Configuration>

  // `env` is NOT a Nest-injected dependency — `@Optional()` stops the injector trying to resolve the
  // `NodeJS.ProcessEnv` (an `Object` to Nest) and lets the default apply. Production reads
  // `process.env`; tests pass a fake env explicitly. `limits` follows the same pattern and exists only
  // so a test can use a small cap.
  constructor(
    @Optional() env: NodeJS.ProcessEnv = process.env,
    @Optional() limits: OidcLimits = {},
  ) {
    this.cfg = loadOidcConfig(env)
    if (this.cfg.enabled) {
      const problems = oidcConfigProblems(env)
      if (problems.length > 0) {
        throw new Error(
          `OIDC_ENABLED is true but the configuration is invalid: ${problems.join('; ')}`,
        )
      }
    }
    const max = limits.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.pending = new ExpiringMap(ENTRY_TTL_MS, max)
    this.tickets = new ExpiringMap(ENTRY_TTL_MS, max)
  }

  enabled(): boolean {
    return this.cfg.enabled
  }

  config(): OidcConfig {
    return this.cfg
  }

  // Discovery is cached: the realm's metadata does not change between logins, and re-fetching it on
  // every sign-in would put the login path at the mercy of one extra round trip. But a FAILED
  // discovery (Keycloak restarting, a DNS blip) must not stay cached — otherwise every later sign-in
  // keeps replaying that one rejection until the process restarts. Only the rejection is evictable;
  // a successful discovery stays cached for the life of the process as before.
  private discover(): Promise<client.Configuration> {
    this.discovered ??= client
      .discovery(
        new URL(this.cfg.issuerUrl),
        this.cfg.clientId,
        { client_secret: this.cfg.clientSecret },
        undefined,
        this.cfg.allowInsecureHttp ? { execute: [client.allowInsecureRequests] } : undefined,
      )
      .catch((err: unknown) => {
        this.discovered = undefined
        throw err
      })
    return this.discovered
  }

  async startUrl(): Promise<{ url: string; flowId: string }> {
    const config = await this.discover()
    const flowId = randomUUID()
    const state = client.randomState()
    const nonce = client.randomNonce()
    const codeVerifier = client.randomPKCECodeVerifier()
    const codeChallenge = await client.calculatePKCECodeChallenge(codeVerifier)
    this.pending.set(flowId, { state, nonce, codeVerifier })

    const params: Record<string, string> = {
      redirect_uri: this.cfg.redirectUri,
      scope: SCOPES,
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    }
    // Sends the user straight to the federated IdP's page instead of Keycloak's chooser screen, so
    // the sign-in feels identical to the direct-Entra flow it replaces.
    if (this.cfg.idpHint) {
      params.kc_idp_hint = this.cfg.idpHint
    }
    return { url: client.buildAuthorizationUrl(config, params).href, flowId }
  }

  async handleCallback(flowId: string | undefined, currentUrl: URL): Promise<SsoClaims> {
    const flow = flowId ? this.pending.take(flowId) : undefined
    if (!flow) {
      throw new Error('oidc: unknown flow')
    }
    const config = await this.discover()
    const tokens = await client.authorizationCodeGrant(config, currentUrl, {
      pkceCodeVerifier: flow.codeVerifier,
      expectedState: flow.state,
      expectedNonce: flow.nonce,
    })
    const claims = (tokens.claims() ?? {}) as Record<string, unknown>
    // `email_verified` is only ever a compensating control when explicitly false — Keycloak (and many
    // realms/federated IdPs) omit the claim entirely, and that omission must not lock anyone out.
    if (claims.email_verified === false) {
      throw new Error('oidc: email not verified')
    }
    // Prefer the verified `email` claim over `preferred_username`: in Keycloak, `preferred_username`
    // is the realm's mutable `username` field — settable by a realm admin, self-registration, or an
    // IdP username mapper on any federated IdP added later — so on its own it is not a safe identity
    // to admit on. `email` is used only as a fallback for a realm/client that omits it.
    const email = str(claims.email) || str(claims.preferred_username)
    if (!email) {
      throw new Error('oidc: missing email claim')
    }
    return { email, name: str(claims.name) || email, groups: groupsOf(claims.groups) }
  }

  issueTicket(profile: AuthAccountProfile): string {
    const id = randomUUID()
    this.tickets.set(id, profile)
    return id
  }

  redeemTicket(ticketId: string | undefined): AuthAccountProfile | null {
    if (!ticketId) return null
    return this.tickets.take(ticketId) ?? null
  }
}

// Single-use entries with a lifetime and a size cap. A Map iterates in insertion order and every
// entry has the same TTL, so the oldest entries (the first to expire, and the first to evict) are
// always at the front.
class ExpiringMap<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>()

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
  ) {}

  set(key: string, value: T): void {
    this.sweep()
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next()
      if (oldest.done) break
      this.entries.delete(oldest.value)
    }
    this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs })
  }

  // Removes the entry in any case, so an expired or consumed key can never be redeemed later.
  take(key: string): T | undefined {
    const entry = this.entries.get(key)
    this.entries.delete(key)
    if (!entry || entry.expiresAt < Date.now()) return undefined
    return entry.value
  }

  private sweep(): void {
    const now = Date.now()
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt >= now) break
      this.entries.delete(key)
    }
  }
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

// Keycloak omits the `groups` claim entirely for a user in no groups — it does NOT send an empty
// array. Treat anything that is not an array of strings as "no groups".
function groupsOf(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((g): g is string => typeof g === 'string') : []
}
