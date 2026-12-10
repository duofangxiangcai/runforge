import { escapeRegExp } from '../../../lib/util'
import type { GateVerdict } from './verdict'

export interface TestSource {
  file: string
  name: string
  body: string
  // The functions this test's file declares or imports whose OWN body asserts
  // (`collect-test-hygiene.ts`), by the name the file calls them. A call to one is an assertion
  // made on the test's behalf. Absent when the file reaches none.
  assertionHelpers?: readonly string[]
}

export interface SkipMarker {
  file: string
  marker: 'skip' | 'ignore' | 'xfail' | 'only'
  // The shared test standard's rule, configured here rather than invented: a marker must reference
  // a ticket. `null` is "referenced none", never "not looked at".
  ticket: string | null
}

export interface HygieneEvidence {
  tests: readonly TestSource[]
  excludedFromRun: readonly string[]
  newMarkers: readonly SkipMarker[]
  // Why `excludedFromRun` could not be measured (no test listing to compare the tree with), so the
  // gate passes on that case only with a detail that says so, never as a silent "nothing excluded".
  excludedNotMeasured?: string
}

// NOT `countAssertions` from station2/baseline/test-inventory.ts. That one is a documented LOWER
// BOUND and says not to turn it into a threshold input without replacing the mechanism — and
// `=== 0` is exactly that threshold, so a helper asserting on the caller's behalf would read as a
// test with no assertion. This is the replacement: a predicate, not a count, and it knows the
// framework constructs the corpus requires to count. Each entry must be reachable by a probe in
// valid test code; a form that no valid test body can produce without also matching another entry
// is not added.
const ASSERTION_FORMS = [
  /\bexpect\s*\(/, // expect(...) in any of its chained forms
  /\bassert(?:\.\w+)?\s*\(/, // node:assert and assert.throws
  /\bshould\b\s*\./, // chai-style, present in older suites
]

// `helpers` closes the gap the comment above names: a helper asserting on the caller's behalf. Only
// names the collector found asserting in their own body count, so a helper that merely arranges
// (`holdFieldDisabledWithValue`) still leaves a test bare.
export function hasAssertion(source: string, helpers: readonly string[] = []): boolean {
  if (ASSERTION_FORMS.some((form) => form.test(source))) return true
  return helpers.some((name) => new RegExp(`(?<![\\w$.])${escapeRegExp(name)}\\s*\\(`).test(source))
}

const verdict = (passed: boolean, detail: string): GateVerdict => ({
  gate: 'test-hygiene',
  passed,
  detail,
  source: 'local',
})

export function testHygieneVerdict(e: HygieneEvidence): GateVerdict {
  const unreadable = e.tests.filter((t) => typeof t.body !== 'string').map((t) => t.file)
  if (unreadable.length > 0) {
    return verdict(false, `test source(s) could not be read: ${unreadable.join(', ')}`)
  }

  const bare = e.tests.filter((t) => !hasAssertion(t.body, t.assertionHelpers)).map((t) => t.name)
  if (bare.length > 0) {
    return verdict(false, `test(s) carry no assertion: ${bare.join(', ')}`)
  }

  if (e.excludedFromRun.length > 0) {
    return verdict(
      false,
      `test(s) still exist but no longer run, excluded by a pattern or runner configuration: ` +
        e.excludedFromRun.join(', '),
    )
  }

  const unticketed = e.newMarkers.filter((m) => m.ticket === null)
  if (unticketed.length > 0) {
    const named = unticketed.map((m) => `${m.marker} in ${m.file}`).join(', ')
    return verdict(false, `new marker(s) reference no ticket: ${named}`)
  }

  if (e.excludedNotMeasured !== undefined) {
    return verdict(
      true,
      `${e.tests.length} test(s) assert and carry no unticketed marker; whether a test still ` +
        `exists and no longer runs: not measured (${e.excludedNotMeasured})`,
    )
  }
  return verdict(true, `${e.tests.length} test(s) assert, run, and carry no unticketed marker`)
}
