import { createPublicKey, verify as verifySignature } from 'node:crypto'
import { Injectable, Optional } from '@nestjs/common'
import { AuthAccountStore } from '../../core/governance/auth-account.store'
import type { Identity } from '../../core/governance/identity'
import { stripTrailingSlashes } from '../../core/util/trailing-slash'

// Who is calling the developer lane (`/api/mcp`), when the caller signed in (WP-41.19).
//
// The standard MCP authorization flow: a client that gets a 401 with a `WWW-Authenticate:
// Bearer resource_metadata=...` header reads the protected-resource document (RFC 9728), finds the
// authorization server in it, and signs the developer in through the browser. What arrives here
// afterwards is that realm's access token. It is verified against the realm's own signing keys and
// mapped to the account the web OIDC login maps to (`auth_user.username` is the verified email).
//
// Mapping only LOOKS UP the account; it never provisions or changes one. The web login computes the
// role from the `groups` claim on every sign-in and rewrites it, and a token minted for the MCP
// client may not carry that claim, so provisioning here could silently downgrade an administrator.
// A person who never signed in to the web app is told to do that once.
//
// The JWT check is written against `node:crypto` rather than `jose`: jose 6 is ESM-only and the
// backend's Jest setup cannot load it. It is deliberately narrow: RS256 only, key picked by `kid`
// from the realm's JWKS, `iss`, `exp`/`nbf` checked, nothing else accepted.

export const MCP_OAUTH_CLIENT_IDS_ENV = 'MCP_OAUTH_CLIENT_IDS'

export interface McpOAuthConfig {
  issuerUrl: string
  // The Keycloak client ids whose tokens are accepted (matched against `azp`, then `aud`).
  clientIds: string[]
  // Public URL of `/api/mcp` as clients reach it; derived from the request when unset.
  resourceUrl?: string
}

// Off (null) unless the realm and at least one client id are configured, so a deployment that has
// not registered the client behaves exactly as before.
export function loadMcpOAuthConfig(env: NodeJS.ProcessEnv): McpOAuthConfig | null {
  const issuerUrl = stripTrailingSlashes(env.OIDC_ISSUER_URL ?? '')
  const clientIds = (env[MCP_OAUTH_CLIENT_IDS_ENV] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (env.OIDC_ENABLED !== 'true' || !issuerUrl || clientIds.length === 0) return null
  return { issuerUrl, clientIds, resourceUrl: env.MCP_RESOURCE_URL || undefined }
}

export type McpCaller =
  | { kind: 'none' } // no credential presented
  | { kind: 'invalid' } // a credential was presented and is not good: answer 401
  | { kind: 'person'; identity: Identity }

type Jwk = Record<string, unknown> & { kid?: string; kty?: string }
type JwksFetcher = () => Promise<{ keys: Jwk[] }>
type JwtPayload = Record<string, unknown>

const JWKS_TTL_MS = 10 * 60 * 1000
const CLOCK_SKEW_S = 30

@Injectable()
export class McpBearerVerifier {
  private readonly cfg: McpOAuthConfig | null
  private readonly fetchJwks: JwksFetcher
  private cache: { keys: Jwk[]; at: number } | null = null

  // `@Optional()` on both: Nest would otherwise try to resolve `Object` as a token. `fetchJwks`
  // exists so a test can serve its own key set instead of a live realm.
  constructor(
    private readonly accounts: AuthAccountStore,
    @Optional() env: NodeJS.ProcessEnv = process.env,
    @Optional() fetchJwks?: JwksFetcher,
  ) {
    this.cfg = loadMcpOAuthConfig(env)
    const url = `${this.cfg?.issuerUrl}/protocol/openid-connect/certs`
    this.fetchJwks =
      fetchJwks ??
      (async () => {
        const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
        if (!res.ok) throw new Error(`jwks: ${res.status}`)
        return (await res.json()) as { keys: Jwk[] }
      })
  }

  // The realm's signing key for `kid`. Cached; an unknown kid refreshes once (key rotation), and a
  // refresh is not repeated sooner than a minute so a flood of junk tokens cannot hammer the realm.
  private async keyFor(kid: string): Promise<Jwk | undefined> {
    const find = () => this.cache?.keys.find((k) => k.kid === kid && k.kty === 'RSA')
    const fresh = this.cache && Date.now() - this.cache.at < JWKS_TTL_MS
    if (fresh && find()) return find()
    if (this.cache && Date.now() - this.cache.at < 60_000) return undefined
    this.cache = { keys: (await this.fetchJwks()).keys, at: Date.now() }
    return find()
  }

  private async verifyJwt(token: string): Promise<JwtPayload | null> {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const [h, p, sig] = parts
    const header = JSON.parse(Buffer.from(h, 'base64url').toString()) as {
      alg?: string
      kid?: string
    }
    if (header.alg !== 'RS256' || !header.kid) return null
    const jwk = await this.keyFor(header.kid)
    if (!jwk) return null
    const ok = verifySignature(
      'RSA-SHA256',
      Buffer.from(`${h}.${p}`),
      // OSS-DEBT: the JWKS entry is an untyped Record; narrow it to node:crypto's JsonWebKey
      // (validating kty/n/e) instead of the `as never` escape, so a malformed key fails type-check.
      createPublicKey({ key: jwk as never, format: 'jwk' }),
      Buffer.from(sig, 'base64url'),
    )
    if (!ok) return null
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString()) as JwtPayload
    const now = Math.floor(Date.now() / 1000)
    if (payload.iss !== this.cfg?.issuerUrl) return null
    if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_S < now) return null
    if (typeof payload.nbf === 'number' && payload.nbf - CLOCK_SKEW_S > now) return null
    return payload
  }

  enabled(): boolean {
    return this.cfg !== null
  }

  // RFC 9728 protected-resource metadata: where a client finds the authorization server.
  metadata(requestOrigin: string): { resource: string; authorization_servers: string[] } | null {
    if (!this.cfg) return null
    return {
      resource: this.cfg.resourceUrl ?? `${requestOrigin}/api/mcp`,
      authorization_servers: [this.cfg.issuerUrl],
    }
  }

  async identify(authorization: string | undefined): Promise<McpCaller> {
    if (!this.cfg || authorization === undefined) return { kind: 'none' }
    const match = /^Bearer\s+(\S+)$/i.exec(authorization)
    if (!match) return { kind: 'invalid' }
    try {
      const payload = await this.verifyJwt(match[1])
      if (!payload) return { kind: 'invalid' }
      const username = this.usernameOf(payload)
      if (!username) return { kind: 'invalid' }
      const identity = await this.accounts.findSsoIdentity(username)
      return identity ? { kind: 'person', identity } : { kind: 'invalid' }
    } catch {
      // Expired, wrong issuer, bad signature, unknown key, realm unreachable: all the same answer.
      return { kind: 'invalid' }
    }
  }

  private usernameOf(payload: JwtPayload): string | null {
    const cfg = this.cfg as McpOAuthConfig
    let aud: unknown[] = []
    if (Array.isArray(payload.aud)) aud = payload.aud
    else if (payload.aud) aud = [payload.aud]
    const known = (id: unknown) => typeof id === 'string' && cfg.clientIds.includes(id)
    if (!known(payload.azp) && !aud.some(known)) return null
    if (payload.email_verified === false) return null
    // Same preference as the web login: the verified email, `preferred_username` only as a fallback.
    const email = typeof payload.email === 'string' ? payload.email : ''
    const fallback =
      typeof payload.preferred_username === 'string' ? payload.preferred_username : ''
    return email || fallback || null
  }
}
