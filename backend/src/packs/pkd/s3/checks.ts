// S3 `qa` Checks (PKD §5.5, §6.3). Ported from the old station 3 (phases/test-write-path, differential
// disposition, evidence security / exploration / visual), gate/discipline (red-without-fix, run-output,
// path-kinds) and workflow/ci-verdict. Each takes prefetched facts and the Check's own Artifacts and
// returns a Verdict; workspace Checks read the runner's `core.command-run@1` (report.json + output).
import { canonicalJson } from '../../../visit/ph/sdk'
import type {
  CheckInput,
  CheckManifest,
  CheckPlugin,
  CheckResult,
  FactTypeName,
  JsonValue,
} from '../../../visit/ph/sdk'
import { SPEC_BUNDLE, type SpecBundle } from '../s0/compiler'
import { artifactBody, contentOf, fact, manifestOf, verdict, type RedSpec } from '../../lib/plugin'
import {
  classesOf,
  commandRun,
  diffFiles,
  ledgerEntries,
  policyOf,
  printedOf,
  reportOf,
  type CommandRun,
  type DiffFile,
} from './lib/facts'
import { isCiPath, isManifestPath, isTestConfigPath, isTestPath } from '../shared/lib/path-kinds'
import {
  parseRedWithoutFixReport,
  redWithoutFixVerdict,
  type RedWithoutFixReport,
} from './lib/red-without-fix'
import { ranNoTests, testFailureLines, testsRan } from '../shared/lib/run-output'
import type { CiCauseRecord } from './lib/ports'

const m = (id: string) => manifestOf<CheckManifest>(id)
export const ACCEPTED_TESTS = 'pkd.accepted-tests@1'
export const VISUAL_BASELINE = 'pkd.visual-baseline@1'

const notRun = (
  reason: 'unparsable' | 'undecided' | 'not-implemented',
  message: string,
): CheckResult => ({
  kind: 'notRun',
  reason,
  detail: { message },
})
const noRun = (): CheckResult => notRun('undecided', 'no command-run record reached the check')

// ---------------- phase ci-first
// K-339, F-184: only a conclusive cause arrives (the Source fails otherwise). green passes; code is red
// with fault implementation (→ S2 without a Workspace).
export const CI_VERDICT: CheckPlugin = {
  manifest: m('pkd/check/ci-verdict'),
  evaluate(input) {
    const r = contentOf<CiCauseRecord>(input.facts, 'pkd.ci-cause@1')
    if (!r) return notRun('undecided', 'no CI cause for the MR head')
    if (r.cause === 'green') return verdict(this.manifest.id, 'implementation', [])
    if (r.cause !== 'code') return notRun('undecided', `CI cause ${r.cause} decides nothing`)
    const failed = r.jobs.filter((j) => j.status === 'failed')
    return verdict(this.manifest.id, 'implementation', [
      {
        category: `ci-code:${r.pipelineId}`,
        title: `CI pipeline ${r.pipelineId} is red because of the code at ${r.sha.slice(0, 12)}`,
        detail: failed.length
          ? `failed jobs: ${failed.map((j) => `${j.name}${j.errorKind ? ` (${j.errorKind})` : ''}`).join(', ')}`
          : 'CIO attributed the red to the code',
        reproduction: {
          kind: 'steps',
          steps: [
            `open pipeline ${r.pipelineId} at ${r.sha}`,
            ...failed.map((j) => `job ${j.name}: ${j.status}`),
          ],
        },
      },
    ])
  },
}

// ---------------- phase integration
interface ScenarioRow {
  name: string
  specId?: string
  status: string
  message?: string
}

