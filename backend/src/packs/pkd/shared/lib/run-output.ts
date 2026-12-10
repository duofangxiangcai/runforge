/**
 * Reading a test run's printed output: which lines report a failure, whether the run got as far as
 * executing tests, and whether a line names a scenario or a file. Shared by gate `red-without-fix`
 * (`red-without-fix.ts`), which attributes the failures of the tree without the fix, and by the
 * baseline of gate `accepted` (`runner/baseline.ts`), which asks whether the base tree explains the
 * change's failures.
 *
 * Output formats differ per runner, so this reads the acceptance bindings (Karma, cucumber-js,
 * pytest-bdd, Maven Surefire for JUnit) and the common unit runners (jest, vitest, mocha) by their
 * usual lines, and every answer it cannot give leans to the side that proves less.
 *
 * Every reader takes the output without its terminal control sequences (`stripTerminalEscapes`):
 * Karma rewrites its progress line in place (`ESC[1A ESC[2K` before every FAILED line) and pytest
 * and mocha colour their summaries, which read raw became a `1a_2k_` prefix of every normalised line
 * and hid a summary anchored at the start of its line (the 2026-10-16 run of ticket 151).
 */
const CSI = new RegExp(String.raw`(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]`, 'g')
const stripTerminalEscapes = (text: string): string => text.replace(CSI, '')

/**
 * Lowercase, every run of anything but letters and digits one `_`: a scenario name, a Karma title,
 * a cucumber `Scenario:` line and pytest-bdd's `test_<name>` read alike.
 */
