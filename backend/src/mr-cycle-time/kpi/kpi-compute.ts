import type { GitLabRaw, RawCommit, RawCoverageContrib, RawMr, RawPipeline } from './gitlab-reader'
import {
  KPI_SCHEMA_VERSION,
  type Ampel,
  type KpiBundle,
  type KpiCell,
  type KpiDef,
  type KpiDirection,
  type Measurement,
  type Rag,
  type Team,
} from './kpi-bundle'

// The pure KPI computation (DESIGN-0018 §KPI catalogue / REQ-0026). GitLab-derived, no self-assessment:
// every value is reproduced from the raw pull + `baseline.json`. Rate KPIs re-derive from
// numerator/denominator at each scope (org/team/individual) — **never** an average-of-averages — so
// rollups and Δ-vs-baseline are exact. No clock, no I/O: the collector calls this over fetched data
// and the dashboard mirrors the RAG/Ampel logic, so the source swaps but the logic does not.

// ---- RAG (direction-aware, vs the selected week's target) --------------------------------------
// The bands scale off the target (amber within 80% / 120% of it). A lower-is-better KPI with a zero
// target has no band to scale, so it takes an absolute one instead: 0 is green, up to 1 is amber.
// The thresholds stay literal numbers inside the function, because `frontend/src/aiOps/aiOps.ts`
// mirrors this function and `contractMirrors.crosscheck.spec.ts` compares the two literally.

export function ragFor(value: number | null, target: number | null, direction: KpiDirection): Rag {
  if (value === null || target === null) return 'na'
  if (direction === 'higher') {
    if (value >= target) return 'green'
    if (value >= target * 0.8) return 'amber'
    return 'red'
  }
  // lower-is-better
  if (target === 0) {
    if (value <= 0) return 'green'
    if (value <= 1) return 'amber'
    return 'red'
  }
  if (value <= target) return 'green'
  if (value <= target * 1.2) return 'amber'
  return 'red'
}

// ---- Ampel (per developer; DESIGN-0018 §RAG & Ampel) -------------------------------------------
// GREEN: AI% ≥ 50 & tag = 100; RED: AI% < 20 (only from KW4 onward); else YELLOW.

export function ampelFor(matrix: { aiRatio: number; tagRate: number }, kw: number): Ampel {
  if (matrix.aiRatio >= 50 && matrix.tagRate === 100) return 'green'
  if (matrix.aiRatio < 20 && kw >= 4) return 'red'
  return 'yellow'
}

// ---- The 15-KPI catalogue (definition + per-week targets) --------------------------------------
// Targets are absolute and direction-consistent so the RAG is coherent; proxy KPIs (#7/#11) use an
// absolute target (the design's reduction-% targets are flagged as the disputed values — we keep an
// auditable absolute here and surface `proxy` provenance instead).

