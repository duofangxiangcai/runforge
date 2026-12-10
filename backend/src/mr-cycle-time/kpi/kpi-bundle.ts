// The canonical KPI bundle (DESIGN-0018 §`kpi-latest.json` schema) — the artifact the REQ-0026
// collector writes and the REQ-0018 dashboard's pure `aiOps` logic consumes unchanged across the
// `mock|real` seam. Rate KPIs carry `{numerator, denominator}` so team/org rollups and Δ-vs-baseline
// recompute *exactly* (never an average-of-averages); every measurement carries `source` + `asOf` for
// provenance. The frontend mirrors these types in `src/aiOps/contract.ts`.

export type KpiKind = 'rate' | 'count' | 'duration'
export type KpiUnit = 'percent' | 'count' | 'days'
export type KpiDirection = 'higher' | 'lower'
// 'eval' = REQ-0033's eval pipeline (a graded pass over a curated dataset), as distinct from the
// process KPIs read out of GitLab.
export type KpiSource = 'gitlab' | 'promptdb' | 'proxy' | 'mixed' | 'eval'
export type Rag = 'green' | 'amber' | 'red' | 'na'
export type Ampel = 'green' | 'yellow' | 'red'
export type Team = 'DE' | 'CN'

// A KPI catalogue entry: definition + per-week targets (keyed by ISO week "2"|"4"|"6"|"8").
export interface KpiDef {
  id: string
  no: number
  label: string
  kind: KpiKind
  unit: KpiUnit
  direction: KpiDirection
  source: KpiSource
  proxy: boolean
  targets: Record<string, number | null>
}

// One KPI's computed value at one scope bucket.
export interface Measurement {
  value: number | null
  numerator?: number
  denominator?: number
  target: number | null
  baseline: number | null
  delta: number | null
  rag: Rag
  source: KpiSource
  asOf: string
  // Provenance: true only for cells the collector overlaid with a **live** source at serve time (the
  // three overlay helpers route through `remeasureCell`, which sets this). Absent on the GitLab-fixture
  // cells from the base `cellFor`. The dashboard uses it to tell live KPIs from demo fixtures.
  real?: boolean
}

// A KpiCell is a map keyed by KpiDef.id → its Measurement at that scope bucket.
export type KpiCell = Record<string, Measurement>

// The per-developer performance row (role-gated payload — the BFF omits it for non-AI-Ops roles).
export interface DeveloperRow {
  id: string
  alias: string
  team: Team
  matrix: { tagRate: number; aiRatio: number; covPct: number; mrKi: number }
  trend: 'up' | 'flat' | 'down'
  ampel: Ampel
}

export interface SourceStatus {
  status: 'ok' | 'degraded' | 'proxy'
  readAt: string
  note?: string
}

// One week's computed values at every scope — the unit a trailing/rolling window aggregates over.
// Identical shape to `KpiBundle.values` so the frontend's rolling window can roll several weeks into
// one cell.
export interface WeekValues {
  kw: number
  window: { start: string; end: string }
  org: Record<'all', KpiCell>
  team: Record<Team, KpiCell>
  individual: Record<string, KpiCell>
}

export interface KpiBundle {
  schemaVersion: string
  asOf: string
  kw: number
  window: { start: string; end: string }
  scope: { group: string; projects: string[] }
  baselineKw: number
  kpis: KpiDef[]
  values: {
    org: Record<'all', KpiCell>
    team: Record<Team, KpiCell>
    individual: Record<string, KpiCell>
  }
  // Trailing weekly snapshots (oldest→newest, current KW last) so the dashboard can show a **rolling**
  // window — not just one noisy week — for the rate KPIs. Optional/additive: a bundle without it renders
  // the single-week view unchanged. The collector accumulates it across weekly runs.
  history?: WeekValues[]
  developers: DeveloperRow[]
  sources: Record<string, SourceStatus>
}

// The major version of the bundle shape this build supports (the frontend checks the same major).
export const KPI_SCHEMA_VERSION = '1.0.0'

// Collector invariant (DESIGN-0018 §Validation contract). Plain JSON Schema can enforce enums +
// `dependentRequired`, but the cross-field rule *"kind:'rate' ⇒ numerator+denominator present"* cannot
// be correlated by id, so it stays a unit-tested invariant here: the collector validates the bundle
// **before** emitting it and fails the run rather than write a malformed artifact. Returns the list of
// problems (empty = valid). ajv/JSON-Schema runtime validation stays behind the seam.
export function validateBundle(bundle: KpiBundle): string[] {
  const problems: string[] = []
  if (bundle.schemaVersion.split('.')[0] !== KPI_SCHEMA_VERSION.split('.')[0]) {
    problems.push(`schemaVersion major mismatch: ${bundle.schemaVersion} != ${KPI_SCHEMA_VERSION}`)
  }
  const rateIds = new Set(bundle.kpis.filter((k) => k.kind === 'rate').map((k) => k.id))

  const checkCell = (where: string, cell: KpiCell) => {
    for (const [id, m] of Object.entries(cell)) {
      if (rateIds.has(id) && m.value !== null) {
        if (m.numerator === undefined || m.denominator === undefined) {
          problems.push(`${where}.${id}: rate KPI missing numerator/denominator (cannot roll up)`)
        }
      }
    }
  }
  const checkValues = (where: string, values: KpiBundle['values']) => {
    checkCell(`${where}.org.all`, values.org.all)
    for (const [team, cell] of Object.entries(values.team)) {
      checkCell(`${where}.team.${team}`, cell)
    }
    for (const [dev, cell] of Object.entries(values.individual)) {
      checkCell(`${where}.individual.${dev}`, cell)
    }
  }
  checkValues('values', bundle.values)
  // Every archived week must satisfy the same rate-cell invariant — a rolling window aggregates them.
  for (const week of bundle.history ?? []) {
    // Passed field by field, so a week shape that drifts from `values` fails to compile here.
    checkValues(`history.KW${week.kw}`, {
      org: week.org,
      team: week.team,
      individual: week.individual,
    })
  }
  return problems
}
