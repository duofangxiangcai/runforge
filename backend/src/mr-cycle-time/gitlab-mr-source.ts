import { GitLabHttpClient, type GitLabTokenKind } from '../core/gitlab/gitlab-http-client'
import type { RawMr } from './mr-cycle-time'

// The live GitLab read behind KPI #8 (average MR cycle-time). Read-only: lists the configured group's
// merged merge-requests in the window. The `scope` decides visibility against the supplied token:
// `all` (Admin's .env PAT — the whole group) or `assigned_to_me` (a developer's /settings PAT — only
// the MRs assigned to them). It is never a writer. `fetch` is injected so the service/tests can fake it.

type Fetch = typeof fetch

interface GlMr {
  created_at?: string
  merged_at?: string | null
}

const MAX_PAGES = 20 // backstop so a misconfigured window can't page forever

export async function readMergedMrs(
  f: Fetch,
  baseUrl: string,
  token: string,
  group: string,
  scope: 'all' | 'assigned_to_me',
  sinceIso: string,
  tokenKind: GitLabTokenKind = 'private',
): Promise<RawMr[]> {
  const gl = new GitLabHttpClient({
    baseUrl,
    token,
    tokenKind,
    fetchFn: (url, init) => f(url, init),
    maxPages: MAX_PAGES,
  })
  const batch = await gl.paginate<GlMr>(`/groups/${encodeURIComponent(group)}/merge_requests`, {
    scope,
    state: 'merged',
    updated_after: sinceIso,
    order_by: 'updated_at',
    sort: 'desc',
  })
  return batch.map((m) => ({ createdAt: m.created_at ?? '', mergedAt: m.merged_at ?? null }))
}