export const KPI_CATALOGUE: KpiDef[] = [
  {
    no: 1,
    id: 'ai_contribution_rate',
    label: 'AI-contribution rate',
    kind: 'rate',
    unit: 'percent',
    direction: 'higher',
    source: 'gitlab',
    proxy: false,
    targets: { '2': 30, '4': 45, '6': 60, '8': 70 },
  },
  {
    no: 2,
    id: 'commit_tag_rate',
    label: 'Commits with mandatory tag',
    kind: 'rate',
    unit: 'percent',
    direction: 'higher',
    source: 'gitlab',
    proxy: false,
    targets: { '2': 100, '4': 100, '6': 100, '8': 100 },
  },
  {
    no: 3,
    id: 'ai_auto_coverage',
    label: 'AI-auto test coverage',
    kind: 'rate',
    unit: 'percent',
    direction: 'higher',
    source: 'gitlab',
    proxy: false,
    targets: { '2': 30, '4': 50, '6': 65, '8': 80 },
  },
  {
    no: 4,
    id: 'open_mrs_without_review',
    label: 'Open MRs without AI review',
    kind: 'count',
    unit: 'count',
    direction: 'lower',
    source: 'gitlab',
    proxy: false,
    targets: { '2': 5, '4': 3, '6': 1, '8': 0 },
  },
  {
    no: 5,
    id: 'kb_docs',
    label: 'KB docs (ADRs+)',
    kind: 'count',
    unit: 'count',
    direction: 'higher',
    source: 'mixed',
    proxy: false,
    targets: { '2': 5, '4': 20, '6': 30, '8': 40 },
  },
  {
    no: 6,
    id: 'docs_freshness',
    label: 'Docs-freshness %',
    kind: 'rate',
    unit: 'percent',
    direction: 'higher',
    source: 'mixed',
    proxy: false,
    targets: { '2': 60, '4': 75, '6': 85, '8': 90 },
  },
  {
    no: 7,
    id: 'explain_calls_per_week',
    label: 'DE→CN explain-calls/week',
    kind: 'count',
    unit: 'count',
    direction: 'lower',
    source: 'proxy',
    proxy: true,
    targets: { '2': null, '4': 12, '6': 8, '8': 5 },
  },
  {
    no: 8,
    id: 'mr_cycle_time',
    label: 'MR cycle-time DE↔CN',
    kind: 'duration',
    unit: 'days',
    direction: 'lower',
    source: 'gitlab',
    proxy: false,
    targets: { '2': 5, '4': 4, '6': 3, '8': 2 },
  },
  {
    no: 9,
    id: 'staff_active_ai',
    label: 'Staff active with AI tools',
    kind: 'rate',
    unit: 'percent',
    direction: 'higher',
    source: 'gitlab',
    proxy: false,
    targets: { '2': 70, '4': 80, '6': 90, '8': 100 },
  },
  {
    no: 10,
    id: 'ci_success_rate',
    label: 'CI success rate',
    kind: 'rate',
    unit: 'percent',
    direction: 'higher',
    source: 'gitlab',
    proxy: false,
    targets: { '2': 85, '4': 90, '6': 92, '8': 95 },
  },
  {
    no: 11,
    id: 'time_to_commit',
    label: 'Time-to-commit',
    kind: 'duration',
    unit: 'days',
    direction: 'lower',
    source: 'proxy',
    proxy: true,
    targets: { '2': 4, '4': 3.5, '6': 3, '8': 2.5 },
  },
  {
    no: 12,
    id: 'ai_ops_ruleset',
    label: 'AI-Ops ruleset (prompts+runbooks)',
    kind: 'count',
    unit: 'count',
    direction: 'higher',
    source: 'mixed',
    proxy: false,
    targets: { '2': 5, '4': 20, '6': 35, '8': 50 },
  },
  {
    no: 13,
    id: 'author_coverage',
    label: 'Per-author test coverage',
    kind: 'rate',
    unit: 'percent',
    direction: 'higher',
    source: 'gitlab',
    proxy: false,
    targets: { '2': 30, '4': 50, '6': 65, '8': 80 },
  },
  {
    no: 14,
    id: 'eval_mr_review_score',
    label: 'Eval score — mr-review',
    kind: 'rate',
    unit: 'percent',
    direction: 'higher',
    source: 'eval',
    proxy: false,
    // Same bar as the dataset's passThreshold (0.8), expressed as a percentage.
    targets: { '2': 80, '4': 80, '6': 80, '8': 80 },
  },
  {
    no: 15,
    id: 'eval_requirement_interrogation_score',
    label: 'Eval score — requirement interrogation',
    kind: 'rate',
    unit: 'percent',
    direction: 'higher',
    source: 'eval',
    proxy: false,
    targets: { '2': 80, '4': 80, '6': 80, '8': 80 },
  },
]

// Where each KPI is meaningful: author KPIs roll org→team→individual; team KPIs roll org→team; the rest
// are org-only (project-/source-scoped). Internal compute config, not part of the published shape.
type Granularity = 'org' | 'team' | 'individual'
const GRANULARITY: Record<string, Granularity[]> = {
  ai_contribution_rate: ['org', 'team', 'individual'],
  commit_tag_rate: ['org', 'team', 'individual'],
  ai_auto_coverage: ['org'],
  open_mrs_without_review: ['org', 'team'],
  kb_docs: ['org'],
  docs_freshness: ['org'],
  explain_calls_per_week: ['org'],
  mr_cycle_time: ['org', 'team'],
  staff_active_ai: ['org', 'team'],
  ci_success_rate: ['org'],
  time_to_commit: ['org', 'team'],
  ai_ops_ruleset: ['org'],
  author_coverage: ['org', 'team', 'individual'],
  // Org-only: an eval score is a property of a capability, not of a team or a person.
  eval_mr_review_score: ['org'],
  eval_requirement_interrogation_score: ['org'],
}