/** K-342: the acceptance files proven by scenarios; nothing executed proves nothing (K-142). */
export function acceptanceVerdict(id: string, run: CommandRun): CheckResult {
  const report = reportOf<{ scenarios?: ScenarioRow[] }>(run)
  const printed = printedOf(run)
  if (report && Array.isArray(report.scenarios)) {
    const ran = report.scenarios.filter((s) => s.status !== 'skipped')
    if (ran.length === 0) return notRun('undecided', 'the acceptance run executed no scenario')
    const reds: RedSpec[] = ran
      .filter((s) => s.status !== 'passed')
      .map((s) => ({
        category: `scenario:${s.specId ?? ''}:${s.name}`,
        title: `acceptance scenario ${s.status}: ${s.name}`,
        detail:
          s.message ?? `scenario "${s.name}"${s.specId ? ` of ${s.specId}` : ''} ended ${s.status}`,
        reproduction: {
          kind: 'command',
          command: [run.profileKey],
          ref: run.ref,
          expect: `scenario "${s.name}" passes`,
        },
      }))
    return verdict(id, 'implementation', reds)
  }
  if (run.exitCode === 0) {
    return ranNoTests(printed)
      ? notRun('undecided', 'the acceptance run executed no scenario')
      : verdict(id, 'implementation', [])
  }
  if (!testsRan(printed))
    return notRun('undecided', 'the acceptance run failed before executing a scenario')
  const lines = testFailureLines(printed)
  return verdict(id, 'implementation', [
    {
      category: 'acceptance-red',
      title: `the acceptance run exited ${run.exitCode}`,
      detail: lines.slice(0, 20).join('\n') || 'no failure line named a scenario',
      reproduction: { kind: 'command', command: [run.profileKey], ref: run.ref, expect: 'exit 0' },
    },
  ])
}

export const ACCEPTANCE_SCENARIOS: CheckPlugin = {
  manifest: m('pkd/check/acceptance-scenarios'),
  evaluate(input) {
    const run = commandRun(input.facts)
    return run ? acceptanceVerdict(this.manifest.id, run) : noRun()
  },
}

// ---------------- phase spec-tests
type AcceptedTests = {
  tests?: Array<{ path: string }>
  files?: string[]
  refusals?: Array<{ entry: string; reason: string }>
}

/** Every path the spec-test Agent handed back (accepted or not), from the station's own Artifact. */
function handedBack(input: Pick<CheckInput, 'artifacts' | 'facts'>): string[] | null {
  const a = artifactBody<AcceptedTests>(input, ACCEPTED_TESTS)
  if (!a) return null
  return [...new Set([...(a.files ?? []), ...(a.tests ?? []).map((t) => t.path)])]
}
const noDeliverable = (): CheckResult =>
  notRun('unparsable', `no ${ACCEPTED_TESTS} artifact listed what the Agent wrote`)

const DEPENDENCY_DIR = /(^|\/)node_modules(\/|$)/
// K-343, F-188: manifests, lockfiles, node_modules and the policy's protected paths stay untouched.
export function protectedPathReds(
  paths: readonly string[],
  protectedGlobs: (p: string) => boolean,
): RedSpec[] {
  return paths
    .filter((p) => isManifestPath(p) || DEPENDENCY_DIR.test(p) || protectedGlobs(p))
    .map((p) => ({
      category: 'protected-path',
      path: p,
      title: `the qa Agent wrote a protected path: ${p}`,
      detail: `${p} is a manifest, lockfile, dependency directory or protected path; station 3 writes tests only`,
    }))
}

export const PROTECTED_PATHS: CheckPlugin = {
  manifest: m('pkd/check/protected-paths'),
  evaluate(input) {
    const paths = handedBack(input)
    if (!paths) return noDeliverable()
    const policy = policyOf(input.facts)
    return verdict(
      this.manifest.id,
      'tests',
      protectedPathReds(paths, (p) => classesOf({ path: p } as DiffFile, policy).has('protected')),
    )
  },
}

const TEST_FILE =
  /\.(spec|test)\.[cm]?[tj]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$|\.feature$|Test\.(java|kt)$/
const PROTECTED_SEGMENT = /^(\.git|\.github|\.gitlab|node_modules)$/

/** The old O-24 write path: only relative test files inside the workspace, nothing protected. */
export function restrictToTests(paths: readonly string[]): Array<{ path: string; reason: string }> {
  const refused: Array<{ path: string; reason: string }> = []
  for (const path of paths) {
    const segments = path.split('/')
    if (path.startsWith('/') || path.includes('\\') || segments.includes('..'))
      refused.push({ path, reason: 'path-escapes-the-workspace' })
    else if (segments.some((s) => PROTECTED_SEGMENT.test(s)))
      refused.push({ path, reason: 'protected-location' })
    else if (!TEST_FILE.test(path) && !isTestPath(path))
      refused.push({ path, reason: 'not-a-test-file' })
  }
  return refused
}

