// S2 `implement` Checks (PKD §6.3). Workspace Checks judge the runner's core.command-run@1 (baseline
// subtraction is JDG's, G-03); backend Checks judge the pkd.diff@1 fact with the old station-2
// discipline logic (test hygiene, self review, progress, commit convention, edge cases).
import type {
  CheckInput,
  CheckManifest,
  CheckPlugin,
  CheckResult,
  JsonValue,
} from '../../../visit/ph/sdk'
import { globToRegExp } from '../../lib/util'
import {
  artifactBody,
  checkParams,
  contentOf,
  isObj,
  manifestOf,
  str,
  strList,
  verdict,
  type RedSpec,
} from '../../lib/plugin'
import type { PathPolicyView } from '../shared/ports'
import type { SpecBundle } from '../s0/compiler'
import { CONTRACT, PLAN_BUNDLE, unitListOf, type PlanBundle } from '../s1'
import type { ContractArtifact } from '../s1/lib/contract/contract-artifact'
import { exposedSymbol, isSymbolShaped } from '../s1/lib/contract/exposed-symbol'
import { parseMarkerObjects, misplacedMarkers } from './lib/claim-markers'
import { carriedEdgeCases, testTitlesOf } from './lib/edge-case-coverage'
import { isTestPath } from '../shared/lib/path-kinds'
import { progressOutcome } from './lib/progress'
import { ranNoTests } from '../shared/lib/run-output'
import { SELF_REVIEW_STEPS, selfReviewVerdict, type SelfReviewStep } from './lib/self-review'
import { hygieneEvidence } from './lib/test-cases'
import { testHygieneVerdict } from './lib/test-hygiene'
import type { GateVerdict } from './lib/verdict'
import type { DiffFact } from './sources'

const m = (id: string) => manifestOf<CheckManifest>(id)
const IMPL = 'implementation'

// ---------------- workspace Checks over core.command-run@1
export interface CommandRun {
  profileKey: string
  exitCode: number
  durationMs?: number
  outputs?: Array<{ path: string; artifactRef?: string; bytes?: number; content?: string }>
  oom?: boolean
  evicted?: boolean
  ref?: string
  tail?: string
  rerun?: { firstExitCode: number }
}

const outputText = (r: CommandRun): string =>
  [r.tail ?? '', ...(r.outputs ?? []).map((o) => o.content ?? '')].join('\n')

/** null when the run is judgeable; otherwise the notRun it maps to (OOM / eviction are VEX's to classify). */
function unjudgeable(input: CheckInput): { run: CommandRun } | { result: CheckResult } {
  const run = contentOf<CommandRun>(input.facts, 'core.command-run@1')
  if (!run)
    return {
      result: {
        kind: 'notRun',
        reason: 'undecided',
        detail: { message: 'no command run reached the check' },
      },
    }
  if (run.oom || run.evicted) {
    return {
      result: {
        kind: 'notRun',
        reason: 'undecided',
        detail: { message: run.oom ? 'the command ran out of memory' : 'the Pod was evicted' },
      },
    }
  }
  return { run }
}

const commandRed = (source: string, run: CommandRun, title: string): RedSpec => ({
  category: `command:${run.profileKey}`,
  title,
  detail: `${title}\n${outputText(run).slice(-4000)}`,
  reproduction: {
    kind: 'command',
    command: [run.profileKey],
    ref: run.ref ?? 'change',
    expect: 'exit 0',
  },
})

/** A workspace Check that passes on exit 0 (lint, typecheck, format, test, ci-lint, integration). */
const exitZero = (id: string, fault = IMPL): CheckPlugin => ({
  manifest: m(id),
  evaluate(input) {
    const u = unjudgeable(input)
    if ('result' in u) return u.result
    const { run } = u
    if (run.exitCode === 0) return verdict(id, fault, [])
    return verdict(id, fault, [
      commandRed(id, run, `${run.profileKey} failed with exit ${run.exitCode}`),
    ])
  },
})

export const LINT = exitZero('pkd/check/lint')
export const TYPECHECK = exitZero('pkd/check/typecheck')
export const FORMAT = exitZero('pkd/check/format')
export const UNIT_TESTS = exitZero('pkd/check/unit-tests')
export const CI_LINT = exitZero('pkd/check/ci-lint')
export const INTEGRATION = exitZero('pkd/check/integration')