// A scope-filtered view of the raw the per-KPI reducers compute over.
interface Slice {
  commits: RawCommit[]
  mrs: RawMr[]
  pipelines: RawPipeline[]
  coverage: RawCoverageContrib[]
  rosterSize: number
  kbDocs: number
  kbDocsFresh: number
  prompts: number
  runbooks: number
  explainCalls: number
}

type Computed = { value: number | null; numerator?: number; denominator?: number }

function rate(num: number, den: number): Computed {
  return { value: den === 0 ? null : round((num / den) * 100), numerator: num, denominator: den }
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return round(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2)
}

function mean(xs: number[]): number | null {
  if (xs.length === 0) return null
  return round(xs.reduce((a, b) => a + b, 0) / xs.length)
}

function round(n: number): number {
  return Math.round(n * 10) / 10
}

const isAi = (c: RawCommit) => c.trailer === 'ai-auto' || c.trailer === 'ai-reviewed'

// The per-KPI reducers (pure; the same fn runs at every scope its granularity allows).
const REDUCERS: Record<string, (s: Slice) => Computed> = {
  ai_contribution_rate: (s) => rate(s.commits.filter(isAi).length, s.commits.length),
  commit_tag_rate: (s) =>
    rate(s.commits.filter((c) => c.trailer !== undefined).length, s.commits.length),
  ai_auto_coverage: (s) => {
    const ok = s.pipelines.filter((p) => p.status === 'success' && p.totalLines)
    const covered = ok.reduce((a, p) => a + (p.coveredLines ?? 0), 0)
    const total = ok.reduce((a, p) => a + (p.totalLines ?? 0), 0)
    return rate(covered, total)
  },
  open_mrs_without_review: (s) => ({
    value: s.mrs.filter((m) => m.state === 'opened' && !m.hasAiReview).length,
  }),
  kb_docs: (s) => ({ value: s.kbDocs }),
  docs_freshness: (s) => rate(s.kbDocsFresh, s.kbDocs),
  explain_calls_per_week: (s) => ({ value: s.explainCalls }),
  mr_cycle_time: (s) => ({
    // An unparseable timestamp yields NaN, which `mean` would carry into the cell: drop it instead.
    value: mean(
      s.mrs
        .filter((m) => m.mergedAt)
        .map(durationDays)
        .filter((d) => Number.isFinite(d)),
    ),
  }),
  staff_active_ai: (s) => {
    const active = new Set(s.commits.filter(isAi).map((c) => c.authorId)).size
    return rate(active, s.rosterSize)
  },
  ci_success_rate: (s) => {
    const finished = s.pipelines.length
    return rate(s.pipelines.filter((p) => p.status === 'success').length, finished)
  },
  time_to_commit: (s) => ({
    value: median(s.mrs.filter((m) => m.leadDays !== undefined).map((m) => m.leadDays as number)),
  }),
  ai_ops_ruleset: (s) => ({ value: s.prompts + s.runbooks }),
  author_coverage: (s) => {
    const covered = s.coverage.reduce((a, c) => a + c.coveredLines, 0)
    const total = s.coverage.reduce((a, c) => a + c.totalLines, 0)
    return rate(covered, total)
  },
  // No GitLab-derived fixture exists for a graded eval — the value only ever arrives via the
  // serve-time overlay below, and reads as "not measured yet" until an Eval Run has finished.
  eval_mr_review_score: () => ({ value: null }),
  eval_requirement_interrogation_score: () => ({ value: null }),
}

// Fail at module load rather than per request: a KPI added to the catalogue without a granularity
// or a reducer would otherwise throw a TypeError on every bundle computed.
for (const def of KPI_CATALOGUE) {
  if (GRANULARITY[def.id] === undefined || REDUCERS[def.id] === undefined) {
    throw new Error(`KPI ${def.id} has no granularity or reducer in kpi-compute.ts`)
  }
}

