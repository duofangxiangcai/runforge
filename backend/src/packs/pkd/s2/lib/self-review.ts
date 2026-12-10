import type { GateVerdict } from './verdict'

/**
 * The order of the module Agent's own steps, and what its self review covered.
 *
 * Like `AgentTestClaim` next door, and for the same reason stated there: **this is a CLAIM, never
 * evidence.** The steps happen inside the Pod, the harness sees none of them, and no amount of
 * checking here can make a recorded order true. What this gate checks is that the record exists,
 * that its order is the one `UC-S2-16` states, and that its coverage claim agrees with a fact the
 * harness holds INDEPENDENTLY — the files the change actually touched.
 *
 * That last part is what keeps the gate from being a formality. Without it, an Agent that records
 * nothing at all passes every check here, which is the direction a discipline gate must never
 * fail in. `red-run` closes the same hole with `testFilesTouched`; this one closes it twice, with
 * `changedFiles` for the review's coverage and `testFilesTouched` for the sanity check's ordering.
 *
 * `collect-self-review.ts` reads this shape off the module Agent's own journal, the same trust
 * boundary `collect-red-run.ts` reads `RedRunEvidence` through, and `station2.guide.md`'s "Record
 * the order you worked in" section is what tells the Agent to write the `SELF-REVIEW` marker that
 * produces it.
 */
export const SELF_REVIEW_STEPS = [
  'sanity-check',
  'tests-written',
  'implementation',
  'self-review',
] as const

export type SelfReviewStep = (typeof SELF_REVIEW_STEPS)[number]

export interface SelfReviewEvidence {
  // The Agent's own record of the order it worked in, earliest first. A step it did not take is
  // absent rather than present-and-empty: "I did not run a sanity check" and "I ran one and have
  // nothing to say about it" are different statements, and only the first is what this gate is
  // looking for.
  steps: readonly SelfReviewStep[]
  // The files the Agent says its self review read.
  reviewedFiles: readonly string[]
  // The files the change actually touched, from the diff. The harness's own fact, not the
  // Agent's — this is what "the whole module diff, not a sample" is measured against.
  changedFiles: readonly string[]
  // Of those, the test files. Same role as `RedRunEvidence.testFilesTouched`: it is what makes
  // "no tests were written" fail when tests plainly were.
  testFilesTouched: readonly string[]
  // `SELF-REVIEW` records the Agent wrote in the middle of a line (`misplacedMarkers`), which are
  // never read as a claim. Only consulted when no record was read: the verdict then says the record
  // is there in the wrong place, instead of claiming the Agent recorded nothing.
  misplaced?: readonly string[]
  // Points a reviewer should check that no gate can decide (`testDoubleEventHints`). Appended to
  // the detail and never a red.
  reviewerHints?: readonly string[]
}

const verdict = (passed: boolean, detail: string): GateVerdict => ({
  gate: 'self-review',
  passed,
  detail,
  source: 'local',
})

export function selfReviewVerdict(evidence: SelfReviewEvidence): GateVerdict {
  const judged = judge(evidence)
  const hints = evidence.reviewerHints ?? []
  if (hints.length === 0) return judged
  return { ...judged, detail: `${judged.detail}; reviewer hint (not a red): ${hints.join('; ')}` }
}