const INSTALL_TRANSIENT =
  /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|\b50[234]\b|network (?:error|timeout)|registry.*(?:unavailable|timed out)/i
const LOCKFILE_UNPARSABLE =
  /EJSONPARSE|ELOCKVERIFY|lockfile.*(?:corrupt|invalid|parse|unparsable)|Unexpected token.*lock|could not parse.*lock/i

/** K-335: change-side install failure classified as transient (infra), lockfile (config) or code. */
export function classifyInstall(output: string): 'transient' | 'lockfile' | 'code' {
  if (LOCKFILE_UNPARSABLE.test(output)) return 'lockfile'
  if (INSTALL_TRANSIENT.test(output)) return 'transient'
  return 'code'
}

export const INSTALL_DEPS: CheckPlugin = {
  manifest: m('pkd/check/install-deps'),
  evaluate(input) {
    const u = unjudgeable(input)
    if ('result' in u) return u.result
    const { run } = u
    if (run.exitCode === 0) return verdict(this.manifest.id, IMPL, [])
    const text = outputText(run)
    const kind = classifyInstall(text)
    if (kind === 'transient')
      return {
        kind: 'failed',
        reason: 'install-transient',
        detail: { message: 'dependency install failed transiently', raw: text.slice(-2000) },
      }
    if (kind === 'lockfile')
      return {
        kind: 'failed',
        reason: 'lockfile-unparsable',
        detail: { message: 'the lockfile cannot be parsed', raw: text.slice(-2000) },
      }
    return verdict(this.manifest.id, IMPL, [
      commandRed(this.manifest.id, run, `install failed with exit ${run.exitCode}`),
    ])
  },
}

// F-168: a new test is red before the fix. Exit non-zero with tests run = red = the claim holds.
export const RED_FIRST: CheckPlugin = {
  manifest: m('pkd/check/red-first'),
  evaluate(input) {
    const u = unjudgeable(input)
    if ('result' in u) return u.result
    const { run } = u
    const text = outputText(run)
    if (text.trim() !== '' && ranNoTests(text)) {
      return {
        kind: 'notRun',
        reason: 'undecided',
        detail: { message: 'the changed tests ran no test on the tree without the fix' },
      }
    }
    if (run.exitCode !== 0) return verdict(this.manifest.id, IMPL, [])
    return verdict(this.manifest.id, IMPL, [
      {
        ...commandRed(
          this.manifest.id,
          run,
          'the new tests pass on the tree without the fix: they do not prove it',
        ),
        reproduction: {
          kind: 'command',
          command: [run.profileKey],
          ref: run.ref ?? 'base',
          expect: 'a failing test',
        },
      },
    ])
  },
}

// ---------------- backend Checks over pkd.diff@1
const diffOf = (input: CheckInput): DiffFact | null =>
  contentOf<DiffFact>(input.facts, 'pkd.diff@1')
const noDiff = (): CheckResult => ({
  kind: 'notRun',
  reason: 'undecided',
  detail: { message: 'no diff reached the check' },
})
const fromGate = (id: string, fault: string, v: GateVerdict, path?: string): CheckResult =>
  verdict(
    id,
    fault,
    v.passed
      ? []
      : [
          {
            category: v.gate,
            title: v.detail.slice(0, 200),
            detail: v.detail,
            ...(path ? { path } : {}),
          },
        ],
  )

const matchesAny = (path: string, globs: readonly string[]): boolean =>
  globs.some((g) => globToRegExp(g).test(path))

/** K-128, F-128: an author-writable CI file is append-only, equal to its template, or keys allowed. */
export function ciFileReds(diff: DiffFact, policy: PathPolicyView | null): RedSpec[] {
  const reds: RedSpec[] = []
  for (const f of diff.files) {
    const isCi = f.classes.includes('ci') || matchesAny(f.path, policy?.ci ?? [])
    if (!isCi) continue
    const template = policy?.ciTemplates?.[f.path]
    if (template !== undefined && f.content !== undefined && f.content.trim() === template.trim())
      continue
    if (f.status !== 'deleted' && f.removed === 0) continue // append-only
    const allowed = policy?.ciAllowedKeys ?? []
    const removedKeys = (f.patch ?? '')
      .split('\n')
      .filter((l) => /^[-+](?![-+])/.test(l))
      .map((l) => /^[-+]([A-Za-z0-9_.-]+):/.exec(l)?.[1] ?? null)
    const touchedTopLevel = removedKeys.filter((k): k is string => k !== null)
    const changedNonKey = removedKeys.some((k) => k === null)
    if (
      f.status !== 'deleted' &&
      allowed.length > 0 &&
      !changedNonKey &&
      touchedTopLevel.every((k) => allowed.includes(k))
    )
      continue
    reds.push({
      category: 'ci-file-content',
      path: f.path,
      title: `${f.path}: CI file ${f.status === 'deleted' ? 'deleted' : 'rewritten'} outside append-only, template or allowed keys`,
      reproduction: {
        kind: 'citation',
        artifact: 'pkd.diff@1',
        path: f.path,
        quote: `-${f.removed} +${f.added}`,
      },
    })
  }
  return reds
}