// Find a catalogue entry by id, failing with the id rather than later with an opaque TypeError.
function kpiDef(id: string): KpiDef {
  const def = KPI_CATALOGUE.find((k) => k.id === id)
  if (def === undefined) throw new Error(`unknown KPI id: ${id}`)
  return def
}

function durationDays(m: RawMr): number {
  const ms = new Date(m.mergedAt as string).getTime() - new Date(m.createdAt).getTime()
  return round(ms / 86_400_000)
}

// Build a Slice from the raw, filtered by an optional predicate over the author dimension.
function sliceFor(raw: GitLabRaw, pred?: (authorId: string) => boolean): Slice {
  const commits = pred ? raw.commits.filter((c) => pred(c.authorId)) : raw.commits
  const mrs = pred ? raw.mergeRequests.filter((m) => pred(m.authorId)) : raw.mergeRequests
  const coverage = pred ? raw.coverage.filter((c) => pred(c.authorId)) : raw.coverage
  return {
    commits,
    mrs,
    pipelines: raw.pipelines, // project-scoped (org-only KPIs)
    coverage, // author-dimensioned (KPI #13 rolls up org→team→individual)
    rosterSize: pred ? raw.roster.filter((d) => pred(d.id)).length : raw.roster.length,
    kbDocs: raw.kbDocs,
    kbDocsFresh: raw.kbDocsFresh,
    prompts: raw.prompts,
    runbooks: raw.runbooks,
    explainCalls: raw.explainCalls,
  }
}

// Baseline (KW1) values keyed by scopeKey → kpiId → value, for the Δ. Held as a fixture artifact;
// `baseline.json` ownership/versioning stays behind the seam (Open questions).
export type Baseline = Record<string, Record<string, number | null>>

function cellFor(
  slice: Slice,
  scopeKey: string,
  scope: Granularity,
  kw: number,
  baseline: Baseline,
  asOf: string,
): KpiCell {
  const cell: KpiCell = {}
  for (const def of KPI_CATALOGUE) {
    if (!GRANULARITY[def.id].includes(scope)) continue
    const c = REDUCERS[def.id](slice)
    const target = def.targets[String(kw)] ?? null
    const base = baseline[scopeKey]?.[def.id] ?? null
    const delta = c.value !== null && base !== null ? round(c.value - base) : null
    const m: Measurement = {
      value: c.value,
      target,
      baseline: base,
      delta,
      rag: ragFor(c.value, target, def.direction),
      source: def.source,
      asOf,
    }
    if (c.numerator !== undefined) m.numerator = c.numerator
    if (c.denominator !== undefined) m.denominator = c.denominator
    cell[def.id] = m
  }
  return cell
}

// Build a developer's performance matrix row from their slice. The trend compares this week's AI% with
// the developer's KW1 baseline (the same `dev:<id>` entry the Δ uses); no baseline reads as flat.
function developerRow(
  raw: GitLabRaw,
  dev: GitLabRaw['roster'][number],
  kw: number,
  baseline: Baseline,
) {
  const slice = sliceFor(raw, (id) => id === dev.id)
  const aiRatio = REDUCERS.ai_contribution_rate(slice).value ?? 0
  const tagRate = REDUCERS.commit_tag_rate(slice).value ?? 0
  const covPct = REDUCERS.author_coverage(slice).value ?? 0 // this author's diff coverage (KPI #13)
  const mrKi = slice.mrs.filter((m) => m.hasAiReview).length
  const matrix = {
    tagRate: Math.round(tagRate),
    aiRatio: Math.round(aiRatio),
    covPct: Math.round(covPct),
    mrKi,
  }
  const baselineAi = baseline[`dev:${dev.id}`]?.ai_contribution_rate ?? null
  let trend: 'up' | 'flat' | 'down' = 'flat'
  if (baselineAi !== null && aiRatio > baselineAi + 2) trend = 'up'
  else if (baselineAi !== null && aiRatio < baselineAi - 2) trend = 'down'
  return {
    id: dev.id,
    alias: dev.alias,
    team: dev.team,
    matrix,
    trend,
    ampel: ampelFor(matrix, kw),
  }
}