// K-343: station 3 writes test paths only (writableScope `workspace`).
export const TEST_WRITE_PATH: CheckPlugin = {
  manifest: m('pkd/check/test-write-path'),
  evaluate(input) {
    const paths = handedBack(input)
    if (!paths) return noDeliverable()
    return verdict(
      this.manifest.id,
      'tests',
      restrictToTests(paths).map((r) => ({
        category: `write-path:${r.reason}`,
        path: r.path,
        title: `${r.reason}: ${r.path}`,
        detail: `station 3 may write only test files; ${r.path} is refused (${r.reason})`,
      })),
    )
  },
}

type BaseRow = { file: string; name?: string; status: string }
/** The tests the merge-base run reports green (the accepted-tests Compiler refuses them, K-341). */
export function greenOnBase(run: CommandRun): BaseRow[] | null {
  const r = reportOf<{ tests?: BaseRow[] }>(run)
  if (!r || !Array.isArray(r.tests)) return null
  return r.tests.filter((t) => t.status === 'passed')
}

// K-341, F-186: a new test must be red on the merge base. A test green there is refused per test by
// the Compiler, not a phase red; nothing executed proves nothing.
export const RED_ON_MERGE_BASE: CheckPlugin = {
  manifest: m('pkd/check/red-on-merge-base'),
  evaluate(input) {
    const run = commandRun(input.facts)
    if (!run) return noRun()
    const r = reportOf<{ tests?: BaseRow[] }>(run)
    if (!r || !Array.isArray(r.tests))
      return notRun('unparsable', 'the merge-base run wrote no readable report.json')
    if (r.tests.length === 0 || r.tests.every((t) => t.status === 'skipped'))
      return notRun('undecided', 'the merge-base run executed no new test')
    const green = r.tests.filter((t) => t.status === 'passed')
    return verdict(this.manifest.id, 'tests', [], [], {
      advisory: green.map((t) => ({
        category: `green-on-base:${t.file}:${t.name ?? ''}`,
        path: t.file,
        title: `new test passes on the merge base and is refused: ${t.name ?? t.file}`,
      })),
    })
  },
}

/** The report narrowed to this ticket's specs (K-342: only the ticket's own specs are proven). */
export function ownSpecs(
  report: RedWithoutFixReport,
  specIds: ReadonlySet<string> | null,
): RedWithoutFixReport {
  return specIds ? { ...report, specs: report.specs.filter((s) => specIds.has(s.id)) } : report
}

// K-142, K-342, F-187: the change is what makes its tests pass.
export function redWithoutFixResult(
  id: string,
  run: CommandRun,
  specIds: ReadonlySet<string> | null,
): CheckResult {
  const raw = reportOf<unknown>(run)
  const parsed = raw === null ? null : parseRedWithoutFixReport(raw)
  if (!parsed) return notRun('unparsable', 'the red-without-fix run wrote no readable report.json')
  const report = ownSpecs(parsed, specIds)
  const decided = report.specs.some((s) => !s.undecided) || report.tests.some((t) => !t.undecided)
  if ((report.specs.length > 0 || report.tests.length > 0) && !decided) {
    return notRun(
      'undecided',
      'the tree without the fix executed nothing that decides a spec or a test',
    )
  }
  const v = redWithoutFixVerdict(report)
  if (v.passed) return verdict(id, 'tests', [])
  // No production part to take back: the change itself is missing (implementation); otherwise the
  // tests do not prove the change (tests).
  const fault = report.production.length === 0 ? 'implementation' : 'tests'
  const reds: RedSpec[] = v.detail
    .split('; ')
    .filter((s) => /passes without|not decided|no declared test|no production part/.test(s))
    .map((s) => ({
      category: `red-without-fix:${s.slice(0, 80)}`,
      title: s.slice(0, 200),
      detail: v.detail,
    }))
  return verdict(
    id,
    fault,
    reds.length
      ? reds
      : [{ category: 'red-without-fix', title: v.detail.slice(0, 200), detail: v.detail }],
  )
}