export const CI_FILE_CONTENT: CheckPlugin = {
  manifest: m('pkd/check/ci-file-content'),
  evaluate(input) {
    const diff = diffOf(input)
    if (!diff) return noDiff()
    const fault = str(checkParams(input), 'fault') ?? IMPL // S2 implementation, S3 tests
    return verdict(
      this.manifest.id,
      fault,
      ciFileReds(diff, contentOf<PathPolicyView>(input.facts, 'pkd.path-policy@1')),
    )
  },
}

const changedTests = (diff: DiffFact) =>
  diff.files
    .filter((f) => f.status !== 'deleted' && isTestPath(f.path) && typeof f.content === 'string')
    .map((f) => ({ path: f.path, content: f.content as string }))

export const TEST_HYGIENE: CheckPlugin = {
  manifest: m('pkd/check/test-hygiene'),
  evaluate(input) {
    const diff = diffOf(input)
    if (!diff) return noDiff()
    return fromGate(this.manifest.id, IMPL, testHygieneVerdict(hygieneEvidence(changedTests(diff))))
  },
}

const EC_ID = /\bEC-\d+\b/g

/** The edge-case ids the plan (or the spec bundle, when it reaches the Check) names. */
function edgeCaseIds(input: CheckInput): string[] {
  const spec = artifactBody<SpecBundle>(input, 'pkd.spec-bundle@1')
  if (spec?.edgeCases) return spec.edgeCases.map((e) => e.id)
  const plan = artifactBody<PlanBundle>(input, PLAN_BUNDLE)
  const text = (plan?.files ?? []).map((f) => f.content).join('\n')
  return [...new Set(text.match(EC_ID) ?? [])]
}

export const EDGE_CASE_COVERAGE: CheckPlugin = {
  manifest: m('pkd/check/edge-case-coverage'),
  evaluate(input) {
    const diff = diffOf(input)
    if (!diff) return noDiff()
    const ids = edgeCaseIds(input)
    if (ids.length === 0) return verdict(this.manifest.id, IMPL, [])
    const read = { titles: [] as string[], methods: [] as string[] }
    for (const t of changedTests(diff)) {
      const one = testTitlesOf(t.path, t.content)
      read.titles.push(...one.titles)
      read.methods.push(...one.methods)
    }
    const carried = new Set(carriedEdgeCases(ids, read))
    const missing = ids.filter((id) => !carried.has(id))
    return verdict(
      this.manifest.id,
      IMPL,
      missing.map((id) => ({
        category: `edge-case:${id}`,
        path: id,
        title: `edge case ${id}: no test title names it`,
      })),
    )
  },
}

const LOCALE_FILE =
  /(?:^|\/)(?:i18n|locales?|lang|translations)\/(?:[^/]+\/)*([a-z]{2}(?:[-_][A-Za-z]{2})?)\.json$/

function flatKeys(v: unknown, prefix = ''): string[] {
  if (!isObj(v)) return prefix ? [prefix] : []
  return Object.entries(v).flatMap(([k, x]) => flatKeys(x, prefix ? `${prefix}.${k}` : k))
}

