import { createHash } from 'node:crypto'
import { ReadCache } from '../core/connectors/read-cache'
import {
  ConnectorAccess,
  type GitLabToken,
} from '../connector-credentials/connector-access.service'
import { GitLabHttpClient } from '../core/gitlab/gitlab-http-client'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import type { Identity } from '../core/governance/identity'
import { buildSnapshot, commitTagView, type CommitTagView } from './commit-tag'
import { readCommitTags, type CommitTagRead } from './gitlab-commit-source'

// Config for KPI #2. The base URL + group identify the GitLab to read; `adminToken` is the shared
// read-only PAT from `.env` (GITLAB_TOKEN) used for the Admin/org view; `sinceDays` is the trailing
// window. All optional — absent base URL/group means the source isn't configured (the BFF 503s).
export interface CommitTagConfig {
  gitlabBaseUrl: string
  group: string
  adminToken: string
  sinceDays: number
}
export const COMMIT_TAG_CONFIG = Symbol('COMMIT_TAG_CONFIG')

// A short serve-time cache so repeated dashboard loads don't re-enumerate the whole group on every
// request. Keyed by scope (`org` for Admin, `self:<user>` for a developer) since each sees a different
// read; entries expire after `sinceDays`-independent TTL.
const CACHE_TTL_MS = 60_000

// The KPI #2 brain: a live, role/identity-aware "commits with mandatory tag" rate. Admin reads the
// whole group with the `.env` PAT (org aggregate + per-author rows); a developer reads with the token
// they configured in /settings and sees only their own row, matched by their GitLab email. The PAT is
// resolved server-side only — never logged or returned. Read-only.
export class CommitTagService {
  // Data of one GitLab configuration only: the config's getters follow the integration settings, so
  // a page save of any of its keys (base URL, group, token, look-back) starts the cache empty
  // instead of serving the old host's figures until the TTL runs out. Hashed so the token is not
  // held a second time.
  private cache = new ReadCache({ ttlMs: CACHE_TTL_MS })
  private cachedFor = ''

  private cacheNow(): ReadCache {
    const at = createHash('sha256').update(JSON.stringify(this.config)).digest('hex')
    if (at !== this.cachedFor) {
      this.cache = new ReadCache({ ttlMs: CACHE_TTL_MS })
      this.cachedFor = at
    }
    return this.cache
  }

  constructor(
    private readonly connectors: ConnectorAccess,
    private readonly config: CommitTagConfig,
    private readonly f: typeof fetch = fetch,
  ) {}

  private since(nowMs: number): string {
    return new Date(nowMs - this.config.sinceDays * 86_400_000).toISOString()
  }

  // The commit/account email of the GitLab account behind the caller's configured PAT, or null when no
  // base URL, no stored credential, or the lookup fails (then a non-admin simply matches no row).
  private async emailFor(token: GitLabToken): Promise<string | null> {
    try {
      const gl = new GitLabHttpClient({
        baseUrl: this.config.gitlabBaseUrl,
        token: token.value,
        tokenKind: token.kind,
        fetchFn: (url, init) => this.f(url, init),
      })
      const me = await gl.get<{ email?: string; commit_email?: string } | null>('/user')
      return me?.commit_email ?? me?.email ?? null
    } catch {
      return null
    }
  }

  // The role-aware view. Returns null when the source isn't configured at all (the BFF maps that to a
  // 503 "not configured" — distinct from a developer who simply hasn't set a token, which is a normal
  // empty self view). Uses `Date.now()` for the window; the read itself is injected/faked in tests.
  async viewFor(identity: Identity, nowMs: number = Date.now()): Promise<CommitTagView | null> {
    if (!this.config.gitlabBaseUrl || !this.config.group) return null
    const isAdmin = identity.role === ADMIN_ROLE
    const cacheKey = isAdmin ? 'org' : `self:${identity.username}`
    // Captured once: a read that straddles a save stores into the cache it read from, which the
    // save has already discarded.
    const cache = this.cacheNow()
    const hit = cache.get(cacheKey, nowMs)
    if (hit.hit) return hit.value as CommitTagView

    const since = this.since(nowMs)
    const asOf = new Date(nowMs).toISOString()
    // The empty "no match — set a token" self view: what a developer sees when no PAT is configured or
    // their read couldn't be attributed. Never an error; the card nudges them to fix their /settings token.
    const emptySelf = (): CommitTagView =>
      commitTagView({ asOf, org: { tagged: 0, ai: 0, total: 0 }, authors: [] }, false, null)

    let view: CommitTagView
    if (isAdmin) {
      const org = await this.orgView(since, asOf)
      if (!org) return null
      view = org
    } else {
      // A developer: read with *their* /settings PAT, see only their own row. No token configured → an
      // empty self view (the card prompts them to set one), never an error.
      const token = await this.connectors.gitlabToken(identity.username)
      if (!token) return emptySelf()
      const email = await this.emailFor(token)
      let read: CommitTagRead
      try {
        read = await readCommitTags(
          this.f,
          this.config.gitlabBaseUrl,
          token.value,
          this.config.group,
          since,
          token.kind,
        )
      } catch {
        // Their own PAT was rejected (revoked/expired/insufficient scope). Degrade to the empty
        // "no match" self view rather than erroring their whole dashboard. Not cached, so it retries.
        return emptySelf()
      }
      // Partial for the same reason, and answered the same way. `emptySelf()` is the view that says
      // "no match — set a token", which is what a developer whose token stopped opening projects has
      // to be told; a row computed over the projects that still answered would tell them their own
      // tag rate, measured over a subset neither they nor the card can name. Uncached, so it retries.
      if (read.skipped.length > 0) return emptySelf()
      view = commitTagView(buildSnapshot(read.commits, asOf), false, email)
    }
    cache.set(cacheKey, view, nowMs)
    return view
  }

  // The org-wide view an admin sees, or null for "source unavailable" (no admin token, a failed or
  // partial read). Null is never cached, so the next request retries.
  private async orgView(since: string, asOf: string): Promise<CommitTagView | null> {
    if (!this.config.adminToken) return null
    let read: CommitTagRead
    try {
      read = await readCommitTags(
        this.f,
        this.config.gitlabBaseUrl,
        this.config.adminToken,
        this.config.group,
        since,
      )
    } catch {
      // The org read failed (group misconfigured, token rejected, GitLab unreachable). Surface it as
      // the "source unavailable" 503 the BFF already renders — not a 500. The govern envelope still
      // audits the underlying error for ops. Not cached, so the next request retries.
      return null
    }
    // A project the read could not open is not a project with no commits. The org view IS the
    // denominator, so a partial read would render as a tag rate over the projects that happened
    // to answer — indistinguishable from the real one. Same channel as the throw above: the
    // "source unavailable" 503, uncached, retried on the next request.
    if (read.skipped.length > 0) return null
    return commitTagView(buildSnapshot(read.commits, asOf), true, null)
  }
}
