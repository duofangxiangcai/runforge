// The budget meter's counting rule. A leaf: it imports nothing at all, so the claude-code adapter
// (which runs inside the Pod runner) can take it without the module's graph (design I-14, R-111).

// The budget weight for cache_read. A cache read is billed at roughly 1/10 of normal input, and
// counting it in full lets a run with prompt caching on blow through the ceiling instantly. This
// factor is not an exact pricing model (output being more expensive and cache writes being more
// expensive are not weighted separately), it only pushes the "repeatedly reported cache reads" back
// to their real order of magnitude for the budget.
const CACHE_READ_WEIGHT = 0.1

// Non-numeric, non-finite and negative values count as 0: `NaN` makes every later comparison false
// (the limits are permanently disabled) and a negative number buys back quota.
const clean = (n: number | undefined): number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0

export function countedTokens(u: {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}): number {
  return (
    clean(u.input) +
    clean(u.cacheWrite) +
    Math.round(clean(u.cacheRead) * CACHE_READ_WEIGHT) +
    clean(u.output)
  )
}