export const normalised = (s: string) =>
  trimUnderscores(s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_'))

// `.replace(/^_+|_+$/g, '')` as a scan from both ends: the regex is quadratic on a long run of `_`
// that does not reach the end, and the output it reads is a test runner's, of any length.
function trimUnderscores(s: string): string {
  let start = 0
  let end = s.length
  while (start < end && s[start] === '_') start++
  while (end > start && s[end - 1] === '_') end--
  return s.slice(start, end)
}

// A word of failure, or Maven Surefire's per-test `<<< ERROR!` for a test that threw.
// node:test's TAP reporter marks a failing test `not ok 3 - <name>`, with no word of failure.
const FAILURE_WORD = /\bfail(ed|ure|ures|ing|s)?\b|✗|✘|✖|<<<\s*error!|^\s*not ok\b/i
// cucumber-js lists the failed scenarios under a header, one numbered line each, which carries no
// word of failure itself. The older formatters print `Failures:` (and `Warnings:` for undefined
// ones), each line `1) Scenario: <name> # <uri>`; 13 prints through @cucumber/pretty-formatter, one
// `<Status> scenarios:` header per non-passing status (failed, ambiguous, undefined, pending,
// unknown), each line `  1) <name> # <uri>`. The block ends at the summary line.
// Maven Surefire lists the failing tests under `Results:` the same way, `[ERROR] Failures:` and
// `[ERROR] Errors:`, one `[ERROR]   Class.method:<line> <message>` each; that block ends at the
// first `[INFO]` line.
const FAILURE_BLOCK =
  /^\s*(failures|warnings|(failed|ambiguous|undefined|pending|unknown)\s+scenarios|\[error\]\s+(failures|errors))\s*:\s*$/i
const SUMMARY_LINE = /^\s*\d+\s+scenarios?\b|^\s*\[info\]/i
// Surefire's `Time elapsed: 0.08 s` (and the `-- ` before it in Surefire 3), which differs from run
// to run: kept, it would tell the same failure of two runs apart. The whitespace before it is left
// to `normalised`, which turns any run of it into one `_`.
const ELAPSED = /(?:--\s*)?time elapsed:\s*[\d.,]+\s*s\b/gi

/** The lines of a run's output that report a failure, normalised. */
export function failureLines(output: string): string[] {
  const lines: string[] = []
  let inBlock = false
  for (const line of stripTerminalEscapes(output).split(/\r?\n/)) {
    if (FAILURE_BLOCK.test(line)) {
      inBlock = true
      continue
    }
    if (SUMMARY_LINE.test(line)) inBlock = false
    if (inBlock || FAILURE_WORD.test(line)) lines.push(normalised(line.replace(ELAPSED, '')))
  }
  return lines
}

// The summary lines by which a runner says it executed at least one test.
// `HS` is whitespace that does not end a line (`\s` minus `\n`, `\r`, `\u2028`, `\u2029`, the
// characters `.` stops at and `^`/`$` see under `m`), `LE` a line end: a leading `\s*` after `^`
// re-scanned a run of blank lines from every line start in it (quadratic), and these forms match
// exactly the same text.
const HS = '[\\t\\v\\f \\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000\\ufeff]'
const LE = '[\\n\\r\\u2028\\u2029]'
const RAN_TESTS = [
  // Karma: `Executed 12 of 12 (1 FAILED)`.
  /\bexecuted\s+[1-9]\d*\s+of\s+\d+/i,
  // cucumber-js: `3 scenarios (1 failed, 2 passed)`.
  new RegExp(`^${HS}*[1-9]\\d*\\s+scenarios?\\s*\\(`, 'im'),
  // pytest: `==== 1 failed, 4 passed in 0.31s ====`.
  new RegExp(`^=+\\s.*\\b[1-9]\\d*\\s+(passed|failed)\\b.*=${HS}*$`, 'im'),
  // jest and vitest: `Tests:  1 failed, 4 passed, 5 total`, `Tests  1 failed | 4 passed (5)`.
  new RegExp(`^${HS}*tests:?\\s(?:${HS}*${LE})*.*\\b[1-9]\\d*\\s+(passed|failed)\\b`, 'im'),
  // mocha: `  4 passing`, `  1 failing`.
  new RegExp(`^${HS}*[1-9]\\d*\\s+(passing|failing)\\b`, 'im'),
]

// Maven Surefire (the `junit` binding): `Tests run: 3, Failures: 0, Errors: 0, Skipped: 1`, once
// per test class and once per module under `Results:`. A test it ran is one it did not skip.
const SUREFIRE_SUMMARY =
  /\btests run:\s*(\d+),\s*failures:\s*\d+,\s*errors:\s*\d+,\s*skipped:\s*(\d+)/gi

// The tests each Surefire summary of the output counts as executed (run minus skipped).
const surefireExecuted = (plain: string): number[] =>
  [...plain.matchAll(SUREFIRE_SUMMARY)].map((m) => Number(m[1]) - Number(m[2]))

/**
 * Whether the run executed at least one test. A run that failed without getting there (the tree did
 * not compile, the runner did not start) says nothing about any single test; one that got there
 * and failed did so through tests it names.
 */
export function testsRan(output: string): boolean {
  const plain = stripTerminalEscapes(output)
  return (
    RAN_TESTS.some((re) => re.test(plain)) ||
    surefireExecuted(plain).some((n) => n > 0) ||
    nodeTestsExecuted(plain) > 0
  )
}

// node:test (`node --test`): `# tests 4` under the TAP reporter, `ℹ tests 4` under the spec reporter.
const NODE_TEST_SUMMARY = new RegExp(`^${HS}*(?:#|ℹ)${HS}*tests${HS}+(\\d+)${HS}*$`, 'm')
// A test file node:test could not run (a module it requires is missing, a syntax error of its own):
// node counts it as one failing test named after the file. TAP gives that test an `exitCode:` (the
// child process's) and `error: 'test failed'`, which no test of the file's own carries; the spec
// reporter prints it as `✖ <file> (<ms>)` before its `✖ failing tests:` list.
const NODE_TAP_TEST = /^not ok\s+\d+\s+-\s+(.+?)\s*$/
const NODE_TAP_EXIT = /^\s+exitCode:\s*-?\d+\s*$/
const NODE_SPEC_FILE = /^\s*✖\s+(\S+\.(?:c|m)?[jt]sx?)\s+\(\d/
const NODE_SPEC_FAILING_LIST = /^\s*✖\s+failing tests:\s*$/

/**
 * The test files node:test reports as failed without running a test of their own (live test
 * 2026-11-16, #27): node's synthetic file-named failure. Empty for any other runner.
 */
export function nodeUnloadedFiles(output: string): string[] {
  const plain = stripTerminalEscapes(output)
  if (!NODE_TEST_SUMMARY.test(plain)) return []
  const files: string[] = []
  let lastFailed: string | null = null
  for (const line of plain.split(/\r?\n/)) {
    if (NODE_SPEC_FAILING_LIST.test(line)) break
    const tap = NODE_TAP_TEST.exec(line)
    if (tap) lastFailed = tap[1]
    else if (/^(?:ok|not ok)\s+\d+/.test(line)) lastFailed = null
    if (lastFailed !== null && NODE_TAP_EXIT.test(line)) {
      files.push(lastFailed)
      lastFailed = null
    }
    const spec = NODE_SPEC_FILE.exec(line)
    if (spec) files.push(spec[1])
  }
  return files
}

// The tests node:test executed of their own: its summary's count without the files it could not
// run, which it counts as tests. 0 when the output carries no node:test summary.
function nodeTestsExecuted(plain: string): number {
  const summary = NODE_TEST_SUMMARY.exec(plain)
  return summary ? Number(summary[1]) - nodeUnloadedFiles(plain).length : 0
}

// The summary lines by which a runner says it executed no test at all.
const RAN_NO_TESTS = [
  // Karma: `Executed 0 of 0 SUCCESS`.
  /\bexecuted\s+0\s+of\s+\d+/i,
  // cucumber-js: `0 scenarios`.
  new RegExp(`^${HS}*0\\s+scenarios?\\b`, 'im'),
  // Maven Surefire under `-Dsurefire.failIfNoSpecifiedTests=false`, for a module no test matched.
  /\bno tests to run\b/i,
]

/**
 * Whether the run says it executed no test: a summary that counts zero (or only skipped tests) and
 * none that counts one. A command that exits 0 this way ran no scenario, which is no pass for gate
 * `accepted` (a `-Dtest=` filter that matched nothing, a renamed class). An output this cannot read
 * is not taken for one, so a runner whose summary is not known here keeps passing on its exit code
 * as before.
 */
export function ranNoTests(output: string): boolean {
  if (testsRan(output)) return false
  const plain = stripTerminalEscapes(output)
  return surefireExecuted(plain).length > 0 || RAN_NO_TESTS.some((re) => re.test(plain))
}

/**
 * Whether a normalised line carries a normalised name as whole words: `keep_the_street` is in
 * `addressstep_keep_the_street_failed`, not in `keep_the_streetlights_on_failed`.
 */
export function namesWhole(line: string, name: string): boolean {
  if (name === '') return false
  return (
    line === name ||
    line.startsWith(`${name}_`) ||
    line.endsWith(`_${name}`) ||
    line.includes(`_${name}_`)
  )
}

// A line that counts or times the run rather than naming what failed: `Executed 12 of 14 (2
// FAILED)`, `3 scenarios (1 failed, 2 passed)`, `Tests: 1 failed`. Its numbers change with every
// test the change adds, so it never tells two runs' failures apart.
// Matched on the normalised line with its `_` read as spaces.
const COUNT_LINES = [
  /\bexecuted \d+ of \d+\b/,
  /^\d+ (scenarios?|steps?)\b/,
  /^tests?\b.*\b\d+ (passed|failed|total)\b/,
  /^\d+ (passing|failing|pending)\b/,
  /\b\d+ (passed|failed)\b.*\bin \d/,
  /\btests run \d+ failures \d+ errors \d+ skipped \d+\b/,
  // node:test's summary, `# fail 1` / `ℹ fail 1` (`ℹ` is a letter, so it stays in the line).
  /^(ℹ )?(tests|suites|pass|fail|cancelled|skipped|todo) \d+$/,
]
const isCountLine = (line: string) => {
  const words = line.replaceAll('_', ' ')
  return COUNT_LINES.some((re) => re.test(words))
}

// A line by which the build, not a test, failed: TypeScript's `error TS2339`, webpack's `Module
// build failed`, the Angular CLI's `Build failed`, and the usual "failed to compile". Matched like
// the count lines.
const BUILD_LINES = [
  /\berror ts\d+\b/,
  /\bmodule build failed\b/,
  /\bbuild failed\b/,
  /\bfailed to compile\b/,
  /\bcompilation failed\b/,
  // Maven's compiler plugin: `COMPILATION ERROR :`, `... testCompile ...: Compilation failure`.
  /\bcompilation (failure|error)\b/,
]
const isBuildLine = (line: string) => {
  const words = line.replaceAll('_', ' ')
  return BUILD_LINES.some((re) => re.test(words))
}

/** Whether any line of the output reports a build or compile error rather than a test's failure. */
export function buildFailed(output: string): boolean {
  return stripTerminalEscapes(output)
    .split(/\r?\n/)
    .some((line) => isBuildLine(normalised(line)))
}

/**
 * The failure lines that name a failing test: every failure line except counts, timings and build
 * errors. A run of one spec file prints these only for its own tests.
 */
export function testFailureLines(output: string): string[] {
  return failureLines(output).filter((line) => !isCountLine(line) && !isBuildLine(line))
}

/**
 * Whether the base tree's run explains every failure of the change's run: both failed, the change's
 * run executed tests, and each line of it that reports a failure (counts and timings aside) is
 * reported by the base run as well. A failure only the change has, a change run that never got to
 * its tests, or one that reports no failure line at all is not explained.
 */
export function failuresExplainedByBase(
  change: { passed: boolean; output: string },
  base: { passed: boolean; output: string },
): boolean {
  if (change.passed || base.passed || !testsRan(change.output)) return false
  const named = (output: string) => failureLines(output).filter((line) => !isCountLine(line))
  const lines = named(change.output)
  const onBase = new Set(named(base.output))
  return lines.length > 0 && lines.every((line) => onBase.has(line))
}