// The whole pipeline: raw → the KPI catalogue at org/team/individual + developer matrix + provenance.
export function computeKpiBundle(raw: GitLabRaw, baseline: Baseline): KpiBundle {
  const teams: Team[] = ['DE', 'CN']
  const teamOf = new Map(raw.roster.map((d) => [d.id, d.team]))

  const individual: Record<string, KpiCell> = {}
  for (const dev of raw.roster) {
    individual[dev.id] = cellFor(
      sliceFor(raw, (id) => id === dev.id),
      `dev:${dev.id}`,
      'individual',
      raw.kw,
      baseline,
      raw.asOf,
    )
  }

  const team = {} as Record<Team, KpiCell>
  for (const t of teams) {
    team[t] = cellFor(
      sliceFor(raw, (id) => teamOf.get(id) === t),
      `team:${t}`,
      'team',
      raw.kw,
      baseline,
      raw.asOf,
    )
  }

  return {
    schemaVersion: KPI_SCHEMA_VERSION,
    asOf: raw.asOf,
    kw: raw.kw,
    window: raw.window,
    scope: { group: raw.group, projects: raw.projects },
    baselineKw: 1,
    kpis: KPI_CATALOGUE,
    values: {
      org: { all: cellFor(sliceFor(raw), 'org:all', 'org', raw.kw, baseline, raw.asOf) },
      team,
      individual,
    },
    developers: raw.roster.map((d) => developerRow(raw, d, raw.kw, baseline)),
    sources: {
      gitlab: { status: 'ok', readAt: raw.asOf },
      promptdb: { status: 'ok', readAt: raw.asOf },
      callLog: { status: 'proxy', readAt: raw.asOf, note: '#7 via handoff/thread volume' },
    },
  }
}

// Shared helper: re-derive a single Measurement from a computed value using the KPI def's target/
// baseline/RAG logic. Used by every serve-time overlay (withKbDocCounts, withAiContributionRate,
// withRealKpiCells) so the remeasure logic lives in exactly one place.
function remeasureCell(
  def: KpiDef,
  computed: Computed,
  bundle: KpiBundle,
  baseline: Baseline,
): Measurement {
  const base = baseline['org:all'] ?? {}
  const target = def.targets[String(bundle.kw)] ?? null
  const b = base[def.id] ?? null
  const m: Measurement = {
    value: computed.value,
    target,
    baseline: b,
    delta: computed.value !== null && b !== null ? round(computed.value - b) : null,
    rag: ragFor(computed.value, target, def.direction),
    source: def.source,
    asOf: bundle.asOf,
    // Every overlay routes through here, so this is where a cell becomes "live": mark it so the
    // dashboard can distinguish the real KPIs (#1/#2/#5/#6/#8/#13 when their source is wired) from
    // the GitLab-fixture cells the base compute produced.
    real: true,
  }
  if (computed.numerator !== undefined) m.numerator = computed.numerator
  if (computed.denominator !== undefined) m.denominator = computed.denominator
  return m
}

// Overlay the **live** KB-doc counts onto a computed bundle: KPI #5 `kb_docs` (the live corpus size)
// and its dependent #6 `docs_freshness` (`fresh / total`). Both are org-only KPIs sourced from the KB
// index — a different system of record than the GitLab pull — and the corpus seeds/refreshes in the
// background, so the collector reads them at serve time and patches the org cell here. The current week
// in the trailing `history` is patched too, so the rolling-window view (which carries a count KPI
// through as the latest week) stays consistent with the single-week card. Pure: the two measurements
// are re-derived with the same target/baseline/RAG logic as `cellFor` (no clock, no I/O).
export function withKbDocCounts(
  bundle: KpiBundle,
  counts: { kbDocs: number; kbDocsFresh: number },
  baseline: Baseline,
): KpiBundle {
  const kbDef = kpiDef('kb_docs')
  const freshDef = kpiDef('docs_freshness')
  const patch = (cell: KpiCell): KpiCell => ({
    ...cell,
    kb_docs: remeasureCell(kbDef, { value: counts.kbDocs }, bundle, baseline),
    docs_freshness: remeasureCell(
      freshDef,
      rate(counts.kbDocsFresh, counts.kbDocs),
      bundle,
      baseline,
    ),
  })
  return {
    ...bundle,
    values: { ...bundle.values, org: { all: patch(bundle.values.org.all) } },
    history: bundle.history?.map((week) =>
      week.kw === bundle.kw ? { ...week, org: { all: patch(week.org.all) } } : week,
    ),
  }
}