/** F-168: changed locale files parse and, per directory, carry the same keys. */
export function i18nReds(diff: DiffFact): RedSpec[] {
  const reds: RedSpec[] = []
  const byDir = new Map<string, Array<{ path: string; keys: Set<string> }>>()
  for (const f of diff.files) {
    if (f.status === 'deleted' || !LOCALE_FILE.test(f.path) || typeof f.content !== 'string')
      continue
    let parsed: unknown
    try {
      parsed = JSON.parse(f.content)
    } catch (err) {
      reds.push({
        category: 'i18n:unparsable',
        path: f.path,
        title: `${f.path} is not valid JSON: ${(err as Error).message}`,
      })
      continue
    }
    const dir = f.path.slice(0, f.path.lastIndexOf('/'))
    byDir.set(dir, [...(byDir.get(dir) ?? []), { path: f.path, keys: new Set(flatKeys(parsed)) }])
  }
  for (const files of byDir.values()) {
    const all = new Set(files.flatMap((f) => [...f.keys]))
    for (const f of files) {
      const missing = [...all].filter((k) => !f.keys.has(k)).sort()
      if (missing.length > 0)
        reds.push({
          category: 'i18n:missing-keys',
          path: f.path,
          title: `${f.path} lacks ${missing.length} key(s): ${missing.slice(0, 10).join(', ')}`,
        })
    }
  }
  return reds
}

export const I18N_KEYS: CheckPlugin = {
  manifest: m('pkd/check/i18n-keys'),
  evaluate(input) {
    const diff = diffOf(input)
    return diff ? verdict(this.manifest.id, IMPL, i18nReds(diff)) : noDiff()
  },
}

// Conventional Commits header and the AI-Contribution trailer (old gate/discipline/commit-discipline).
const CONVENTIONAL = /^[a-z]+(\([^)]+\))?!?: .+/

export function commitReds(diff: DiffFact): RedSpec[] {
  const reds: RedSpec[] = []
  for (const c of diff.commits) {
    const why = !CONVENTIONAL.test(c.subject)
      ? `not a conventional header: "${c.subject}"`
      : c.trailers['AI-Contribution'] === undefined
        ? `commit carries no AI-Contribution trailer: "${c.subject}"`
        : c.trailers['AI-Contribution'] !== 'ai-auto'
          ? `a module Agent may only write ai-auto, found "${c.trailers['AI-Contribution']}"`
          : null
    if (why)
      reds.push({
        category: `commit:${c.sha}`,
        title: why,
        reproduction: {
          kind: 'citation',
          artifact: 'pkd.diff@1',
          path: c.sha,
          quote: c.subject || '(empty)',
        },
      })
  }
  return reds
}

export const COMMIT_CONVENTION: CheckPlugin = {
  manifest: m('pkd/check/commit-convention'),
  evaluate(input) {
    const diff = diffOf(input)
    return diff ? verdict(this.manifest.id, IMPL, commitReds(diff)) : noDiff()
  },
}

const SELF_REVIEW = 'SELF-REVIEW'
const isStep = (v: unknown): v is SelfReviewStep =>
  typeof v === 'string' && (SELF_REVIEW_STEPS as readonly string[]).includes(v)

// UC-S2-16: the Agent's recorded order and self-review coverage (a SELF-REVIEW {json} line in its
// commit message) against the harness's own diff.
export const SELF_CHECK: CheckPlugin = {
  manifest: m('pkd/check/self-check'),
  evaluate(input) {
    const diff = diffOf(input)
    if (!diff) return noDiff()
    const text = diff.commits.map((c) => c.body).join('\n')
    const last = parseMarkerObjects(text, SELF_REVIEW).at(-1)
    const record = (isObj(last as JsonValue) ? last : {}) as Record<string, unknown>
    const changedFiles = diff.files.filter((f) => f.status !== 'deleted').map((f) => f.path)
    const v = selfReviewVerdict({
      steps: Array.isArray(record.steps) ? record.steps.filter(isStep) : [],
      reviewedFiles: strList(record.reviewedFiles),
      changedFiles,
      testFilesTouched: changedFiles.filter(isTestPath),
      misplaced: misplacedMarkers(text, SELF_REVIEW),
    })
    return fromGate(this.manifest.id, IMPL, v)
  },
}

