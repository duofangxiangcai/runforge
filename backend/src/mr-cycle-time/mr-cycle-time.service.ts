import { createHash } from 'node:crypto'
import { ReadCache } from '../core/connectors/read-cache'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import type { Identity } from '../core/governance/identity'
import { KPI_CATALOGUE } from './kpi/kpi-compute'
import { mrCycleTimeView, type MrCycleTimeView, type RawMr } from './mr-cycle-time'
import { readMergedMrs } from './gitlab-mr-source'

// Config for KPI #8 (average MR cycle-time). `adminToken` is the shared read-only PAT from `.env`
// (GITLAB_TOKEN) used for the Admin/whole-group view; `sinceDays` is the trailing window; `kw` selects
// the per-week target. Absent base URL/group means the source isn't configured (the BFF 503s).
export interface MrCycleTimeConfig {
  gitlabBaseUrl: string
  group: string
  adminToken: string
  sinceDays: number
  kw: number
}
export const MR_CYCLE_TIME_CONFIG = Symbol('MR_CYCLE_TIME_CONFIG')

// A short serve-time cache so repeated dashboard loads don't re-enumerate on every request. Keyed by
// scope (`org` for Admin, `self:<user>` for a developer); entries expire after this TTL.
const CACHE_TTL_MS = 60_000

// The KPI #8 brain: a live, role/identity-aware **average** MR cycle-time. Admin reads the whole group
// with the `.env` PAT (`scope=all`); a developer reads the MRs assigned to them (`scope=assigned_to_me`)
// with the token they configured in /settings, and sees only their own average. The PAT is resolved
// server-side only — never logged or returned. Read-only.
export class MrCycleTimeService {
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
    private readonly config: MrCycleTimeConfig,
    private readonly f: typeof fetch = fetch,
  ) {}

  private sinceIso(nowMs: number): string {
    return new Date(nowMs - this.config.sinceDays * 86_400_000).toISOString()
  }

  // KPI #8's per-week target from the shared catalogue (no duplication of the targets table).
  private target(): number | null {
    const def = KPI_CATALOGUE.find((k) => k.id === 'mr_cycle_time')
    return def?.targets[String(this.config.kw)] ?? null
  }

  // The role-aware view. Returns null when the source isn't configured at all (the BFF maps that to a
  // 503) — distinct from a developer who simply hasn't set a token (a normal empty self view).
  async viewFor(identity: Identity, nowMs: number = Date.now()): Promise<MrCycleTimeView | null> {
    if (!this.config.gitlabBaseUrl || !this.config.group) return null
    const isAdmin = identity.role === ADMIN_ROLE
    const cacheKey = isAdmin ? 'org' : `self:${identity.username}`
    // Captured once: a read that straddles a save stores into the cache it read from, which the
    // save has already discarded.
    const cache = this.cacheNow()
    const hit = cache.get(cacheKey, nowMs)
    if (hit.hit) return hit.value as MrCycleTimeView

    const sinceIso = this.sinceIso(nowMs)
    const sinceMs = Date.parse(sinceIso)
    const asOf = new Date(nowMs).toISOString()
    const target = this.target()
    // The empty "no MRs — set a token" self view: never an error; the card nudges /settings.
    const emptySelf = (): MrCycleTimeView => mrCycleTimeView([], false, asOf, target, sinceMs)

    let view: MrCycleTimeView
    if (isAdmin) {
      if (!this.config.adminToken) return null
      let mrs: RawMr[]
      try {
        mrs = await readMergedMrs(
          this.f,
          this.config.gitlabBaseUrl,
          this.config.adminToken,
          this.config.group,
          'all',
          sinceIso,
        )
      } catch {
        // The org read failed (group misconfigured, token rejected, GitLab unreachable). Surface as the
        // "source unavailable" 503 the BFF renders — not a 500. Not cached, so the next request retries.
        return null
      }
      view = mrCycleTimeView(mrs, true, asOf, target, sinceMs)
    } else {
      const token = await this.connectors.gitlabToken(identity.username)
      if (!token) return emptySelf()
      let mrs: RawMr[]
      try {
        mrs = await readMergedMrs(
          this.f,
          this.config.gitlabBaseUrl,
          token.value,
          this.config.group,
          'assigned_to_me',
          sinceIso,
          token.kind,
        )
      } catch {
        // Their own PAT was rejected (revoked/expired/insufficient scope). Degrade to the empty self
        // view rather than erroring their dashboard. Not cached, so it retries.
        return emptySelf()
      }
      view = mrCycleTimeView(mrs, false, asOf, target, sinceMs)
    }
    cache.set(cacheKey, view, nowMs)
    return view
  }
}