// Overlay the **live** org AI-contribution rate (KPI #1) onto a computed bundle. KPI #1 is GitLab-sourced
// (commit `AI-Contribution` trailers); the collector's mock fixture stands in until a real read-only PAT
// is configured, at which point this re-derives the org cell from the live numerator/denominator at serve
// time — the same overlay seam as #5/#6 (`withKbDocCounts`). Org-only (the aggregate shown to everyone —
// the per-developer rows are role-gated and sourced separately), and the current `history` week is patched
// too so the rolling-window view agrees with the single-week card. Pure: same target/baseline/RAG logic
// as `cellFor` (no clock, no I/O).
export function withAiContributionRate(
  bundle: KpiBundle,
  stat: { numerator: number; denominator: number },
  baseline: Baseline,
): KpiBundle {
  const def = kpiDef('ai_contribution_rate')
  const m = remeasureCell(def, rate(stat.numerator, stat.denominator), bundle, baseline)
  const patch = (cell: KpiCell): KpiCell => ({ ...cell, ai_contribution_rate: m })
  return {
    ...bundle,
    values: { ...bundle.values, org: { all: patch(bundle.values.org.all) } },
    history: bundle.history?.map((week) =>
      week.kw === bundle.kw ? { ...week, org: { all: patch(week.org.all) } } : week,
    ),
  }
}

// The KW1 baseline fixture used for the Δ in the demo. Behind the seam this is the real `baseline.json`.
export const DEMO_BASELINE: Baseline = {
  'org:all': {
    ai_contribution_rate: 30,
    commit_tag_rate: 88,
    ai_auto_coverage: 55,
    open_mrs_without_review: 6,
    kb_docs: 12,
    docs_freshness: 60,
    explain_calls_per_week: 20,
    mr_cycle_time: 5,
    staff_active_ai: 60,
    ci_success_rate: 82,
    time_to_commit: 4,
    ai_ops_ruleset: 8,
    author_coverage: 60,
  },
  'team:DE': {
    ai_contribution_rate: 34,
    commit_tag_rate: 90,
    open_mrs_without_review: 2,
    mr_cycle_time: 4,
    staff_active_ai: 65,
    time_to_commit: 3.5,
    author_coverage: 70,
  },
  'team:CN': {
    ai_contribution_rate: 28,
    commit_tag_rate: 86,
    open_mrs_without_review: 4,
    mr_cycle_time: 6,
    staff_active_ai: 55,
    time_to_commit: 5,
    author_coverage: 58,
  },
  'dev:dev-7c1': { ai_contribution_rate: 22, commit_tag_rate: 96, author_coverage: 60 },
  'dev:dev-3a9': { ai_contribution_rate: 40, commit_tag_rate: 92, author_coverage: 66 },
  'dev:dev-b22': { ai_contribution_rate: 70, commit_tag_rate: 100, author_coverage: 74 },
  'dev:dev-e08': { ai_contribution_rate: 58, commit_tag_rate: 96, author_coverage: 72 },
}

