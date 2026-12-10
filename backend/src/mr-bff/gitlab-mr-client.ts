import {
  ConnectorAccess,
  type GitLabToken,
} from '../connector-credentials/connector-access.service'
import type { Identity } from '../core/governance/identity'
import { GitLabHttpClient, type GitLabQuery } from '../core/gitlab/gitlab-http-client'
import { mapDetail, mapSummary } from './gitlab-mr.map'
import type { GitLabChange, GitLabMrJson, GitLabNote } from './gitlab-mr.map'
import type { MrDetail, MrSummary } from './mr-contract'

// DI token for the configured GitLab base URL: a `() => string` getter bound in mr-bff.module over the integration settings.
export const GITLAB_BASE_URL = Symbol('GITLAB_BASE_URL')

// A read-mostly GitLab v4 client bound to ONE user's token (a PAT or an OAuth access token). Reads
// the acting user's own open MRs + detail; the single write is one note (the bounded `mr.comment`).
// The token is never logged or thrown.
export class GitLabMrClient {
  private readonly http: GitLabHttpClient

  constructor(baseUrl: string, token: GitLabToken, f: typeof fetch = fetch) {
    this.http = new GitLabHttpClient({
      baseUrl,
      token: token.value,
      tokenKind: token.kind,
      fetchFn: (url, init) => f(url, init),
    })
  }

  // The acting user's open MRs they need to act on: authored by them, assigned to them, or with their
  // review requested. GitLab has no single scope for all three, so union the queries and dedupe by
  // project!iid (the global endpoint has no cross-project id in this slice). Every page of each
  // query is read, so a user with more than one page of open MRs sees all of them.
  async listMine(): Promise<MrSummary[]> {
    const me = await this.http.get<{ id?: number } | null>('/user')
    const queries: GitLabQuery[] = [
      { scope: 'created_by_me', state: 'opened' },
      { scope: 'assigned_to_me', state: 'opened' },
    ]
    if (me?.id) queries.push({ reviewer_id: me.id, state: 'opened' })
    const lists = await Promise.all(
      queries.map((q) => this.http.paginate<GitLabMrJson>('/merge_requests', q)),
    )
    const byKey = new Map<string, GitLabMrJson>()
    for (const mr of lists.flat()) if (mr) byKey.set(`${mr.project_id}!${mr.iid}`, mr)
    return [...byKey.values()].map(mapSummary)
  }

  async detail(project: string, iid: string): Promise<MrDetail> {
    const pid = encodeURIComponent(project)
    const [mr, changesRes, notes] = await Promise.all([
      this.http.get<GitLabMrJson>(`/projects/${pid}/merge_requests/${iid}`),
      this.http.get<{ changes: GitLabChange[] }>(`/projects/${pid}/merge_requests/${iid}/changes`),
      this.http.paginate<GitLabNote>(`/projects/${pid}/merge_requests/${iid}/notes`, {
        sort: 'asc',
      }),
    ])
    return mapDetail(mr, changesRes?.changes ?? [], notes ?? [])
  }

  async comment(project: string, iid: string, body: string): Promise<MrDetail> {
    const pid = encodeURIComponent(project)
    await this.http.post(`/projects/${pid}/merge_requests/${iid}/notes`, { body })
    return this.detail(project, iid)
  }

  // Station 4's `UC-S4-9`/`UC-S4-10` stopgap: the ONE place in this codebase that performs a real
  // GitLab merge, always squashed, always carrying `squashCommitMessage` — the caller's job is to
  // build that string with `upgradedMergeMessage()` (`harness/station4/approval/squash-message.ts`)
  // so the resulting commit actually carries a trailer `readUpgrade()` can read back as `signed`.
  // A merge with no such message (the GitLab-composed default, MR title only) writes NO trailer —
  // see that file's own header for why this call existing is the load-bearing fix, not optional.
  //
  // Runs as the CALLING USER's own PAT (this client's whole reason for being, per the class
  // comment above): GitLab attributes the merge to that account, not to a service identity, which
  // is what lets `admitSignature` treat the reviewer name as a real person rather than a shared
  // credential. `merge_when_pipeline_succeeds` is deliberately not offered here — this is a
  // synchronous "merge now" action, and GitLab's own refusal (pipeline red, unresolved thread, no
  // permission) surfaces through the shared client's error message unchanged; the caller does not re-guess it.
  async merge(project: string, iid: string, squashCommitMessage: string): Promise<MrDetail> {
    const pid = encodeURIComponent(project)
    await this.http.put(`/projects/${pid}/merge_requests/${iid}/merge`, {
      squash: true,
      squash_commit_message: squashCommitMessage,
    })
    return this.detail(project, iid)
  }
}

// Builds a GitLabMrClient bound to the *acting user's* token (resolved server-side). No base URL or no
// usable credential -> null, which the BFF turns into the empty "configure GitLab in Settings" state.
export class GitLabMrClientFactory {
  constructor(
    private readonly access: ConnectorAccess,
    private readonly baseUrl: () => string,
    private readonly f: typeof fetch = fetch,
  ) {}

  async forIdentity(identity: Identity): Promise<GitLabMrClient | null> {
    const baseUrl = this.baseUrl()
    if (!baseUrl) return null
    const token = await this.access.gitlabToken(identity.username)
    return token ? new GitLabMrClient(baseUrl, token, this.f) : null
  }
}
