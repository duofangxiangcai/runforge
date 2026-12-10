import type { CommitTagAuthor, CommitTagView } from './contract'
import { ratePct, sortedByRate } from './kpiRate'

// Pure helpers for the "Commits with mandatory tag" card (KPI #2). DOM-free and unit-tested so the
// CommitTagCard stays a thin renderer over a role-redacted CommitTagView. The backend already supplies
// `pct`; these re-derive it defensively (an author row vs the org total). The rate arithmetic and its
// display format (`fmtPct`) are shared with the other rate cards in `kpiRate.ts`.

// Tag-rate percentage from tagged/total. Null when nothing measurable (matches the backend contract).
export function tagPct(tagged: number, total: number): number | null {
  return ratePct(tagged, total)
}

// The headline value to show: prefer the view's own `pct`, fall back to re-deriving it.
export function headlinePct(view: CommitTagView): number | null {
  return view.pct ?? tagPct(view.tagged, view.total)
}

// Authors sorted by tag-rate descending; ties broken by name for a stable order. A defensive copy.
export function sortedAuthors(authors: CommitTagAuthor[]): CommitTagAuthor[] {
  return sortedByRate(authors, (a) => a.tagged)
}
