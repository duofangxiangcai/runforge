import type { WorkflowDefinitionView } from '@/workflow/contract'

// Display-only station data for the pipeline page. The engine's reads (GET /api/board, GET
// /api/runs) carry station ids only: no order, no traits, no list of a line's stations. That comes
// from GET /api/workflows/:name/definition, the active version's line definition. A station the
// definition does not name (an older version's station, say) is drawn as the data shows it, and a
// workflow with no active version is drawn from the data alone. Nothing here decides behaviour:
// where a run may move is the engine's answer, never this file's.

/** The station ids the locale names (`runViews.station.*`); any other id is shown verbatim. */
const NAMED_STATIONS = new Set([
  // The shipped lines' stations.
  'spec',
  'plan',
  'plan-lead',
  'implement',
  'qa',
  'review',
  'release-gate',
  'release',
  'docs',
  'done',
  'aborted',
  'triage',
  'author',
  'config',
  // Ids older lines used: a run pinned to an older version can still stand on one.
  'intake',
  'planning',
  'implementing',
  'human_review',
  'release_gate',
  'documentation',
  'answering',
  'blocked',
  'suspended',
  'cancelled',
])

/** The name a person reads for a station: the locale's, or the id itself when no locale names it. */
export function stationLabel(id: string, t: (key: string) => string): string {
  return NAMED_STATIONS.has(id) ? t(`runViews.station.${id}`) : id
}

const stationOf = (definition: WorkflowDefinitionView | null, id: string) =>
  definition?.stations.find((s) => s.id === id) ?? null

/** True when the line's definition names this station. */
export function isDefinedStation(definition: WorkflowDefinitionView | null, id: string): boolean {
  return stationOf(definition, id) !== null
}

/**
 * The order the flow draws stations in: the definition's own order first, then every id the data
 * showed that the definition does not name, in the order the data first showed it. `ids` may
 * repeat. Without a definition the data's own order stands.
 */
export function orderStations(
  definition: WorkflowDefinitionView | null,
  ids: Iterable<string>,
): string[] {
  const seen = [...new Set(ids)]
  if (!definition) return seen
  const declared = definition.stations.map((s) => s.id)
  return [
    ...declared.filter((id) => seen.includes(id)),
    ...seen.filter((id) => !declared.includes(id)),
  ]
}

/** The icon a station is drawn with, from what the definition says about it. */
export function stationIcon(definition: WorkflowDefinitionView | null, id: string): string {
  const station = stationOf(definition, id)
  if (!station) return 'Grid'
  if (station.terminal === 'success') return 'CircleCheck'
  if (station.terminal === 'abort') return 'CircleClose'
  if (station.humanGate) return 'User'
  if (station.entry) return 'Download'
  if (station.dispatches) return 'Cpu'
  return 'Grid'
}

/** A station no run walks onward from: one of the line's abort terminals. */
export function isOffLineStation(definition: WorkflowDefinitionView | null, id: string): boolean {
  return stationOf(definition, id)?.terminal === 'abort'
}

/** One station as the pipeline page's flow draws it. */
export interface StationNodeData {
  id: string
  /** The icon the definition's traits pick; neutral when the definition names no such station. */
  icon: string
  /** Drawn in the off-line row: a station no run walks onward from. */
  offLine: boolean
  /** Runs working at this station (board state `active`). */
  active: number
  /** Runs held at this station (board state `held`, every hold reason together). */
  held: number
  /** When the oldest of those holds began; null when nothing is held here. */
  oldestHold: string | null
  /** True when the station has no run right now and is drawn because the line names it. */
  unseen: boolean
}

/** One line of the flow: a workflow and every station its runs stand on. */
export interface FlowRow {
  key: string
  title: string
  nodes: StationNodeData[]
  /** The workflow has an active version, so the line's own definition draws this row. */
  defined: boolean
  /** The data shows stations the definition does not name, so they are drawn as the data shows them. */
  custom: boolean
}