export const RED_WITHOUT_FIX: CheckPlugin = {
  manifest: m('pkd/check/red-without-fix'),
  evaluate(input) {
    const run = commandRun(input.facts)
    if (!run) return notRun('undecided', 'nothing was executed on the tree without the fix')
    const spec = artifactBody<SpecBundle>(input, SPEC_BUNDLE)
    return redWithoutFixResult(
      this.manifest.id,
      run,
      spec ? new Set(spec.specs.map((s) => s.id)) : null,
    )
  },
}

// K-351, F-196: an acceptance scenario with no derivable expected value is a question, not a red.
const THEN_VALUE = /^\s*(then|and|but)\b.*("[^"]+"|'[^']+'|<[^>]+>|\b\d+(\.\d+)?\b)/i
export function underivable(spec: SpecBundle): Array<{ specId: string; name: string }> {
  return spec.acceptance
    .filter((a) => a.literalExpected === null && !a.steps.some((s) => THEN_VALUE.test(s)))
    .map((a) => ({ specId: a.specId, name: a.name }))
}

export const EXPECTED_DERIVABLE: CheckPlugin = {
  manifest: m('pkd/check/expected-derivable'),
  evaluate(input) {
    const spec = artifactBody<SpecBundle>(input, SPEC_BUNDLE)
    if (!spec) return notRun('unparsable', `no ${SPEC_BUNDLE} reached the check`)
    return verdict(this.manifest.id, 'spec', [], [], {
      advisory: underivable(spec).map((u) => ({
        category: `expected:${u.specId}:${u.name}`,
        path: u.specId,
        kind: 'question' as const,
        title: `${u.specId} "${u.name}": no expected value can be derived`,
        detail: `scenario "${u.name}" of ${u.specId} states no literal expected value and no Then step with a value; which outcome is correct?`,
        reproduction: {
          kind: 'citation' as const,
          artifact: SPEC_BUNDLE,
          path: u.specId,
          quote: u.name,
        },
      })),
    })
  },
}

// ---------------- phase diff
const stem = (p: string): string =>
  (p.split('/').pop() ?? p).replace(/(\.(spec|test|e2e|cy))?\.[^.]+$/, '').toLowerCase()
const isSideFile = (p: string) =>
  isCiPath(p) || isManifestPath(p) || isTestConfigPath(p) || /\.(md|txt|adoc)$/i.test(p)

/**
 * Phase 2 (old UC-S3-6 differential disposition): none may stay silent. A changed production file is
 * disposed by a changed test of the same stem or by a spec that names it; any other is a spec gap,
 * a level-3 question (fault spec), never parked.
 */
export function undisposed(files: readonly DiffFile[], spec: SpecBundle | null): string[] {
  const tests = new Set(files.filter((f) => isTestPath(f.path)).map((f) => stem(f.path)))
  const specText = spec
    ? [...spec.specs.map((s) => s.body), ...spec.acceptance.flatMap((a) => a.steps)]
        .join('\n')
        .toLowerCase()
    : ''
  return files
    .filter((f) => f.status !== 'deleted' && !isTestPath(f.path) && !isSideFile(f.path))
    .map((f) => f.path)
    .filter((p) => !tests.has(stem(p)) && !(stem(p).length > 2 && specText.includes(stem(p))))
}

export const DIFF_DISPOSITION: CheckPlugin = {
  manifest: m('pkd/check/diff-disposition'),
  evaluate(input) {
    const files = diffFiles(input.facts)
    if (!files) return notRun('unparsable', 'no classified diff reached the check')
    const spec = artifactBody<SpecBundle>(input, SPEC_BUNDLE)
    return verdict(this.manifest.id, 'spec', [], [], {
      advisory: undisposed(files, spec).map((p) => ({
        category: 'undisposed',
        path: p,
        kind: 'question' as const,
        title: `the change to ${p} is covered by no test and named by no spec`,
        detail: `${p} changed; no changed test of the same name exercises it and no spec of this ticket names it. Which spec requires this behaviour?`,
      })),
    })
  },
}

