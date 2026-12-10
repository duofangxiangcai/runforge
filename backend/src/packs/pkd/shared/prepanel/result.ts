export interface PrePanelResult {
  passed: boolean
  facts: string[]
}

// One red, one line. `cause` is the stable, nameable half — a caller reads it, a test asserts it,
// and the eval flow can count it. `detail` is the sentence a person acts on.
//
// A list of these rather than an enum, because a submission can fail two ways at once and a round
// that reported only the first sends the authoring Agent back twice for one submission. That is
// station 1's reasoning in station1/prepanel/checks.ts, adopted here rather than re-derived.
export interface PrePanelRed {
  readonly cause: string
  readonly detail: string
}

/**
 * What a pre-panel phase decided. Richer than the panel needs: `toPanelInput` narrows it at the
 * boundary, and `dispatch.ts`'s `PrePanelResult` stays exactly as `WP-36.4` wrote it.
 *
 * `facts` travels whether or not the verdict passed. The panel refuses to review a round whose
 * mechanical checks it cannot see ran.
 */
export interface PrePanelVerdict {
  passed: boolean
  red: PrePanelRed[]
  facts: string[]
}

/**
 * Compose the shared phase with a caller's own rules, in the order given.
 *
 * `passed` checks two things, and each guards a different way to launder a failure through the
 * merge. The reds clause means a caller cannot merge its way to a pass while an input still
 * carries reds of its own. The `every` clause means an input that already declared itself failed
 * stays failed even when it carries no reds — dropping that clause would let such an input pass
 * silently. With no arguments it passes: a caller that adds no rules of its own must not fail
 * closed for that alone.
 */
export function mergeVerdicts(...verdicts: PrePanelVerdict[]): PrePanelVerdict {
  const red = verdicts.flatMap((verdict) => verdict.red)
  const facts = verdicts.flatMap((verdict) => verdict.facts)
  return { passed: red.length === 0 && verdicts.every((v) => v.passed), red, facts }
}

/** The panel's half of the verdict. It reads `passed` and the facts, and never the causes. */
export function toPanelInput(verdict: PrePanelVerdict): PrePanelResult {
  return { passed: verdict.passed, facts: verdict.facts }
}