// F-168: every symbol the contract makes a Unit expose shows up in the Unit's change.
export const CONTRACT_COVERAGE: CheckPlugin = {
  manifest: m('pkd/check/contract-coverage'),
  evaluate(input) {
    const diff = diffOf(input)
    if (!diff) return noDiff()
    const contract =
      artifactBody<ContractArtifact>(input, CONTRACT) ??
      artifactBody<PlanBundle>(input, PLAN_BUNDLE)?.contract ??
      null
    if (!contract)
      return {
        kind: 'notRun',
        reason: 'unparsable',
        detail: { message: 'no contract reached the check' },
      }
    const paths = diff.files.filter((f) => f.status !== 'deleted').map((f) => f.path)
    const text = diff.files.map((f) => f.content ?? f.patch ?? '').join('\n')
    const units = unitListOf(contract).units.filter(
      (u) => u.paths.length > 0 && paths.some((p) => matchesAny(p, u.paths)),
    )
    const reds: RedSpec[] = []
    for (const u of units) {
      for (const entry of u.contractSlice.exposes) {
        if (!isSymbolShaped(entry)) continue
        const sym = exposedSymbol(entry).split('.').at(-1) ?? ''
        if (sym && !new RegExp(`(?<![\\w$])${sym.replace(/[$]/g, '\\$')}(?![\\w$])`).test(text)) {
          reds.push({
            category: `contract:${u.key}:${sym}`,
            unit: u.key,
            title: `unit ${u.key} exposes ${entry} but its change never names ${sym}`,
          })
        }
      }
    }
    return verdict(this.manifest.id, IMPL, reds)
  },
}

type PlanFact = { isMember?: boolean; members?: Array<{ repo?: string; runId?: string }> }

// F-178: a multi-repo push stays inside the Plan's repositories.
export const PLAN_WRITE_SCOPE: CheckPlugin = {
  manifest: m('pkd/check/plan-write-scope'),
  evaluate(input) {
    const diff = diffOf(input)
    if (!diff) return noDiff()
    const plan = contentOf<PlanFact>(input.facts, 'core.plan@1')
    if (!plan) return verdict(this.manifest.id, IMPL, []) // single repository: the Run's own repo
    const repos = (plan.members ?? []).map((mb) => (mb.repo ?? '').toLowerCase())
    return verdict(
      this.manifest.id,
      IMPL,
      repos.includes(diff.repo.toLowerCase())
        ? []
        : [
            {
              category: 'write-scope',
              title: `the change pushes to ${diff.repo}, outside the Plan's repositories (${repos.join(', ')})`,
            },
          ],
    )
  },
}

type JournalFact = {
  entries?: Array<{ kind?: string; attemptId?: string | null; body?: Record<string, unknown> }>
}
type LastFailureFact = {
  findings?: Array<{ gateId?: string; source?: string }>
  greenGates?: string[]
}

// K-329, F-169: continue only on progress; no progress escalates.
export const PROGRESS: CheckPlugin = {
  manifest: m('pkd/check/progress'),
  evaluate(input) {
    const journal = contentOf<JournalFact>(input.facts, 'core.journal@1')
    const now = (journal?.entries ?? []).filter(
      (e) => e.kind === 'failure' && e.attemptId === input.meta.attemptId,
    )
    const failingNow = [
      ...new Set(
        now.flatMap((e) =>
          strList(e.body?.checks ?? (typeof e.body?.gate === 'string' ? [e.body.gate] : [])),
        ),
      ),
    ]
    const notReproduced = [...new Set(now.flatMap((e) => strList(e.body?.notReproduced)))]
    const last = input.facts.get('core.last-failure@1')
    const lf = last.state === 'content' ? (last.value as LastFailureFact) : null
    const out = progressOutcome({
      failingNow,
      failingBefore: lf
        ? [...new Set((lf.findings ?? []).map((f) => f.gateId ?? f.source ?? '').filter(Boolean))]
        : undefined,
      greenBefore: strList(lf?.greenGates),
      notReproduced,
    })
    if (out.kind !== 'no-progress') return verdict(this.manifest.id, IMPL, [])
    return verdict(
      this.manifest.id,
      IMPL,
      [{ category: `progress:${out.reason}`, title: out.detail }],
      [],
      { escalate: { why: out.detail } },
    )
  },
}

export const S2_CHECKS: CheckPlugin[] = [
  INSTALL_DEPS,
  LINT,
  TYPECHECK,
  FORMAT,
  UNIT_TESTS,
  CI_LINT,
  CI_FILE_CONTENT,
  TEST_HYGIENE,
  EDGE_CASE_COVERAGE,
  I18N_KEYS,
  COMMIT_CONVENTION,
  RED_FIRST,
  SELF_CHECK,
  CONTRACT_COVERAGE,
  PLAN_WRITE_SCOPE,
  PROGRESS,
  INTEGRATION,
]