export interface Impact {
  files: number
  lines: number
  modules: string[]
  classes: Record<string, number>
}
// K-349, F-196: the impact surface, computed here and read by S4 (Ledger impact-grading).
export function impactOf(files: readonly DiffFile[], policy: ReturnType<typeof policyOf>): Impact {
  const classes: Record<string, number> = {}
  const modules = new Set<string>()
  let lines = 0
  for (const f of files) {
    lines += (f.added ?? 0) + (f.removed ?? 0)
    const parts = f.path.split('/')
    modules.add(parts.length > 2 ? parts.slice(0, 2).join('/') : parts[0])
    for (const c of classesOf(f, policy)) classes[c] = (classes[c] ?? 0) + 1
  }
  return { files: files.length, lines, modules: [...modules].sort(), classes }
}

export const IMPACT_SURFACE: CheckPlugin = {
  manifest: m('pkd/check/impact-surface'),
  evaluate(input) {
    const files = diffFiles(input.facts)
    if (!files) return notRun('unparsable', 'no classified diff reached the check')
    const impact = impactOf(files, policyOf(input.facts))
    return verdict(
      this.manifest.id,
      'implementation',
      [],
      [fact('pkd.impact@1' as FactTypeName, impact as unknown as JsonValue)],
    )
  },
}

type Iface = {
  id: string
  method?: string | null
  path?: string | null
  responses?: Array<{ outcome: string; json: string }>
  providerModule?: string | null
}
type PeerHead = { repo: string; sha?: string; contract?: { interfaces?: Iface[] } | null }
const shape = (i: Iface) =>
  canonicalJson({
    method: i.method ?? null,
    path: i.path ?? null,
    responses: (i.responses ?? []).map((r) => [r.outcome, r.json.replace(/\s+/g, '')]),
  })

/** K-350, F-197: each interface this consumer copies equals the provider's at the provider head. */
export function copyMismatches(
  own: readonly Iface[],
  peers: readonly PeerHead[],
): Array<{ id: string; repo: string | null; why: string }> {
  const out: Array<{ id: string; repo: string | null; why: string }> = []
  for (const i of own) {
    const holder = peers.find((p) => p.contract?.interfaces?.some((x) => x.id === i.id))
    const theirs = holder?.contract?.interfaces?.find((x) => x.id === i.id)
    if (!holder || !theirs)
      out.push({ id: i.id, repo: null, why: 'no provider head carries this interface' })
    else if (shape(theirs) !== shape(i))
      out.push({
        id: i.id,
        repo: holder.repo,
        why: `differs from the provider's copy at ${holder.sha ?? 'its head'}`,
      })
  }
  return out
}

export const CONTRACT_COPY_MATCH: CheckPlugin = {
  manifest: m('pkd/check/contract-copy-match'),
  evaluate(input) {
    const contract = artifactBody<{ interfaces?: Iface[] }>(input, 'pkd.contract@1')
    if (!contract) return notRun('unparsable', 'no pkd.contract@1 reached the check')
    const peersFact = contentOf<{ peers?: PeerHead[] } | PeerHead[]>(
      input.facts,
      'core.peer-heads@1',
    )
    const peers = Array.isArray(peersFact) ? peersFact : (peersFact?.peers ?? null)
    if (!peers) return notRun('undecided', 'no provider head was read')
    return verdict(
      this.manifest.id,
      'plan',
      copyMismatches(contract.interfaces ?? [], peers).map((x) => ({
        category: `contract-copy:${x.id}`,
        title: `interface ${x.id}: ${x.why}`,
        detail: `the consumer's copy of interface ${x.id} ${x.why}${x.repo ? ` (${x.repo})` : ''}`,
        reproduction: {
          kind: 'citation',
          artifact: 'pkd.contract@1',
          path: `## Interfaces/${x.id}`,
          quote: x.id,
        },
      })),
    )
  },
}

