import type {
  ActivityOutcome,
  ActivityPage,
  ActivityQuery,
  ActivityRecord,
  ActivityTrace,
  CrossLink,
} from './contract'
import { ADMIN_ROLE } from '@/auth/roles'

// The pure Activity logic (DESIGN-0021) — DOM-free, unit-tested, and a faithful mirror of the BFF
// (`backend/src/activity/activity.ts`) so the offline mock pages/filters/traces identically to the real
// path. Read-only: filter → reverse-chron sort → cursor-page; trace by `correlationId`; the role gate.

export const DEFAULT_LIMIT = 25

// The role that may read the whole audit; everyone else is scoped to their own activity. Mirrors the
// backend `canViewAllActivity` (the gate is enforced server-side too — this is only for the UI).
export function canViewAllActivity(role: string | undefined): boolean {
  return role === ADMIN_ROLE
}

export function backendOf(action: string, target?: string): string {
  const dot = action.indexOf('.')
  if (dot > 0) return action.slice(0, dot)
  if (target) {
    const m = /^([a-z0-9-]+)[:/]/i.exec(target)
    if (m) return m[1].toLowerCase()
  }
  return 'core'
}

export function crossLinkFor(
  r: Pick<ActivityRecord, 'action' | 'target' | 'axis' | 'runId'>,
): CrossLink | null {
  if (r.action.startsWith('mr.')) {
    return { kind: 'mr', label: 'Merge request', to: '/mr', ref: r.target }
  }
  if (r.action.includes('relay') || backendOf(r.action, r.target) === 'erpnext') {
    return { kind: 'ticket', label: 'Collaboration ticket', to: '/pipeline/tickets', ref: r.target }
  }
  // The agent-runs page is hidden from the converged UI, so activity no longer cross-links to it.
  return null
}

export const outcomeTag: Record<ActivityOutcome, 'success' | 'danger' | 'warning'> = {
  ok: 'success',
  denied: 'danger',
  error: 'warning',
}

function matches(r: ActivityRecord, q: ActivityQuery): boolean {
  return (
    (q.axis === undefined || r.axis === q.axis) &&
    (q.actor === undefined || r.actor === q.actor) &&
    (q.action === undefined || r.action === q.action) &&
    (q.runId === undefined || r.runId === q.runId) &&
    (q.outcome === undefined || r.outcome === q.outcome) &&
    (q.backend === undefined || r.backend === q.backend) &&
    (q.from === undefined || r.at >= q.from) &&
    (q.to === undefined || r.at <= q.to)
  )
}

// Ascending string order as a comparator result: -1, 0 or 1.
function compareAsc(x: string, y: string): number {
  return Number(x > y) - Number(x < y)
}

// Reverse-chronological, then id-tiebroken (stable). ISO-Z timestamps compare lexicographically.
function byRecency(a: ActivityRecord, b: ActivityRecord): number {
  if (a.at !== b.at) return a.at < b.at ? 1 : -1
  return compareAsc(b.id, a.id)
}

// Every read is filtered + time-bounded + paged — the unbounded log is never loaded whole. Cursor =
// the last record id of the previous page; the next page starts after it.
export function queryRecords(records: ActivityRecord[], query: ActivityQuery = {}): ActivityPage {
  const limit = query.limit && query.limit > 0 ? query.limit : DEFAULT_LIMIT
  const sorted = records.filter((r) => matches(r, query)).sort(byRecency)

  let start = 0
  if (query.cursor) {
    const idx = sorted.findIndex((r) => r.id === query.cursor)
    start = idx >= 0 ? idx + 1 : 0
  }
  const slice = sorted.slice(start, start + limit)
  const more = start + limit < sorted.length
  return { records: slice, nextCursor: more ? (slice.at(-1)?.id ?? null) : null }
}

// Trace expansion: the run + the writes it caused, by `correlationId`, ordered cause→effect (at asc).
export function buildTrace(records: ActivityRecord[], correlationId: string): ActivityTrace {
  const set = [...records]
    .filter((r) => r.runId === correlationId)
    .sort((a, b) => compareAsc(a.at, b.at) || compareAsc(a.id, b.id))
  return {
    correlationId,
    run: set.find((r) => r.axis === 'agent') ?? null,
    records: set,
  }
}

// The default time window: the page opens on a bounded window (last N days), never the whole log.
export function defaultFrom(nowIso: string, days = 7): string {
  const now = new Date(nowIso)
  now.setUTCDate(now.getUTCDate() - days)
  return now.toISOString()
}
