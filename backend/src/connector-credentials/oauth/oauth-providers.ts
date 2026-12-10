import { loadOidcConfig } from '../../auth/oidc/oidc.config'
import type { IntegrationSettings } from '../../core/settings/integration-settings'
import type { SettingKey } from '../../core/settings/integration-settings.catalogue'
import { stripTrailingSlashes } from '../../core/util/trailing-slash'
import type { ConnectorId, CredentialConnectorId } from '../connector-access.service'

// The fixed order the connect chain walks the connectors in.
export const OAUTH_CONNECTORS: readonly ConnectorId[] = ['gitlab', 'erpnext']

const FRAPPE = '/api/method/frappe.integrations.oauth2'

// Per system: where its OAuth endpoints live (relative to its base URL), the scope the workbench
// asks for, and which settings hold the base URL and the OAuth client.
export const OAUTH_PROVIDERS: Record<
  ConnectorId,
  {
    authorize: string
    token: string
    revoke: string
    scope: string
    keys: { base: SettingKey; clientId: SettingKey; clientSecret: SettingKey }
  }
> = {
  gitlab: {
    authorize: '/oauth/authorize',
    token: '/oauth/token',
    revoke: '/oauth/revoke',
    scope: 'api',
    keys: {
      base: 'GITLAB_BASE_URL',
      clientId: 'GITLAB_OAUTH_CLIENT_ID',
      clientSecret: 'GITLAB_OAUTH_CLIENT_SECRET',
    },
  },
  erpnext: {
    authorize: `${FRAPPE}.authorize`,
    token: `${FRAPPE}.get_token`,
    revoke: `${FRAPPE}.revoke_token`,
    scope: 'all openid',
    keys: {
      base: 'ERPNEXT_BASE_URL',
      clientId: 'ERPNEXT_OAUTH_CLIENT_ID',
      clientSecret: 'ERPNEXT_OAUTH_CLIENT_SECRET',
    },
  },
}

// Every read of OAUTH_PROVIDERS in this file goes through here. `Object.hasOwn`: a plain object
// answers `constructor` or `__proto__` with the inherited member, and a connector id can come from
// a route parameter, whatever its compile-time type says.
function provider(connector: ConnectorId): (typeof OAUTH_PROVIDERS)[ConnectorId] {
  if (!Object.hasOwn(OAUTH_PROVIDERS, connector)) throw new Error(`Unknown connector: ${connector}`)
  return OAUTH_PROVIDERS[connector]
}

export interface OAuthClient {
  base: string
  clientId: string
  clientSecret: string
}

// The connector's OAuth client as configured right now, or null when any of base URL, client id or
// client secret is unset (the connector is then skipped everywhere and its manual token keeps
// working). Read at call time, so a change on the settings page applies to the next flow.
export function oauthClient(
  settings: IntegrationSettings,
  connector: ConnectorId,
): OAuthClient | null {
  const { keys } = provider(connector)
  const base = settings.get(keys.base)
  const clientId = settings.get(keys.clientId)
  const clientSecret = settings.get(keys.clientSecret)
  if (!base || !clientId || !clientSecret) return null
  return { base: stripTrailingSlashes(base), clientId, clientSecret }
}

// The origin of the connector's base URL in effect now (CONNECTOR_ORIGIN): what a credential stored
// now is bound to. Null when the base URL is unset or unreadable.
export function connectorOrigin(
  settings: IntegrationSettings,
  connector: CredentialConnectorId,
): string | null {
  const base = settings.get(connector === 'jira' ? 'JIRA_BASE_URL' : provider(connector).keys.base)
  if (!base || !URL.canParse(base)) return null
  return new URL(base).origin
}

// What a 400 or 401 from a token endpoint means, read from the OAuth error body (RFC 6749 §5.2; both
// Doorkeeper and Frappe/oauthlib send `error`): the grant was refused, or the client itself was
// rejected (a wrong or rotated client secret). Without a readable code a 401 counts as the client
// and a 400 as the grant. Frappe answers every OAuth error with 401, so the body decides first.
export async function oauthErrorKind(res: Response): Promise<'refused' | 'client-rejected'> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null
  if (body?.error === 'invalid_grant') return 'refused'
  if (body?.error === 'invalid_client' || body?.error === 'unauthorized_client') {
    return 'client-rejected'
  }
  return res.status === 401 ? 'client-rejected' : 'refused'
}