// ---------------- phase exploration (Agent, only when UI touched)
type Exploration = {
  executed?: boolean
  findings?: Array<{ id: string; page?: string; title: string; detail?: string; steps?: string[] }>
}
// K-144: a browser that gave no result is notRun('not-implemented'); a finding carries its steps.
export function explorationResult(id: string, run: CommandRun | null): CheckResult {
  const r = run ? reportOf<Exploration>(run) : null
  if (!r || r.executed !== true || !Array.isArray(r.findings))
    return notRun('not-implemented', 'the browser exploration gave no result')
  return verdict(
    id,
    'implementation',
    r.findings.map((f) => ({
      category: `exploration:${f.id}`,
      ...(f.page ? { path: f.page } : {}),
      title: f.title,
      detail: f.detail ?? f.title,
      reproduction: f.steps?.length
        ? { kind: 'steps', steps: f.steps }
        : { kind: 'steps', steps: [`open ${f.page ?? 'the changed page'}`, f.title] },
    })),
  )
}

export const EXPLORATION_FINDINGS: CheckPlugin = {
  manifest: m('pkd/check/exploration-findings'),
  evaluate(input) {
    return explorationResult(this.manifest.id, commandRun(input.facts))
  },
}

// ---------------- phase security (old evidence/security/security.ts, UC-S3-12)
type SecurityFinding = {
  id: string
  point: string
  triggered: boolean
  crashingInput: string | null
  triage?: { real: boolean; reason: string | null }
}
type SecurityReport = {
  chain?: { staticAnalysis?: boolean; fuzzing?: boolean; triage?: boolean }
  findings?: SecurityFinding[]
}

/**
 * K-345, F-190: only a finding with a triggering reproduction is red (implementation). A missing link
 * of the chain fails closed (tests: QA's own harness); an untriggered finding is dropped, not demoted;
 * one whose flag and input disagree is reported as the chain's fault (tests).
 */
export function securityResult(id: string, run: CommandRun): CheckResult {
  const r = reportOf<SecurityReport>(run)
  if (!r || !r.chain || !Array.isArray(r.findings))
    return notRun('not-implemented', 'the security chain wrote no readable report.json')
  const missing = (['staticAnalysis', 'fuzzing', 'triage'] as const).filter(
    (l) => r.chain?.[l] !== true,
  )
  if (missing.length) {
    return verdict(id, 'tests', [
      {
        category: 'security-chain-incomplete',
        title: `the security chain is missing: ${missing.join(', ')}`,
        reproduction: {
          kind: 'command',
          command: [run.profileKey],
          ref: run.ref,
          expect: 'all three links run',
        },
      },
    ])
  }
  const inconsistent = r.findings.filter((f) => f.triggered !== (f.crashingInput !== null))
  const triggered = r.findings.filter((f) => !inconsistent.includes(f) && f.crashingInput !== null)
  const reds: RedSpec[] = triggered.map((f) => ({
    category: `security:${f.id}`,
    path: f.point,
    severity: 'blocker' as const,
    title: `security finding triggered at ${f.point}`,
    detail: `triggered at ${f.point}; ${f.triage === undefined ? 'not triaged' : f.triage.reason ? `triaged real: ${f.triage.reason}` : 'triaged real'}`,
    reproduction: {
      kind: 'command' as const,
      command: [run.profileKey, f.point],
      ref: run.ref,
      expect: `input ${JSON.stringify(f.crashingInput)} does not trigger`,
    },
  }))
  if (inconsistent.length) {
    const own = inconsistent.map((f) => ({
      category: `security-inconsistent:${f.id}`,
      path: f.point,
      title: `the finding at ${f.point} contradicts itself (triggered=${f.triggered}, ${f.crashingInput === null ? 'no' : 'a'} crashing input)`,
    }))
    if (!reds.length) return verdict(id, 'tests', own)
    return verdict(id, 'implementation', reds, [], { advisory: own })
  }
  return verdict(id, 'implementation', reds)
}

export const SECURITY_TRIGGERED: CheckPlugin = {
  manifest: m('pkd/check/security-triggered'),
  evaluate(input) {
    const run = commandRun(input.facts)
    return run
      ? securityResult(this.manifest.id, run)
      : notRun('not-implemented', 'the security repro gave no result')
  },
}

