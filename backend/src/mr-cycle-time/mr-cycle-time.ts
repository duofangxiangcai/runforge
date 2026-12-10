import { ragFor } from './kpi/kpi-compute'
import type { Rag } from './kpi/kpi-bundle'

// The KPI #8 "MR cycle-time DE↔CN" data path, reborn as a live **average** merge-time. Pure logic, no
// I/O: turns a list of merged MRs (created/merged timestamps) into the role-redacted view a caller may
// see. No relay/cross-border filter — every merged MR in scope counts. The live read lives in
// `gitlab-mr-source.ts`; the token choice (.env for Admin, /settings PAT for a dev) in the service.

// One MR reduced to what the average needs. `mergedAt` is null for an MR that is not merged.
export interface RawMr {
  createdAt: string
  mergedAt: string | null
}

// The created→merged span in days (one decimal), or null when the MR is not merged.
export function durationDays(mr: RawMr): number | null {
  if (mr.mergedAt === null) return null
  const ms = Date.parse(mr.mergedAt) - Date.parse(mr.createdAt)
  return Math.round((ms / 86_400_000) * 10) / 10
}

// The durations of the MRs merged within the window (mergedAt ≥ sinceMs), unmerged ones dropped.
export function windowedDurations(mrs: RawMr[], sinceMs: number): number[] {
  return mrs
    .filter((m) => m.mergedAt !== null && Date.parse(m.mergedAt) >= sinceMs)
    .map(durationDays)
    .filter((d): d is number => d !== null)
}

// The mean of the windowed durations, one decimal; null when nothing qualifies.
export function meanDays(mrs: RawMr[], sinceMs: number): number | null {
  const ds = windowedDurations(mrs, sinceMs)
  if (ds.length === 0) return null
  return Math.round((ds.reduce((a, b) => a + b, 0) / ds.length) * 10) / 10
}

export type MrCycleScope = 'org' | 'self'

// The role-redacted view returned to a caller. `scope: 'org'` is the Admin/whole-group average;
// `scope: 'self'` is the caller's own assigned-MR average, with `matched` false when they have none.
export interface MrCycleTimeView {
  asOf: string
  scope: MrCycleScope
  avgDays: number | null
  count: number
  target: number | null
  rag: Rag
  matched?: boolean
}

// The single gate: Admin → org scope; anyone else → self scope (+ `matched`). `target` is KPI #8's
// per-week target; RAG is direction-aware (lower-is-better).
export function mrCycleTimeView(
  mrs: RawMr[],
  isAdmin: boolean,
  asOf: string,
  target: number | null,
  sinceMs: number,
): MrCycleTimeView {
  const count = windowedDurations(mrs, sinceMs).length
  const avgDays = meanDays(mrs, sinceMs)
  const view: MrCycleTimeView = {
    asOf,
    scope: isAdmin ? 'org' : 'self',
    avgDays,
    count,
    target,
    rag: ragFor(avgDays, target, 'lower'),
  }
  if (!isAdmin) view.matched = count > 0
  return view
}
