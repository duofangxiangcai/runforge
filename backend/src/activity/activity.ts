import { backendOf } from '../core/audit/audit.store'
import type { AuditAxis, AuditEntry, AuditOutcome, AuditStore } from '../core/audit/audit.store'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import type { Identity } from '../core/governance/identity'

// The pure read-side logic for the Activity / Audit page (DESIGN-0021). DOM- and Nest-free, unit-tested:
// projecting an `AuditEntry` to a view record, deriving its backend + cross-link, the paged/filtered/
// time-bounded query, the `correlationId` trace, and the role-scoping gate. The page only **reads** —
// the audit log is owned + emitted by the governance envelope (DESIGN-0014-A); nothing here writes.

// A cross-link from a record's target to the thing it acted on (ticket / MR / run) — read-only out-link.
export interface CrossLink {
  kind: 'ticket' | 'mr' | 'run'
  label: string
  to: string // an in-app route in the demo; a real deployment may point at the upstream system
  ref?: string
}

// The view projection of one `AuditEntry`: the raw record plus the derived backend, a short summary, an
// outcome reason (for a denied/failed call), and a cross-link. One shape across mock + real (Story 6).
export interface ActivityRecord {
  id: string
  at: string
  actor: string
  action: string
  target?: string
  outcome: AuditOutcome
  axis: AuditAxis
  runId?: string
  attribution?: NonNullable<AuditEntry['attribution']>
  backend: string
  summary: string
  reason?: string
  crossLink: CrossLink | null
}

export interface ActivityQuery {
  axis?: AuditAxis
  actor?: string
  backend?: string
  outcome?: AuditOutcome
  action?: string
  // the audit row's runId (a JobRun id for workflow.* rows). Narrows only — scopeQuery still applies
  // its role limit on top.
  runId?: string
  from?: string // ISO inclusive lower bound on `at`
  to?: string // ISO inclusive upper bound on `at`
  cursor?: string // page after the record with this id (in the sorted order)
  limit?: number
}

export interface ActivityPage {
  records: ActivityRecord[]
  nextCursor: string | null
}

export interface ActivityTrace {
  correlationId: string
  run: ActivityRecord | null // the agent-axis run record, if present
  records: ActivityRecord[] // every record sharing the correlationId, cause→effect (at asc)
}

export const DEFAULT_LIMIT = 25
// The largest page a caller may ask for, the same cap `AuditStore.queryDurable` applies: a raw
// `?limit=` must not turn one request into a read of the whole window.
export const MAX_LIMIT = 500

// The role that may read the whole audit (every person's activity). Others are scoped to their own —
// the audit is HR-adjacent (who-did-what), so the read is governed by role at the BFF (defence in
// depth), not just a `v-if` (DESIGN-0021 Risks / security.md). Only the Admin sees all.
export const ACTIVITY_FULL_ROLE = ADMIN_ROLE

export function canViewAllActivity(role: string): boolean {
  return role === ACTIVITY_FULL_ROLE
}

export { backendOf }

export function crossLinkFor(
  entry: Pick<AuditEntry, 'action' | 'target' | 'axis' | 'runId'>,
): CrossLink | null {
  if (entry.action.startsWith('mr.')) {
    return { kind: 'mr', label: 'Merge request', to: '/mr', ref: entry.target }
  }
  if (entry.action.includes('relay') || backendOf(entry) === 'erpnext') {
    return {
      kind: 'ticket',
      label: 'Collaboration ticket',
      to: '/pipeline/tickets',
      ref: entry.target,
    }
  }
  if (entry.axis === 'agent' && entry.runId) {
    return { kind: 'run', label: `Run ${entry.runId}`, to: '/agents', ref: entry.runId }
  }
  return null
}

export function toRecord(entry: AuditEntry): ActivityRecord {
  const reason =
    entry.outcome !== 'ok' && typeof entry.detail?.message === 'string'
      ? entry.detail.message
      : undefined
  return {
    id: entry.id,
    at: entry.at,
    actor: entry.actor,
    action: entry.action,
    target: entry.target,
    outcome: entry.outcome,
    axis: entry.axis,
    runId: entry.runId,
    attribution: entry.attribution,
    backend: backendOf(entry),
    summary: entry.target ? `${entry.action} → ${entry.target}` : entry.action,
    reason,
    crossLink: crossLinkFor(entry),
  }
}

// The single most important rule for this page: every read is filtered + time-bounded + **paged** —
// the log grows without bound and is never loaded whole (DESIGN-0021 NFR). Postgres does the
// filtering, the ordering (at desc, id desc) and the keyset paging; the cursor is the last record id of
// the previous page, and one extra row is read to know whether another page exists. A cursor that
// names no record under the same filters (stale, or taken under another filter or scope) answers an
// empty last page: the store would otherwise ignore it and serve page one again, with a nextCursor
// that keeps a client re-reading the same rows. Looked up under the caller's own filters, so it is no
// oracle for records outside the caller's scope.
export async function queryRecords(
  store: Pick<AuditStore, 'find'>,
  query: ActivityQuery = {},
): Promise<ActivityPage> {
  const limit = Math.min(query.limit && query.limit > 0 ? query.limit : DEFAULT_LIMIT, MAX_LIMIT)
  const filter = {
    axis: query.axis,
    actor: query.actor,
    action: query.action,
    runId: query.runId,
    outcome: query.outcome,
    backend: query.backend,
    from: query.from,
    to: query.to,
  }
  if (query.cursor && (await store.find({ ...filter, id: query.cursor, limit: 1 })).length === 0) {
    return { records: [], nextCursor: null }
  }
  const rows = await store.find({
    ...filter,
    after: query.cursor || undefined,
    order: 'recent',
    limit: limit + 1,
  })
  const slice = rows.slice(0, limit)
  return {
    records: slice.map(toRecord),
    nextCursor: rows.length > limit ? (slice.at(-1)?.id ?? null) : null,
  }
}

// Cause→effect order: `at` ascending, ties by id as text. The text tiebreak is deliberate: it is the
// order `AuditStore.find` uses (`id collate "C"`), so a trace lists the rows exactly as the store does.
function oldestFirst(a: AuditEntry, b: AuditEntry): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}

// Trace expansion: the run + the writes it caused, by `correlationId` — one indexed lookup, not a scan
// (DESIGN-0021 NFR). Ordered cause→effect (at asc) so the chain reads top-down.
export function buildTrace(entries: AuditEntry[], correlationId: string): ActivityTrace {
  const set = entries.filter((e) => e.runId === correlationId).sort(oldestFirst)
  const run = set.find((e) => e.axis === 'agent') ?? null
  return {
    correlationId,
    run: run ? toRecord(run) : null,
    records: set.map(toRecord),
  }
}

// Role gate (server-side): a full-audit viewer keeps the query as-is; everyone else is forced to their
// own activity — a supplied `actor` filter cannot widen the scope.
export function scopeQuery(query: ActivityQuery, identity: Identity): ActivityQuery {
  if (canViewAllActivity(identity.role)) return query
  return { ...query, actor: identity.username }
}

export function scopeRecords<T extends { actor: string }>(records: T[], identity: Identity): T[] {
  if (canViewAllActivity(identity.role)) return records
  return records.filter((r) => r.actor === identity.username)
}

// The default time window: the page opens on a bounded window (last N days), never the whole log.
export function defaultFrom(nowIso: string, days = 7): string {
  const now = new Date(nowIso)
  now.setUTCDate(now.getUTCDate() - days)
  return now.toISOString()
}