// ---------------- phase visual (advisory, F-180, old evidence/visual/compare.ts)
type Screen = { screen: string; compared: boolean; changedRegions?: string[]; why?: string }
export const VISUAL_DIFF: CheckPlugin = {
  manifest: m('pkd/check/visual-diff'),
  evaluate(input) {
    const run = commandRun(input.facts)
    const r = run ? reportOf<{ screens?: Screen[] }>(run) : null
    if (!run || !r || !Array.isArray(r.screens))
      return notRun('not-implemented', 'the visual run gave no result')
    const baseline = new Set(
      ledgerEntries(input.facts, 'visual-baseline', true).map((e) =>
        typeof e.payload.screen === 'string' ? e.payload.screen : e.key,
      ),
    )
    const reds: RedSpec[] = []
    for (const s of r.screens) {
      if (!s.compared)
        reds.push({
          category: `visual-uncompared:${s.screen}`,
          path: s.screen,
          title: `${s.screen} was not compared: ${s.why ?? 'unreadable image'}`,
        })
      else if (!baseline.has(s.screen))
        continue // first sight of a screen: it becomes the baseline after the merge (K-346)
      else if (s.changedRegions?.length) {
        reds.push({
          category: `visual:${s.screen}`,
          path: s.screen,
          title: `${s.screen} changed in ${s.changedRegions.length} region(s)`,
          detail: `changed regions (x,y,w,h): ${s.changedRegions.join('; ')}`,
          reproduction: {
            kind: 'command',
            command: [run.profileKey, s.screen],
            ref: run.ref,
            expect: 'no region changed',
          },
        })
      }
    }
    return verdict(this.manifest.id, 'implementation', reds)
  },
}

// ---------------- phase review-pass (advisory opinion, K-338)
const MARKER = /^\+.*\b(TODO|FIXME|XXX|HACK)\b/m
/** Opinions a reviewer would voice on the diff alone; opinion evidence is advisory by force (K-155). */
export function reviewOpinions(files: readonly DiffFile[]): RedSpec[] {
  const out: RedSpec[] = []
  const tested = new Set(files.filter((f) => isTestPath(f.path)).map((f) => stem(f.path)))
  for (const f of files) {
    if (f.status === 'deleted' || isTestPath(f.path) || isSideFile(f.path)) continue
    if (!tested.has(stem(f.path)) && (f.added ?? 0) > 0)
      out.push({
        category: 'untested-change',
        path: f.path,
        severity: 'minor',
        title: `${f.path} changed with no test of the same name changing`,
      })
    if ((f.added ?? 0) + (f.removed ?? 0) > 400)
      out.push({
        category: 'large-change',
        path: f.path,
        severity: 'minor',
        title: `${f.path} changes ${(f.added ?? 0) + (f.removed ?? 0)} lines; consider splitting`,
      })
    if (f.patch && MARKER.test(f.patch))
      out.push({
        category: 'marker',
        path: f.path,
        severity: 'minor',
        title: `${f.path} adds a TODO/FIXME marker`,
      })
  }
  return out
}

export const REVIEW_PASS: CheckPlugin = {
  manifest: m('pkd/check/review-pass'),
  evaluate(input) {
    const files = diffFiles(input.facts)
    if (!files) return notRun('unparsable', 'no classified diff reached the check')
    return verdict(this.manifest.id, 'implementation', [], [], { advisory: reviewOpinions(files) })
  },
}

export const S3_CHECKS: CheckPlugin[] = [
  CI_VERDICT,
  ACCEPTANCE_SCENARIOS,
  PROTECTED_PATHS,
  TEST_WRITE_PATH,
  RED_ON_MERGE_BASE,
  RED_WITHOUT_FIX,
  EXPECTED_DERIVABLE,
  DIFF_DISPOSITION,
  IMPACT_SURFACE,
  CONTRACT_COPY_MATCH,
  EXPLORATION_FINDINGS,
  SECURITY_TRIGGERED,
  VISUAL_DIFF,
  REVIEW_PASS,
]