function judge(evidence: SelfReviewEvidence): GateVerdict {
  const { steps, reviewedFiles, changedFiles, testFilesTouched } = evidence
  const at = (step: SelfReviewStep): number => steps.indexOf(step)

  // An empty record is the fail-open case this gate exists to close: every ordering check below
  // is vacuously satisfiable by recording nothing at all.
  if (steps.length === 0) {
    const misplaced = evidence.misplaced ?? []
    if (misplaced.length > 0) {
      return verdict(
        false,
        'a SELF-REVIEW record was found but not at the start of a line, so it was not read: ' +
          `${misplaced.map((line) => `"${line}"`).join(', ')}; put the record on a line of its own`,
      )
    }
    return verdict(false, 'the module Agent recorded no steps at all')
  }

  // "Given a module Agent that planned its tests / When the module Agent runs the sanity check /
  // Then the module Agent has written no test yet." The sanity check is only meaningful before
  // the tests exist, so the record has to put it there.
  //
  // `testFilesTouched` is what makes this bite: an Agent that wrote tests and recorded neither
  // step would otherwise satisfy "no tests-written after a missing sanity-check" by silence.
  if (testFilesTouched.length > 0 && at('tests-written') === -1) {
    return verdict(
      false,
      `the change touched ${testFilesTouched.length} test file(s) and the Agent recorded no ` +
        `tests-written step: ${testFilesTouched.join(', ')}`,
    )
  }
  if (at('tests-written') !== -1) {
    if (at('sanity-check') === -1) {
      return verdict(false, 'tests were written with no sanity check recorded before them')
    }
    if (at('sanity-check') > at('tests-written')) {
      return verdict(false, 'the sanity check was recorded after the tests were written')
    }
  }

  // "When the module Agent finishes the self review / Then the harness runs the static gates."
  // The harness's half of that ordering is structural — the module gates are evaluated
  // backend-side once the attempt is over, so they cannot precede anything inside it. The half
  // that needs checking is that the self review happened at all, and after the implementation it
  // is supposed to be reviewing.
  if (at('self-review') === -1) {
    return verdict(false, 'the module Agent recorded no self review')
  }
  if (at('implementation') !== -1 && at('self-review') < at('implementation')) {
    return verdict(false, 'the self review was recorded before the implementation it reviews')
  }

  // "Then the module Agent reads the whole module diff against the contract" — and the use-case's
  // own prose: "The self review reads the whole module diff, not a sample." A sample is exactly a
  // `reviewedFiles` that is a strict subset of what changed, which is why this compares against
  // the harness's list rather than counting the Agent's.
  const unreviewed = changedFiles.filter((file) => !reviewedFiles.includes(file))
  if (unreviewed.length > 0) {
    return verdict(
      false,
      `the self review did not cover ${unreviewed.length} changed file(s): ${unreviewed.join(', ')}`,
    )
  }

  return verdict(
    true,
    `${steps.join(' -> ')}; the self review covered all ${changedFiles.length} changed file(s)`,
  )
}

/**
 * Proposal 81's mechanical half: a test double that claims to stand in for a collaborator, beside a
 * production path that updates values silently. In the 2026-10-14 live run of ticket 119
 * (JobRun 14) the bonus step's new helper said in its comment that it simulates the shared NL
 * address component, and set the street with a plain `setValue`, which fires `valueChanges`; the
 * real component patches it with `{ emitEvent: false }`, which fires nothing. The test passed where
 * the real flow published too early. Whether a double carries the original's options is a reading
 * no gate can do, so this only points a reviewer at the pair. Never a red.
 */
export interface TestDoubleSources {
  // The added lines of each touched test file. The claim is looked for in these comments only.
  testAdditions: readonly { path: string; added: string }[]
  // The production files around the change: the touched ones, and the ones the caller found the
  // change names. Their text, or the part of it the caller has (a diff hunk is enough).
  production: readonly { path: string; text: string }[]
}

// A comment line saying the helper stands in for something. The word alone, in code, is no claim.
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*|#)/
const STANDS_IN = /\b(simulat|mimic|imitat|emulat)\w*/i
const SILENT_UPDATE = /emitEvent\s*:\s*false/

/** How much of a claiming comment a hint quotes. */
const CLAIM_LENGTH = 120

export function testDoubleEventHints(sources: TestDoubleSources): string[] {
  const silent = sources.production.filter((f) => SILENT_UPDATE.test(f.text)).map((f) => f.path)
  if (silent.length === 0) return []
  return sources.testAdditions.flatMap((test) => {
    const claim = test.added
      .split('\n')
      .find((line) => COMMENT_LINE.test(line) && STANDS_IN.test(line))
    if (claim === undefined) return []
    const quoted = claim
      .replace(COMMENT_LINE, '')
      .replace(/\*\/\s*$/, '')
      .trim()
      .slice(0, CLAIM_LENGTH)
    return [
      `${test.path} adds a test helper that says "${quoted}", and ${silent.join(', ')} ` +
        'update(s) values with `emitEvent: false`, which fires no change event: check that the ' +
        'helper passes the same options as the collaborator it stands in for (or that the test ' +
        'drives the real one), since a double that fires the event the real collaborator ' +
        'suppresses passes where the real flow does not',
    ]
  })
}
