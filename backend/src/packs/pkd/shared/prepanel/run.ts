import { SHARED_RULES, type RuleNeed, type SharedRule } from './rules'
import type { GateArtifact } from './gate-artifact'
import type { PrePanelRed, PrePanelVerdict } from './result'

/**
 * A check that cannot run at all is RED, under its own cause.
 *
 * This is the corpus's own open question for `UC-PANEL-4`, ruled in
 * docs/superpowers/specs/2026-09-15-panel-callers-and-prepanel-checks-design.md §3. Green would
 * let a checker that has quietly broken buy the model call this use-case exists to prevent, and
 * the repository already rules the same way twice — station 3's `merge-base-unbuildable` is a
 * named red rather than a skipped check, and `foldVerdicts([])` fails closed.
 *
 * The cause is SEPARATE from the check's ordinary failure because the two are different faults
 * with different responses: one means "fix the document", the other means "fix the harness". One
 * label for both sends the authoring Agent after the wrong one.
 */
export const UNRUNNABLE = 'check-unrunnable'

function unmetNeeds(rule: SharedRule, artifact: GateArtifact): RuleNeed[] {
  return rule.needs.filter((need) => artifact[need] === null)
}

/**
 * Run the shared table over one projected artifact.
 *
 * Every rule runs; none short-circuits another. A plan short an option and a spec with a semicolon
 * are one round's feedback, not two. This is the one place `UNRUNNABLE` is produced — a rule that
 * checked its own inputs would be a second place for that decision to live, and they would drift.
 */
export function runSharedChecks(
  artifact: GateArtifact,
  rules: readonly SharedRule[] = SHARED_RULES,
): PrePanelVerdict {
  const red: PrePanelRed[] = []
  const facts: string[] = []

  for (const rule of rules) {
    const unmet = unmetNeeds(rule, artifact)
    if (unmet.length > 0) {
      for (const need of unmet) {
        red.push({ cause: UNRUNNABLE, detail: `${rule.id}: the gate call carried no ${need}` })
      }
      continue
    }
    red.push(...rule.scan(artifact))
    if (rule.facts) facts.push(...rule.facts(artifact))
  }

  return { passed: red.length === 0, red, facts }
}
