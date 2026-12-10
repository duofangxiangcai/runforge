import type { CommitTagAuthor, CommitTagView } from './contract'
import { ratePct, sortedByRate } from './kpiRate'

// Pure helpers for the "AI-contribution rate" card (KPI #1). It renders over the **same** role-redacted
// CommitTagView the commit-tag card uses — one live read powers both — but reads the `ai`
// (ai-reviewed/ai-auto) subset instead of `tagged`. DOM-free and unit-tested so the card stays a thin
// renderer. The percentage is always re-derived from `ai / total` (there is no precomputed `pct` for it).

// AI-contribution rate from ai/total, one decimal; null when nothing measurable (matches the backend).
export function aiPct(ai: number, total: number): number | null {
  return ratePct(ai, total)
}

// The headline value to show: this scope's AI rate (ai / total).
export function headlineAiPct(view: CommitTagView): number | null {
  return aiPct(view.ai, view.total)
}

// Authors sorted by AI-contribution rate descending; ties broken by name for a stable order. A copy.
export function sortedByAi(authors: CommitTagAuthor[]): CommitTagAuthor[] {
  return sortedByRate(authors, (a) => a.ai)
}
