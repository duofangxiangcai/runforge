import { BadGatewayException, ServiceUnavailableException } from '@nestjs/common'
import {
  GitLabHttpClient,
  GitLabHttpError,
  type GitLabFetch,
} from '../core/gitlab/gitlab-http-client'
import { frappeRateLimiter, throughLimiter } from '../core/connectors/frappe-rate-limit'
import type { RateLimiter } from '../core/connectors/rate-limiter'
import type { ConnectorId } from '../connector-credentials/connector-access.service'
import type { IntegrationSettings } from '../core/settings/integration-settings'
import {
  CATALOGUE,
  SETTING_KEYS,
  isSettingKey,
  type SettingKey,
} from '../core/settings/integration-settings.catalogue'
import {
  parseErpNextKbConfig,
  type ErpNextKbConfig,
} from '../core/kb/erpnext-article-source-reader'
import { stripTrailingSlashes } from '../core/util/trailing-slash'

export interface TestResult {
  key: SettingKey
  label?: string
  ok: boolean
  account?: string
  scopes?: string[]
  error?: string
}
export type OAuthProbeReason = 'client-rejected' | 'unreachable' | 'not-configured'
/** One per connector: does the provider accept the OAuth client, and which redirect URI it needs. */
export interface OAuthTestResult {
  ok: boolean
  reason?: OAuthProbeReason
  redirectUri?: string
}
export interface LookupItem {
  path: string
  name: string
}
export type LookupKind = 'groups' | 'projects' | 'branches'

// Checks a connector's OAuth client against the provider's token endpoint (the provider side lives
// in connector-credentials and is bound to this token by the module that wires both).
export type OAuthClientProbe = (
  connector: ConnectorId,
) => Promise<{ ok: boolean; reason?: OAuthProbeReason }>
export const OAUTH_CLIENT_PROBE = Symbol('OAUTH_CLIENT_PROBE')

const TIMEOUT_MS = 10_000
const PER_PAGE = 100
const OAUTH_CLIENT_ID: Record<ConnectorId, SettingKey> = {
  gitlab: 'GITLAB_OAUTH_CLIENT_ID',
  erpnext: 'ERPNEXT_OAUTH_CLIENT_ID',
}

// Advisory connection checks. They only read, and no error string ever carries a token: GitLab and
// Frappe answers are cut to their message and any echo of the credential is masked.
export class ConnectionTester {
  constructor(
    private readonly settings: IntegrationSettings,
    private readonly fetchFn: GitLabFetch = fetch,
    private readonly oauthProbe?: OAuthClientProbe,
    private readonly redirectUri: (connector: ConnectorId) => string | undefined = () => undefined,
    // The ERPNext probes count against the same per-site limit as every other ERPNext request.
    private readonly erpnextLimiter: (baseUrl: string) => RateLimiter = frappeRateLimiter,
  ) {}

  async test(group: ConnectorId): Promise<{ results: TestResult[]; oauth?: OAuthTestResult }> {
    const [tokens, oauth] = await Promise.all([
      group === 'gitlab' ? this.testGitLab() : this.testErpNext(),
      this.testOAuthClient(group),
    ])
    const results = tokens.map((r) => ({ ...r, label: r.label ?? CATALOGUE[r.key].label }))
    return oauth ? { results, oauth } : { results }
  }

  // Only when a probe is wired. A probe that throws counts as unreachable; no provider body is
  // ever passed on.
  private async testOAuthClient(group: ConnectorId): Promise<OAuthTestResult | undefined> {
    if (!this.oauthProbe) return undefined
    const redirectUri = this.redirectUri(group)
    const at = redirectUri ? { redirectUri } : {}
    if (!this.settings.get(OAUTH_CLIENT_ID[group]))
      return { ok: false, reason: 'not-configured', ...at }
    const r = await this.oauthProbe(group).catch(
      (): { ok: boolean; reason?: OAuthProbeReason } => ({ ok: false, reason: 'unreachable' }),
    )
    return { ok: r.ok, ...(r.ok || !r.reason ? {} : { reason: r.reason }), ...at }
  }

  async lookup(kind: LookupKind, search: string, project?: string): Promise<LookupItem[]> {
    const token = this.settings.get('GITLAB_TOKEN')
    const client = token ? this.gitlab(token) : undefined
    if (!token || !client)
      throw new ServiceUnavailableException('GITLAB_TOKEN and GITLAB_BASE_URL are not set')
    try {
      return await this.lookupWith(client, kind, search, project)
    } catch (e) {
      // A 502 with GitLab's status and message only, masked as in testGitLab.
      const msg = e instanceof GitLabHttpError ? `${e.status}: ${e.detail}` : 'request failed'
      throw new BadGatewayException(`GitLab lookup failed: ${msg.split(token).join('***')}`)
    }
  }