// What a probe of a connector's OAuth client found (admin Test connection, and the chain before it
// sends anyone to the system). `redirectUri` is the callback the system has to have registered.
export interface OAuthClientProbe {
  ok: boolean
  reason?: 'client-rejected' | 'unreachable' | 'not-configured'
  redirectUri?: string
}

const PROBE_CODE = 'workbench-oauth-client-probe'

// Posts the token endpoint an authorization-code exchange with a code that cannot exist. A system
// that accepts the client answers invalid_grant (the code); one that does not answers
// invalid_client or unauthorized_client. A network error, a timeout or a 5xx is `unreachable`. No
// code is ever redeemed and nothing is stored. A mismatched redirect URI cannot be detected this
// way: GitLab authenticates the person before it checks it.
export async function probeOAuthClient(
  client: OAuthClient | null,
  connector: ConnectorId,
  redirectUri: string | null,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 3_000,
): Promise<OAuthClientProbe> {
  const uri = redirectUri ? { redirectUri } : {}
  if (!client || !redirectUri) return { ok: false, reason: 'not-configured', ...uri }
  let res: Response
  try {
    res = await fetchFn(`${client.base}${provider(connector).token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        grant_type: 'authorization_code',
        code: PROBE_CODE,
        redirect_uri: redirectUri,
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    return { ok: false, reason: 'unreachable', ...uri }
  }
  if (res.status === 400 || res.status === 401) {
    return (await oauthErrorKind(res)) === 'refused'
      ? { ok: true, ...uri }
      : { ok: false, reason: 'client-rejected', ...uri }
  }
  res.body?.cancel().catch(() => undefined)
  // Frappe answers an unknown client_id with 403 PermissionError ("No permission for OAuth Client":
  // its get_doc on the missing OAuth Client runs as Guest), so a 403 is the client, not the network.
  if (res.status === 403) return { ok: false, reason: 'client-rejected', ...uri }
  return res.ok ? { ok: true, ...uri } : { ok: false, reason: 'unreachable', ...uri }
}

// The callback URL registered at the system, `<origin>/api/connectors/oauth/<connector>/callback`:
// the public origin is the configured OIDC redirect URI's, never the request's Host header (see
// oidc.controller.ts). Null when it is not configured.
export function oauthRedirectUri(env: NodeJS.ProcessEnv, connector: ConnectorId): string | null {
  try {
    const { origin } = new URL(loadOidcConfig(env).redirectUri)
    return `${origin}/api/connectors/oauth/${connector}/callback`
  } catch {
    return null
  }
}

// Who a token belongs to, as the system itself reports it: its user id, its primary email (shown to
// the person on a mismatch, as the account their browser was signed in to) and every email that
// counts as theirs for the identity check.
export interface OAuthAccount {
  id: string
  email: string
  emails: string[]
}

type GetJson = (url: string, accessToken: string) => Promise<unknown>

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const idString = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number' ? String(v) : ''

// GitLab: `/user` gives id and primary email; `/user/emails` adds the secondary emails, of which
// only confirmed ones count. Frappe: the OpenID profile's `email`, never the Frappe user id, which is
// often not an email (`Administrator`, short names).
export async function whoAmI(
  connector: ConnectorId,
  base: string,
  accessToken: string,
  getJson: GetJson,
): Promise<OAuthAccount> {
  if (connector === 'gitlab') {
    const user = (await getJson(`${base}/api/v4/user`, accessToken)) as Record<string, unknown>
    const extra = await getJson(`${base}/api/v4/user/emails`, accessToken)
    const verified = (Array.isArray(extra) ? extra : [])
      .filter((e: Record<string, unknown>) => e?.confirmed_at)
      .map((e: Record<string, unknown>) => str(e.email))
    const email = str(user.email)
    return { id: idString(user.id), email, emails: [email, ...verified].filter(Boolean) }
  }
  const profile = (await getJson(`${base}${FRAPPE}.openid_profile`, accessToken)) as Record<
    string,
    unknown
  >
  const email = str(profile.email)
  return { id: str(profile.sub), email, emails: email ? [email] : [] }
}
