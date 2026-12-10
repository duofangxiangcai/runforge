// Pure helper for the "MR cycle-time DE↔CN" card (KPI #8). DOM-free + unit-tested so the card stays a
// thin renderer over a role-redacted MrCycleTimeView. The backend supplies `avgDays`; this formats it.

// Display string for an average number of days: '—' when there is no value (null, an absent field,
// a non-finite number), else the number with a 'd' suffix. The backend already rounds to one
// decimal, and a whole number prints without one ('2.8d', '5d').
export function fmtDays(avgDays: number | null): string {
  return typeof avgDays === 'number' && Number.isFinite(avgDays) ? `${avgDays}d` : '—'
}
