import { aiContributionTrailerValue } from '../core/gitlab/ai-contribution-rule'
import {
  GitLabHttpClient,
  GitLabHttpError,
  type GitLabTokenKind,
} from '../core/gitlab/gitlab-http-client'
import { readFailed, readOk, type ReadOutcome } from '../core/read-outcome'
import type { RawTagCommit } from './commit-tag'

// The live GitLab read behind KPI #2 ("Commits with mandatory tag"). Read-only: it enumerates the
// projects of the configured group, lists each project's default-branch commits in the window, and
// classifies every commit by whether its message carries a valid `AI-Contribution` trailer — the same
// verdict the server-side push rule enforces (single source of truth: `ai-contribution-rule.ts`).
//
// The token determines visibility: the service calls this with the Admin's `.env` PAT (sees the whole
// group) or a developer's own `/settings` PAT (sees only the projects they can read). It is never a
// writer. `fetch` is injected so the service/tests can fake the network.

type Fetch = typeof fetch

interface GlProject {
  id: number
}

interface GlCommit {
  id?: string
  message?: string
  title?: string
  author_email?: string
  author_name?: string
}

function clientFor(
  f: Fetch,
  baseUrl: string,
  token: string,
  tokenKind: GitLabTokenKind,
): GitLabHttpClient {
  return new GitLabHttpClient({
    baseUrl,
    token,
    tokenKind,
    fetchFn: (url, init) => f(url, init),
    maxPages: MAX_PAGES,
  })
}

const MAX_PAGES = 20 // backstop so a misconfigured window can't page forever

// One project's commit list, as an outcome rather than as "an array, or nothing". `no-repository`
// is GitLab's answer for a project with no repository or no default branch: a real zero. Everything
// else is `unreadable`, and the caller must not fold it into the denominator. A `GitLabHttpError`
// carries the status, so a 404 (real empty) is told apart from 401/403/5xx/a non-list body.
async function readProjectCommits(
  gl: GitLabHttpClient,
  projectId: number,
  sinceIso: string,
): Promise<ReadOutcome<GlCommit[], 'unreadable'>> {
  try {
    return readOk(
      await gl.paginate<GlCommit>(`/projects/${projectId}/repository/commits`, {
        since: sinceIso,
      }),
    )
  } catch (e) {
    if (e instanceof GitLabHttpError && e.status === 404 && e.method === 'GET') return readOk([])
    return readFailed('unreadable')
  }
}

/**
 * What the group read produced, and what it could not read.
 *
 * `skipped` is not diagnostics. `commits` is the DENOMINATOR of KPI #2, and a project whose commit
 * list was rejected contributes nothing to it — exactly like a project that genuinely has no
 * commits in the window. Returning the array alone made those two the same value, so a revoked
 * token or a GitLab outage rendered as a tag rate computed over the projects that still answered.
 * The same distinction `Residual.known` and `VerifiedIds.reported` exist for, one module over.
 */
export interface CommitTagRead {
  commits: RawTagCommit[]
  // The ids of the projects whose commit list could not be read. Empty means every project in the
  // group answered, so `commits` really is the whole window.
  skipped: readonly number[]
}

// Read every default-branch commit in the group since `sinceIso`, reduced to (author, tagged). Commits
// are de-duplicated by id (defensive — a commit can appear once per project it lives in).
export async function readCommitTags(
  f: Fetch,
  baseUrl: string,
  token: string,
  group: string,
  sinceIso: string,
  tokenKind: GitLabTokenKind = 'private',
): Promise<CommitTagRead> {
  const gl = clientFor(f, baseUrl, token, tokenKind)
  const projects = await gl.paginate<GlProject>(`/groups/${encodeURIComponent(group)}/projects`, {
    include_subgroups: true,
    archived: false,
    simple: true,
  })
  const seen = new Set<string>()
  const out: RawTagCommit[] = []
  const skipped: number[] = []
  for (const p of projects) {
    // Per-project, tolerant: an empty repo (no default branch) answers /repository/commits with 404,
    // which is a real "no commits" and enters the denominator as zero. Anything else — 401/403 on a
    // project the token cannot read, a 5xx, a proxy answering HTML with a 200 — is a failed read,
    // and it leaves the project in `skipped` instead of contributing an indistinguishable zero. The
    // group enumeration above stays strict: a bad group/token/outage there is fundamental and still
    // throws.
    const read = await readProjectCommits(gl, p.id, sinceIso)
    if (!read.ok) {
      skipped.push(p.id)
      continue
    }
    for (const c of read.value) {
      if (c.id) {
        if (seen.has(c.id)) continue
        seen.add(c.id)
      }
      const contribution = aiContributionTrailerValue(c.message ?? c.title ?? '')
      out.push({
        authorEmail: c.author_email ?? '',
        authorName: c.author_name ?? '',
        tagged: contribution !== undefined,
        contribution,
      })
    }
  }
  return { commits: out, skipped }
}
