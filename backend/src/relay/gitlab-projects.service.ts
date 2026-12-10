import { Injectable } from '@nestjs/common'
import { resolveGitLabBaseUrl } from '../core/gitlab/gitlab-base-url'
import type { IntegrationSettings } from '../core/settings/integration-settings'
import { GitLabHttpClient, type GitLabQuery } from '../core/gitlab/gitlab-http-client'

type Fetch = typeof fetch

// Same order of magnitude as the other GitLab readers in this repo (`gitlab-config.source.ts`): a
// GitLab that accepts the connection and then says nothing must not hang a request forever.
const GITLAB_PROJECTS_API_MS = 10_000

// How long one query's answer is reused. The picker fires a request per keystroke, so without this
// every letter typed in every open dialog is a group read. A minute is short enough that a project
// created just now shows up while the author is still filling the form.
export const PROJECT_CACHE_MS = 60_000

// One page is what a picker shows; the search box is how you reach the rest.
const PAGE_SIZE = 20

export interface GitLabProjectsConfig {
  baseUrl: string
  token: string
  // Empty = this deployment did not scope the picker to a group.
  group: string
  apiMs: number
  // The projects this deployment works in (`WORKFLOW_REPOS`), offered even when they sit outside
  // `group`: the group search alone could never find them, so a ticket for one could not be filed.
  scopeRepos?: readonly string[]
}

// One project as the picker needs it. `path` is the value that gets stored in the ticket and later
// substituted into HARNESS_REPO_URL_TEMPLATE — never the display name.
export interface RepoOption {
  path: string
  name: string
}

export interface RepoSearchResult {
  // False = no GitLab configured here. The form then falls back to a plain text box rather than
  // showing an empty dropdown that looks like "your group has no projects".
  configured: boolean
  projects: RepoOption[]
}

// The shared read credential (`GITLAB_BASE_URL` / `GITLAB_TOKEN` / `GITLAB_GROUP`), not a new pair:
// this reads the same projects the KPI and coverage readers already read.
export function readGitLabProjectsConfig(env: NodeJS.ProcessEnv): GitLabProjectsConfig | null {
  const baseUrl = resolveGitLabBaseUrl(env)
  const token = env.GITLAB_TOKEN
  if (!baseUrl || !token) return null
  const scopeRepos = (env.WORKFLOW_REPOS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  return {
    baseUrl,
    token,
    group: env.GITLAB_GROUP ?? '',
    apiMs: GITLAB_PROJECTS_API_MS,
    scopeRepos,
  }
}

// Feeds the ticket form's repository picker. Read-only, and deliberately NOT per-user: which
// projects exist is not the acting user's ERPNext business, and the deployment's read token is the
// only credential this backend has for GitLab.
@Injectable()
export class GitLabProjectsService {
  private readonly cache = new Map<string, { at: number; result: RepoSearchResult }>()

  constructor(
    private readonly settings: IntegrationSettings,
    private readonly f: Fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    // A saved token, group or scope must not be answered from the old list: any settings change
    // empties the cache (a change is rare, and a cold picker costs one GitLab call).
    settings.onChange(() => this.cache.clear())
  }

  async search(q: string): Promise<RepoSearchResult> {
    // Read per call: the credential, the group and the scope follow the integration settings.
    const cfg = readGitLabProjectsConfig(this.settings.env())
    if (!cfg) return { configured: false, projects: [] }

    const query = q.trim()
    const key = query
    // A search that straddles a save must not store the old configuration's list.
    const version = this.settings.version
    const cached = this.cache.get(key)
    if (cached && this.now() - cached.at < PROJECT_CACHE_MS) return cached.result

    const params: GitLabQuery = {
      search: query,
      per_page: PAGE_SIZE,
      simple: true,
      order_by: 'last_activity_at',
    }
    // A group scopes the picker; without one the token's own projects are the honest answer. The
    // group endpoint 404s when the group is empty, and a 404 here would read as an outage.
    const docs = cfg.group
      ? await this.json<{ path_with_namespace?: string; name_with_namespace?: string }[]>(
          cfg,
          `/groups/${encodeURIComponent(cfg.group)}/projects`,
          { include_subgroups: true, ...params },
        )
      : await this.json<{ path_with_namespace?: string; name_with_namespace?: string }[]>(
          cfg,
          '/projects',
          { membership: true, ...params },
        )
    const found = (docs ?? [])
      .map((d) => ({ path: d.path_with_namespace ?? '', name: d.name_with_namespace ?? '' }))
      .filter((p) => p.path !== '')
    const known = new Set(found.map((p) => p.path.toLowerCase()))
    const scoped = (cfg.scopeRepos ?? [])
      .filter((path) => path.toLowerCase().includes(query.toLowerCase()))
      .filter((path) => !known.has(path.toLowerCase()))
      .map((path) => ({ path, name: path }))
    const result: RepoSearchResult = { configured: true, projects: [...scoped, ...found] }
    if (this.settings.version === version) this.remember(key, result)
    return result
  }

  // Keyed by the raw query, so every distinct string typed into any picker becomes an entry. Expired
  // entries are dropped on each write, which bounds the map to the queries of the last minute.
  // ponytail: O(n) sweep per cache miss; an LRU cap if a minute of queries ever gets large.
  private remember(key: string, result: RepoSearchResult): void {
    const at = this.now()
    for (const [k, v] of this.cache) {
      if (at - v.at >= PROJECT_CACHE_MS) this.cache.delete(k)
    }
    this.cache.set(key, { at, result })
  }

  // One page on purpose (the picker shows PAGE_SIZE and the search box reaches the rest).
  private async json<T>(cfg: GitLabProjectsConfig, path: string, query: GitLabQuery): Promise<T> {
    const gl = new GitLabHttpClient({
      baseUrl: cfg.baseUrl,
      token: cfg.token,
      fetchFn: (url, init) => this.f(url, { ...init, signal: AbortSignal.timeout(cfg.apiMs) }),
    })
    try {
      return await gl.get<T>(path, query)
    } catch (err) {
      // Redacted at the layer that owns the token rather than at each caller: this message goes to
      // a log and to a browser, and nothing downstream knows what to strip.
      throw new Error(redact((err as Error).message, cfg.token))
    }
  }
}

function redact(message: string, token: string): string {
  return message.split(token).join('***')
}
