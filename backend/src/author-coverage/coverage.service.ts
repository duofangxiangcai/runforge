import { BadGatewayException, ServiceUnavailableException } from '@nestjs/common'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { GitLabHttpClient } from '../core/gitlab/gitlab-http-client'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import type { Identity } from '../core/governance/identity'
import { errorMessage } from '../core/util/error-message'
import {
  coverageView,
  CoverageSnapshot,
  CoverageSnapshotStore,
  CoverageView,
} from './coverage-snapshot'

// Config for the coverage feature: the GitLab base URL (to resolve a caller's identity from their PAT)
// and the batch trigger on the Docker host (refresh fetches a fresh snapshot from it). All optional —
// absent base URL just means we can't match a non-admin to a row; absent trigger disables refresh.
export interface CoverageConfig {
  gitlabBaseUrl: string
  triggerUrl: string
  triggerToken: string
}
export const COVERAGE_CONFIG = Symbol('COVERAGE_CONFIG')

// The coverage brain: turns the latest snapshot into a role/identity-redacted view, and refreshes the
// snapshot by triggering the host batch. Read-mostly; the only mutation is persisting a new snapshot.
// The acting user's GitLab PAT (from /settings) is resolved server-side only to learn *their* email —
// it is never logged or returned.
export class CoverageService {
  constructor(
    private readonly store: CoverageSnapshotStore,
    private readonly connectors: ConnectorAccess,
    private readonly config: CoverageConfig,
    private readonly f: typeof fetch = fetch,
  ) {}

  // The commit/account email of the GitLab account behind the caller's configured PAT, or null when no
  // base URL, no stored credential, or the lookup fails (then a non-admin simply matches no row).
  async emailFor(identity: Identity): Promise<string | null> {
    if (!this.config.gitlabBaseUrl) return null
    try {
      const token = await this.connectors.gitlabToken(identity.username)
      if (!token) return null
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

  // The role-aware view: Admin → org aggregate + all rows; everyone else → only their own row. Null when
  // no snapshot has been collected yet (the caller surfaces an empty/"run the update" state).
  async viewFor(identity: Identity): Promise<CoverageView | null> {
    const snap = await this.store.latest()
    if (!snap) return null
    const isAdmin = identity.role === ADMIN_ROLE
    const email = isAdmin ? null : await this.emailFor(identity)
    return coverageView(snap, isAdmin, email)
  }

  // Persist a snapshot directly (used by the host trigger response and by tests).
  async ingest(snapshot: CoverageSnapshot): Promise<void> {
    await this.store.save(snapshot)
  }

  // Refresh by triggering the host batch (the Admin "update" button / daily cron). The batch computes
  // the snapshot on the Docker host and returns it as JSON; we persist it. Refuses with 503 when no
  // trigger is configured and 502 when the host call fails, each naming the cause, so the AI-Ops card
  // can show the Admin why "Update" did nothing instead of a bare 500.
  async refresh(): Promise<CoverageSnapshot> {
    if (!this.config.triggerUrl) {
      throw new ServiceUnavailableException(
        'coverage refresh trigger is not configured (COVERAGE_TRIGGER_URL is unset)',
      )
    }
    // No timeout of our own: the host batch runs synchronously for up to 30 minutes
    // (trigger_listener.py), and fetch's own connect timeout already bounds an unreachable host.
    let res: Response
    try {
      res = await this.f(this.config.triggerUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.config.triggerToken}` },
      })
    } catch (err) {
      // A thrown fetch (refused, unroutable, DNS, connect timeout) is the host's failure, not ours,
      // and its reason is in `cause`: fetch itself only says "fetch failed" (L-0144).
      throw new BadGatewayException(`coverage trigger unreachable: ${fetchFailure(err)}`)
    }
    if (!res.ok) throw new BadGatewayException(`coverage trigger -> ${res.status}`)
    let snapshot: CoverageSnapshot
    try {
      snapshot = (await res.json()) as CoverageSnapshot
    } catch (err) {
      throw new BadGatewayException(`coverage trigger returned no JSON: ${errorMessage(err)}`)
    }
    await this.store.save(snapshot)
    return snapshot
  }
}

// "fetch failed (ECONNREFUSED: connect ECONNREFUSED 10.0.0.1:8088)": undici puts the reason on `cause`.
function fetchFailure(err: unknown): string {
  const cause = (err as { cause?: unknown } | null)?.cause
  if (cause === undefined || cause === null) return errorMessage(err)
  const code = (cause as { code?: unknown }).code
  const detail = typeof code === 'string' ? `${code}: ${errorMessage(cause)}` : errorMessage(cause)
  return `${errorMessage(err)} (${detail})`
}