// Overlay the **live** org-level values for KPI #2 (`commit_tag_rate`), #4 (`open_mrs_without_review`),
// #8 (`mr_cycle_time`), #9 (`staff_active_ai`), #11 (`time_to_commit`), #12 (`ai_ops_ruleset`), and
// #13 (`author_coverage`) onto a computed bundle.
// These are sourced at serve time from the GitLab commit-tag / MR-cycle / coverage services, the
// AI-review worker's gap count, and the prompt repository — each input is optional; a null/absent input
// leaves that KPI's fixture cell untouched so the overlay is safe to call with partial data. The current
// week in the trailing `history` is patched too, consistent with the other overlay helpers. Pure:
// re-derives target/baseline/RAG via `remeasureCell` (no clock, no I/O).
export function withRealKpiCells(
  bundle: KpiBundle,
  inputs: {
    commitTag?: { numerator: number; denominator: number } | null
    mrCycle?: { avgDays: number | null } | null
    coverage?: { numerator: number; denominator: number } | null
    openMrsWithoutReview?: number | null
    // KPI #12 ruleset size = governed prompt rules (+ runbooks, currently untracked → not added here).
    aiOpsRuleset?: number | null
    // KPI #9 staff active with AI tools: numerator = contributors with ≥1 AI commit, denominator =
    // contributors in the window (active-contributor base, not full headcount — see the collector).
    staffActiveAi?: { numerator: number; denominator: number } | null
    // KPI #11 time-to-commit: median first-commit→merge lead time (days) over merged MRs.
    timeToCommit?: number | null
  },
  baseline: Baseline,
): KpiBundle {
  const patch = (cell: KpiCell): KpiCell => {
    const next = { ...cell }
    if (inputs.commitTag) {
      next.commit_tag_rate = remeasureCell(
        kpiDef('commit_tag_rate'),
        rate(inputs.commitTag.numerator, inputs.commitTag.denominator),
        bundle,
        baseline,
      )
    }
    if (inputs.mrCycle?.avgDays != null) {
      next.mr_cycle_time = remeasureCell(
        kpiDef('mr_cycle_time'),
        { value: inputs.mrCycle.avgDays },
        bundle,
        baseline,
      )
    }
    if (inputs.coverage) {
      next.author_coverage = remeasureCell(
        kpiDef('author_coverage'),
        rate(inputs.coverage.numerator, inputs.coverage.denominator),
        bundle,
        baseline,
      )
    }
    if (inputs.openMrsWithoutReview != null) {
      next.open_mrs_without_review = remeasureCell(
        kpiDef('open_mrs_without_review'),
        { value: inputs.openMrsWithoutReview },
        bundle,
        baseline,
      )
    }
    if (inputs.aiOpsRuleset != null) {
      next.ai_ops_ruleset = remeasureCell(
        kpiDef('ai_ops_ruleset'),
        { value: inputs.aiOpsRuleset },
        bundle,
        baseline,
      )
    }
    if (inputs.staffActiveAi && inputs.staffActiveAi.denominator > 0) {
      next.staff_active_ai = remeasureCell(
        kpiDef('staff_active_ai'),
        rate(inputs.staffActiveAi.numerator, inputs.staffActiveAi.denominator),
        bundle,
        baseline,
      )
    }
    if (inputs.timeToCommit != null) {
      next.time_to_commit = remeasureCell(
        kpiDef('time_to_commit'),
        { value: inputs.timeToCommit },
        bundle,
        baseline,
      )
    }
    return next
  }

  return {
    ...bundle,
    values: { ...bundle.values, org: { all: patch(bundle.values.org.all) } },
    history: bundle.history?.map((week) =>
      week.kw === bundle.kw ? { ...week, org: { all: patch(week.org.all) } } : week,
    ),
  }
}

// Overlay the latest Eval Run scores (REQ-0033) at serve time, exactly like the KB/GitLab overlays.
// Absent capability => that KPI keeps its null value; the dashboard renders it as `na`, which is the
// truth ("no run yet"), not a zero.
export function withEvalScores(
  bundle: KpiBundle,
  scores: Record<string, { numerator: number; denominator: number }>,
  baseline: Baseline,
): KpiBundle {
  const patch = (cell: KpiCell): KpiCell => {
    const next = { ...cell }
    for (const [id, s] of Object.entries(scores)) {
      // Only an eval KPI takes an eval score: an unknown key would otherwise throw at serve time, a
      // GitLab KPI id would be overwritten by a grading, and `__proto__` would land on the cell.
      const evalDef = KPI_CATALOGUE.find((k) => k.id === id && k.source === 'eval')
      if (evalDef === undefined) continue
      next[id] = remeasureCell(evalDef, rate(s.numerator, s.denominator), bundle, baseline)
    }
    return next
  }
  return {
    ...bundle,
    values: { ...bundle.values, org: { all: patch(bundle.values.org.all) } },
    // Patch the current week in `history` too, exactly like the other overlays: `rollingCell` derives
    // the trailing-window value by summing numerator/denominator across the slice, so a current week
    // left un-patched has no numerator/denominator and falls back to a stale null — the eval KPI would
    // read "na" the moment the dashboard switches to the rolling view, even with a live score present.
    history: bundle.history?.map((week) =>
      week.kw === bundle.kw ? { ...week, org: { all: patch(week.org.all) } } : week,
    ),
  }
}
