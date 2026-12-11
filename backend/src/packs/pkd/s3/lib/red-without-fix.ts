// Gate `red-without-fix` (K-142, K-342, F-187): proof, not a claim, that the change is what makes its
// tests pass. The qa runner takes the production part of the change back, keeps the tests, and runs
// the accepted scenarios and declared red-run tests on that tree; its report.json is read here.
// Copied from the old harness/gate/discipline/red-without-fix.ts (the pure verdict and the report
// reader); the runner half lives with the RuntimeProfile command `test-new`.
const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === 'string')

export interface SpecProof {
  id: string
  /** At least one of the spec's scenarios failed without the fix. */
  proven: boolean
  /** The scenarios a failure line named. */
  failed: string[]
  /**
   * Written by reports before L-0333: the run failed without executing any test and that was taken
   * as a proof of every spec. Kept so those reports still read back; no run sets it any more.
   */
  asWhole?: true
  /**
   * The acceptance run executed no test at all (the tree did not compile, the runner did not
   * start): it proves nothing about the scenarios and finds nothing against them. `proven` is false,
   * and the gate does not pass on it.
   */
  undecided?: true
  /**
   * Why the spec is undecided, or, proven, that a scenario's test does not compile without the
   * change (`compileErrorWhy`); named in the verdict.
   */
  why?: string
}

export interface TestProof {
  file: string
  /** The test failed without the fix. */
  red: boolean
  /** No per-file command: one run of the whole test command decided every declared test. */
  collective?: true
  /**
   * The run proves nothing about the test and finds nothing against it: one run of the whole suite
   * failed without naming this file, or this file's own run never got to a failing test of its own.
   * `red` is false; the verdict names it apart from a test that passed.
   */
  undecided?: true
  /**
   * Why the test is undecided, or, red, that it does not compile without the change
   * (`compileErrorWhy`); named in the verdict.
   */
  why?: string
}

/** What the gate found, carried beside the gates in `result.json`. */
export interface RedWithoutFixReport {
  /** The production paths taken back. */
  production: string[]
  specs: SpecProof[]
  tests: TestProof[]
  /** Added type-only production files the tree without the fix kept (`typeOnlySource`). */
  kept?: string[]
}

/** The gate's verdict on a report. */
export interface RedWithoutFixVerdict {
  passed: boolean
  detail: string
}

const COLLECTIVE_WHY =
  'one run of the whole test command failed without naming it, and the profile declares no ' +
  'per-file command'

/** The gate's verdict on a report. */
export function redWithoutFixVerdict(report: RedWithoutFixReport): RedWithoutFixVerdict {
  const { production, specs, tests } = report
  if (specs.length === 0 && tests.length === 0) {
    return {
      passed: true,
      detail: 'nothing to prove: no accepted scenario and no declared red-run test',
    }
  }
  if (production.length === 0) {
    return {
      passed: false,
      detail:
        'the change has no production part to take back, so none of its scenarios or tests can ' +
        'fail without it',
    }
  }
  const undecided = tests.filter((t) => t.undecided)
  const decided = tests.filter((t) => !t.undecided)
  // Every spec needs a scenario that failed; an undecided spec has none, so it fails the gate too,
  // named for what it is rather than as a scenario that passed.
  const reds = [
    ...specs
      .filter((s) => !s.proven && !s.undecided)
      .map((s) => `scenario passes without the change: ${s.id}`),
    ...specs
      .filter((s) => s.undecided)
      .map((s) => `scenarios not decided: ${s.id} (${s.why ?? 'the run executed none of them'})`),
    ...decided.filter((t) => !t.red).map((t) => `test passes without the change: ${t.file}`),
  ]
  const undecidedWhy = undecided.map((t) => `${t.file}: ${t.why ?? COLLECTIVE_WHY}`).join('; ')
  // Declared tests only, every one undecided: nothing failed without the change at all. Zero
  // decided evidence is no proof (AIWB-9, qa 287 and 288: "0 spec(s) and 0 test(s) fail without
  // the change" passed); it fails the gate (L-0333).
  if (specs.length === 0 && decided.length === 0) {
    reds.push('no declared test was decided, so nothing was shown to fail without the change')
  }
  const notes: string[] = []
  if (specs.some((s) => s.asWhole)) {
    notes.push('the scenarios failed as a whole (the run executed none of them)')
  }
  const compiled = [
    ...specs.filter((s) => s.proven && s.why).map((s) => `${s.id}: ${s.why}`),
    ...decided.filter((t) => t.red && t.why).map((t) => `${t.file}: ${t.why}`),
  ]
  if (compiled.length > 0) {
    notes.push(`proven by compile errors (${compiled.join('; ')})`)
  }
  if (decided.some((t) => t.collective)) {
    notes.push('the declared tests were decided by one run of the test command')
  }
  if (undecided.length > 0) {
    notes.push(`${undecided.length} declared test(s) not decided (${undecidedWhy})`)
  }
  const kept = report.kept ?? []
  const taken =
    `${production.length} production file(s) taken back` +
    (kept.length > 0 ? `, ${kept.length} added type-only file(s) kept` : '')
  if (reds.length > 0) {
    return {
      passed: false,
      detail: `${reds.join('; ')} (${taken})` + (notes.length > 0 ? `; ${notes.join('; ')}` : ''),
    }
  }
  return {
    passed: true,
    detail:
      `${specs.length} spec(s) and ${decided.length} test(s) fail without the change (${taken})` +
      (notes.length > 0 ? `; ${notes.join('; ')}` : ''),
  }
}

/** A report as read back from `result.json`, or `null` for anything that is not one. */
export function parseRedWithoutFixReport(raw: unknown): RedWithoutFixReport | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const v = raw as Record<string, unknown>
  if (!isStringArray(v.production) || !Array.isArray(v.specs) || !Array.isArray(v.tests)) {
    return null
  }
  const specs: SpecProof[] = []
  for (const s of v.specs as unknown[]) {
    const spec = parseSpecProof(s)
    if (spec === null) return null
    specs.push(spec)
  }
  const tests: TestProof[] = []
  for (const t of v.tests as unknown[]) {
    const test = parseTestProof(t)
    if (test === null) return null
    tests.push(test)
  }
  if (v.kept !== undefined && !isStringArray(v.kept)) return null
  return {
    production: [...v.production],
    specs,
    tests,
    ...(v.kept === undefined ? {} : { kept: [...v.kept] }),
  }
}

function parseSpecProof(s: unknown): SpecProof | null {
  const spec = (s ?? {}) as Record<string, unknown>
  if (typeof spec.id !== 'string' || typeof spec.proven !== 'boolean') return null
  if (!isStringArray(spec.failed)) return null
  return {
    id: spec.id,
    proven: spec.proven,
    failed: [...spec.failed],
    ...(spec.asWhole === true ? { asWhole: true as const } : {}),
    ...(spec.undecided === true ? { undecided: true as const } : {}),
    ...(typeof spec.why === 'string' ? { why: spec.why } : {}),
  }
}

function parseTestProof(t: unknown): TestProof | null {
  const test = (t ?? {}) as Record<string, unknown>
  if (typeof test.file !== 'string' || typeof test.red !== 'boolean') return null
  return {
    file: test.file,
    red: test.red,
    ...(test.collective === true ? { collective: true as const } : {}),
    ...(test.undecided === true ? { undecided: true as const } : {}),
    ...(typeof test.why === 'string' ? { why: test.why } : {}),
  }
}
