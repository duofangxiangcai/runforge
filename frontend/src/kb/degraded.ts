// The KB's "this retrieval was not trustworthy" signal, mirrored from the backend's
// `core/kb/kb-shape.ts` (design 2026-08-04 §6.1, human ruling 2026-08-04). It exists to stop the one
// failure that design calls its most severe: a reader who cannot tell *unavailable* from *absent*
// proceeds with the confidence of having checked. A degraded retrieval is **not** an error — the
// answer is still produced and still worth reading; it merely must not be read as complete.
//
// The array order IS the contract (most-specific actionable cause first), not a display order. This is
// a hand-maintained mirror, which is exactly how the frontend fell behind the backend in the first
// place, so `degraded.spec.ts` reads the backend file and reddens the moment the two drift.
export const DEGRADED_REASONS = [
  'embedder-unavailable',
  'index-empty',
  'grants-unavailable',
  'reranker-unavailable',
  // The search never ran at all, as opposed to running and turning out untrustworthy — see the
  // backend's own comment on this member (`kb-shape.ts`) for why the distinction matters. Kept
  // last: today's only producer is the station-2 harness's own bookkeeping, not a path a browser
  // reaches, but the mirror still needs the name and a caption so an unrecognised-reason fallback
  // is never what a future caller sees.
  'not-observed',
] as const

export type DegradedReason = (typeof DEGRADED_REASONS)[number]

// Tolerant alias (same shape as `KbSource` in kb-shape.ts): the five reasons we can explain, plus any
// a newer backend adds. `& {}` keeps the five in autocomplete while a sixth still type-checks — the
// alternative is a frontend that refuses to carry a caveat it cannot name, i.e. today's bug again.
export type DegradedReasonLike = DegradedReason | (string & {})

// One i18n key per reason. Separate wording per reason on purpose: what the user should do differs
// (wait for a refresh vs. re-ask later vs. do not treat this as a KB answer at all).
const DESCRIPTION_KEYS: Record<DegradedReason, string> = {
  'embedder-unavailable': 'knowledge.degradedEmbedderUnavailable',
  'index-empty': 'knowledge.degradedIndexEmpty',
  'grants-unavailable': 'knowledge.degradedGrantsUnavailable',
  'reranker-unavailable': 'knowledge.degradedRerankerUnavailable',
  'not-observed': 'knowledge.degradedNotObserved',
}

// `null` for a reason this build cannot name — the caller then shows the shared headline without a
// detail line. Never "render nothing": dropping an unrecognised caveat is the bug this file exists for.
//
// `Object.hasOwn`, not a bare index: the whole point of `DegradedReasonLike` is that the reason may be
// a name this build has never heard of, and an object literal answers `'toString'` and `'constructor'`
// with inherited *functions*. A function reaching `t()` is a render crash on the one surface that must
// never fail to appear.
export function degradedDescriptionKey(reason: DegradedReasonLike): string | null {
  return Object.hasOwn(DESCRIPTION_KEYS, reason) ? DESCRIPTION_KEYS[reason as DegradedReason] : null
}

// Any occurrence makes the whole answer untrustworthy and several do not cancel out (the backend's
// `worstDegraded`); when more than one reaches us we show the most severe, i.e. the earliest in
// DEGRADED_REASONS. An unknown reason ranks last so it can never silently displace one we can explain
// — but it still wins over "no caveat at all".
export function worseReason(
  current: DegradedReasonLike | undefined,
  incoming: DegradedReasonLike,
): DegradedReasonLike {
  if (current === undefined) {
    return incoming
  }
  return rank(incoming) < rank(current) ? incoming : current
}

function rank(reason: DegradedReasonLike): number {
  const i = (DEGRADED_REASONS as readonly string[]).indexOf(reason)
  return i < 0 ? DEGRADED_REASONS.length : i
}
