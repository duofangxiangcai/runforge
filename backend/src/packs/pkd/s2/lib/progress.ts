
export interface ProgressEvidence {
  failingNow: readonly string[]
  // Absent on the first attempt of this module. `undefined` rather than `[]`: "there was no
  // previous attempt" and "the previous attempt failed nothing" are different facts, and only the
  // second one could make a non-shrinking set meaningful.
  failingBefore: readonly string[] | undefined
  greenBefore: readonly string[]
  // Checks that failed and did not reproduce. This gate never re-runs anything — the re-run is the
  // orchestrator's, and naming the flake is a return value. Same posture as budget/cap.ts.
  notReproduced: readonly string[]
}

export type ProgressOutcome =
  | { kind: 'progress'; flakes: readonly string[] }
  | {
      kind: 'no-progress'
      reason: 'no-shrink' | 'turned-green-red'
      detail: string
      flakes: readonly string[]
    }
  | { kind: 'flake'; checks: readonly string[] }
  | { kind: 'first-attempt'; flakes: readonly string[] }

export function progressOutcome(e: ProgressEvidence): ProgressOutcome {
  // A failure that does not reproduce is neither progress nor its absence, so it is excluded from
  // BOTH sides and the remainder is judged normally. Excluding it from `failingNow` alone would make
  // a stuck set look like it shrank; not excluding it at all would count a flaky suite as
  // no-progress, and two of those suspend a module that was never stuck.
  const flakes = e.failingNow.filter((c) => e.notReproduced.includes(c))
  const failingNow = e.failingNow.filter((c) => !e.notReproduced.includes(c))

  // Nothing is left to judge: every check that failed this attempt was a flake, so the attempt is
  // genuinely neither. This is the ONLY case that short-circuits. A flake exempts ITSELF from the
  // count and never the checks around it — short-circuiting on any flake at all would let one
  // intermittent test buy a permanently stuck module unlimited attempts, because a `flake` scores as
  // passing and never counts toward "two no-progress attempts suspend".
  if (flakes.length > 0 && failingNow.length === 0) return { kind: 'flake', checks: flakes }

  if (e.failingBefore === undefined) return { kind: 'first-attempt', flakes }
  const failingBefore = e.failingBefore.filter((c) => !e.notReproduced.includes(c))

  const regressed = failingNow.filter((c) => e.greenBefore.includes(c))
  if (regressed.length > 0) {
    return {
      kind: 'no-progress',
      reason: 'turned-green-red',
      detail: `check(s) that were green turned red: ${regressed.join(', ')}`,
      flakes,
    }
  }

  // Nothing failing now is done, not stalled. `0 >= 0` read as "no shrink" reddened a module whose
  // every check passed in both rounds (an earlier round had failed on a push, not
  // on a check, so there was nothing left to shrink).
  if (failingNow.length > 0 && failingNow.length >= failingBefore.length) {
    return {
      kind: 'no-progress',
      reason: 'no-shrink',
      detail: `${failingNow.length} failing check(s), was ${failingBefore.length}`,
      flakes,
    }
  }

  return { kind: 'progress', flakes }
}
