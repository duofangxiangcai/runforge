import type { CoverageAuthor, CoverageView } from './contract'
import { ratePct, sortedByRate } from './kpiRate'

// Pure coverage helpers (DESIGN-0018: "the data source swaps, the logic does not"). DOM-free and
// unit-tested so the CoverageCard view stays a thin renderer over a role-redacted CoverageView. The
// backend already supplies `pct`; these helpers re-derive it defensively (older snapshots, the org
// total vs. an author row). The rate arithmetic and its display format (`fmtPct`) are shared with
// the other rate cards in `kpiRate.ts`.

// Coverage percentage from covered/total. Returns null when there is nothing to measure (total 0),
// matching the backend `pct: number | null` contract. Rounded to one decimal place.
export function covPct(covered: number, total: number): number | null {
  return ratePct(covered, total)
}

// The headline value to show: prefer the snapshot's own `pct`, fall back to re-deriving it. Keeps the
// card resilient if a snapshot ever omits `pct`.
export function headlinePct(view: CoverageView): number | null {
  return view.pct ?? covPct(view.covered, view.total)
}

// Authors sorted by coverage percentage descending; ties broken by name for a stable order. A defensive
// copy — never mutates the snapshot.
export function sortedAuthors(authors: CoverageAuthor[]): CoverageAuthor[] {
  return sortedByRate(authors, (a) => a.covered)
}
