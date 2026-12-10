import { createHash } from 'node:crypto'
import { ReadCache } from '../core/connectors/read-cache'
import { GitLabHttpClient } from '../core/gitlab/gitlab-http-client'
import { KPI_CATALOGUE } from './kpi/kpi-compute'
import type { MrCycleTimeConfig } from './mr-cycle-time.service'

// Live source for KPI #11 (time-to-commit). The design's proxy is the **first-commit-on-branch → merge**
// lead time of merged MRs (days), reported as the median across the window. Read-only: lists the group's
// merged MRs, then for each reads its commits and takes the earliest authored date. Org-scoped with the
// shared `.env` admin PAT. Short-cached so repeated dashboard loads don't re-enumerate. Returns null when
// unconfigured / unreachable / no merged MRs — the overlay then leaves the fixture cell standing.

type Fetch = typeof fetch
const CACHE_TTL_MS = 60_000
const CACHE_KEY = 'median'
const PER_PAGE = 100
const MAX_PAGES = 20

interface GlMr {
  iid: number
  project_id: number
  merged_at?: string | null
}
interface GlCommit {
  authored_date?: string
  created_at?: string
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  const m = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
  return Math.round(m * 10) / 10
}

export class LeadTimeService {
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
    private readonly config: MrCycleTimeConfig,
    private readonly f: Fetch = fetch,
  ) {}

  private client(): GitLabHttpClient {
    return new GitLabHttpClient({
      baseUrl: this.config.gitlabBaseUrl,
      token: this.config.adminToken,
      fetchFn: (url, init) => this.f(url, init),
      maxPages: MAX_PAGES,
    })
  }

  // KPI #11's per-week target from the shared catalogue (no duplication of the targets table).
  target(): number | null {
    const def = KPI_CATALOGUE.find((k) => k.id === 'time_to_commit')
    return def?.targets[String(this.config.kw)] ?? null
  }

  // Median first-commit→merge lead time (days) over the window's merged MRs, or null when unconfigured /
  // unreachable / no merged MRs (→ the overlay leaves the fixture cell in place).
  async medianLeadDays(nowMs: number = Date.now()): Promise<number | null> {
    if (!this.config.gitlabBaseUrl || !this.config.group || !this.config.adminToken) return null
    // Captured once: a read that straddles a save stores into the cache it read from, which the
    // save has already discarded.
    const cache = this.cacheNow()
    const hit = cache.get(CACHE_KEY, nowMs)
    if (hit.hit) return hit.value as number | null
    const sinceIso = new Date(nowMs - this.config.sinceDays * 86_400_000).toISOString()
    try {
      const gl = this.client()
      const mrs = await this.listMergedMrs(gl, sinceIso)
      const leads: number[] = []
      for (const mr of mrs) {
        if (!mr.merged_at) continue
        const commits = await gl.get<GlCommit[]>(
          `/projects/${mr.project_id}/merge_requests/${mr.iid}/commits`,
          { per_page: PER_PAGE },
        )
        const earliest = commits
          .map((c) => Date.parse(c.authored_date ?? c.created_at ?? ''))
          .filter((n) => Number.isFinite(n))
          .reduce((min, n) => Math.min(min, n), Number.POSITIVE_INFINITY)
        if (!Number.isFinite(earliest)) continue
        const days = (Date.parse(mr.merged_at) - earliest) / 86_400_000
        if (Number.isFinite(days) && days >= 0) leads.push(Math.round(days * 10) / 10)
      }
      const value = median(leads)
      cache.set(CACHE_KEY, value, nowMs)
      return value
    } catch {
      return null
    }
  }

  private async listMergedMrs(gl: GitLabHttpClient, sinceIso: string): Promise<GlMr[]> {
    return gl.paginate<GlMr>(`/groups/${encodeURIComponent(this.config.group)}/merge_requests`, {
      scope: 'all',
      state: 'merged',
      updated_after: sinceIso,
      order_by: 'updated_at',
      sort: 'desc',
    })
  }
}