  private async lookupWith(
    client: GitLabHttpClient,
    kind: LookupKind,
    search: string,
    project?: string,
  ): Promise<LookupItem[]> {
    if (kind === 'branches') {
      const rows = await client.get<{ name: string }[]>(
        `/projects/${encodeURIComponent(project ?? '')}/repository/branches`,
        { search, per_page: PER_PAGE },
      )
      return rows.map((r) => ({ path: r.name, name: r.name }))
    }
    if (kind === 'groups') {
      const rows = await client.get<{ full_path: string; name: string }[]>('/groups', {
        search,
        min_access_level: 10,
        per_page: PER_PAGE,
      })
      return rows.map((r) => ({ path: r.full_path, name: r.name }))
    }
    const rows = await client.get<{ path_with_namespace: string; name: string }[]>('/projects', {
      search,
      membership: true,
      simple: true,
      per_page: PER_PAGE,
    })
    return rows.map((r) => ({ path: r.path_with_namespace, name: r.name }))
  }

  private gitlab(token: string, baseUrl = this.settings.get('GITLAB_BASE_URL')) {
    return baseUrl ? new GitLabHttpClient({ baseUrl, token, fetchFn: this.fetchFn }) : undefined
  }

  // Each token is presented only at its own host (its catalogue `boundBy`): the wiki tokens at
  // KB_WIKI_BASE_URL, the rest at the GitLab base URL their consumers resolve.
  private async testGitLab(): Promise<TestResult[]> {
    const keys = SETTING_KEYS.filter(
      (k) => CATALOGUE[k].group === 'gitlab' && k.endsWith('_TOKEN') && this.settings.get(k),
    )
    return Promise.all(
      keys.map(async (key): Promise<TestResult> => {
        const token = this.settings.get(key)!
        const host = this.settings.ownHost(key)
        const client = host?.url ? this.gitlab(token, host.url) : undefined
        if (!client)
          return { key, ok: false, error: `${host?.name ?? 'GITLAB_BASE_URL'} is not set` }
        try {
          const user = await client.get<{ username: string }>('/user')
          // A token that is not a personal access token has no /self; that is not a failure.
          const self = await client
            .get<{ scopes: string[] }>('/personal_access_tokens/self')
            .catch(() => undefined)
          return { key, ok: true, account: user.username, ...(self ? { scopes: self.scopes } : {}) }
        } catch (e) {
          const msg = e instanceof GitLabHttpError ? `${e.status}: ${e.detail}` : 'request failed'
          return { key, ok: false, error: msg.split(token).join('***') }
        }
      }),
    )
  }

  // The KB source always, with the pair its reader would read with; the global key once either half
  // of it is set.
  private async testErpNext(): Promise<TestResult[]> {
    const kb = this.testErpNextKb()
    const apiKey = this.settings.get('ERPNEXT_API_KEY')
    const secret = this.settings.get('ERPNEXT_API_SECRET')
    if (!apiKey && !secret) return [await kb]
    const base = this.settings.get('ERPNEXT_BASE_URL')
    const global =
      apiKey && secret && base
        ? this.probeErpNext('ERPNEXT_API_KEY', apiKey, secret, base)
        : Promise.resolve<TestResult>({
            key: 'ERPNEXT_API_KEY',
            ok: false,
            error: 'ERPNEXT_API_KEY, ERPNEXT_API_SECRET and ERPNEXT_BASE_URL must all be set',
          })
    return Promise.all([kb, global])
  }

  private async testErpNextKb(): Promise<TestResult> {
    const key = 'KB_ERPNEXT_API_KEY' as const
    let config: ErpNextKbConfig | null
    try {
      config = parseErpNextKbConfig((k) => (isSettingKey(k) ? this.settings.get(k) : undefined))
    } catch (e) {
      return { key, ok: false, error: e instanceof Error ? e.message : 'invalid KB settings' }
    }
    if (!config) {
      return {
        key,
        ok: false,
        error:
          'Set KB_ERPNEXT_API_KEY and KB_ERPNEXT_API_SECRET, or set KB_ERPNEXT_BASE_URL to the ' +
          'host of ERPNEXT_BASE_URL to read with the global ERPNext key',
      }
    }
    const result = await this.probeErpNext(key, config.apiKey, config.apiSecret, config.baseUrl)
    const usesGlobal = config.apiKey !== this.settings.get(key)
    return usesGlobal
      ? { ...result, label: `${CATALOGUE[key].label} (using the global ERPNext key)` }
      : result
  }

  private async probeErpNext(
    key: 'KB_ERPNEXT_API_KEY' | 'ERPNEXT_API_KEY',
    apiKey: string,
    secret: string,
    base: string,
  ): Promise<TestResult> {
    const site = stripTrailingSlashes(base)
    try {
      const res = await throughLimiter(this.erpnextLimiter(site), () =>
        this.fetchFn(`${site}/api/method/frappe.auth.get_logged_user`, {
          redirect: 'manual',
          headers: { Authorization: `token ${apiKey}:${secret}` },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        }),
      )
      const body = (await res.json().catch(() => ({}))) as { message?: unknown; exc_type?: unknown }
      if (res.ok) return { key, ok: true, account: accountOf(body.message) }
      const detail = typeof body.exc_type === 'string' ? body.exc_type : ''
      return { key, ok: false, error: `${res.status}${detail ? `: ${detail}` : ''}` }
    } catch {
      return { key, ok: false, error: 'request failed' }
    }
  }
}

// ERPNext answers `get_logged_user` with the user name in `message`; anything else names nobody.
function accountOf(message: unknown): string {
  return typeof message === 'string' || typeof message === 'number' ? String(message) : ''
}
