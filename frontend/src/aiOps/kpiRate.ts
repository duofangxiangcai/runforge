// Pure helpers shared by the three rate KPI cards (commit tag, AI contribution, coverage): each shows
// a part-of-total rate, formats it the same way and sorts its per-author rows by it. DOM-free and
// unit-tested; the per-card modules name the part (`tagged`, `ai`, `covered`) and delegate here.

// Rate from part/total, one decimal. Null when nothing is measurable (total 0), matching the
// backend's `pct: number | null` contract. A non-finite input or a rate outside 0..100 (a part
// above its total, a negative count) is just as unmeasurable: null, so the card shows the dash
// instead of 'NaN%' or '125%'.
export function ratePct(part: number, total: number): number | null {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return null
  const pct = Math.round((part / total) * 1000) / 10
  return pct < 0 || pct > 100 ? null : pct
}

// Display string for a percentage: '—' when not measurable, else the number with a '%' suffix. The
// rate already carries at most one decimal, and a whole rate prints without one ('75%', '66.7%').
export function fmtPct(pct: number | null): string {
  return pct !== null && Number.isFinite(pct) ? `${pct}%` : '—'
}

// Sort rank of a row with no measurable rate: below every real rate, 0% included, so it sorts last.
const UNMEASURABLE_RANK = -1

// Rows sorted by rate descending (unmeasurable last); ties broken by name for a stable order. The
// name comparison pins its locale, so the order does not depend on the browser's language. A
// defensive copy that never mutates the snapshot.
export function sortedByRate<T extends { name: string; total: number }>(
  rows: readonly T[],
  part: (row: T) => number,
): T[] {
  return [...rows].sort((a, b) => {
    const pa = ratePct(part(a), a.total) ?? UNMEASURABLE_RANK
    const pb = ratePct(part(b), b.total) ?? UNMEASURABLE_RANK
    if (pb !== pa) return pb - pa
    return a.name.localeCompare(b.name, 'en')
  })
}
