import { ApiError, apiFetch } from '@/api'
import type {
  BoardRow,
  GateAuditView,
  JournalRow,
  PanelLaneRow,
  PanelStateRow,
  VerdictRow,
  HealthAlertRow,
  PendingItemRow,
  PlanView,
  RunListRow,
  RunPageView,
  WorkflowDefinitionView,
  WorkflowsView,
} from './contract'

// The read side of the new engine (backend/src/engine/hac/hac.controller.ts): the board, the Run
// list, one Run's page, Plans, workflows, PendingItems and HealthAlerts. The backend answers DB view
// rows in snake_case; each row's top-level keys become camelCase here, jsonb contents stay as they
// were stored (their keys are already camelCase, and answer maps are keyed by question id).

const camelKey = (key: string) => key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase())

export function camelRow<T>(row: unknown): T {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row as Record<string, unknown>))
    out[camelKey(key)] = value
  return out as T
}

const camelRows = <T>(rows: unknown): T[] => {
  if (!Array.isArray(rows)) throw new Error('The answer carried no rows')
  return rows.map((r) => camelRow<T>(r))
}

const camelOptional = (rows: unknown) =>
  rows === null || rows === undefined ? null : camelRows<Record<string, unknown>>(rows)

export interface RunListFilter {
  state?: string
  // A hold reason or a dispatch deferral kind.
  cause?: string
  workflow?: string
  limit?: number
}

export async function fetchRuns(filter: RunListFilter = {}): Promise<RunListRow[]> {
  return camelRows<RunListRow>(await apiFetch<unknown>('/api/runs', { query: { ...filter } }))
}

export async function fetchRunPage(runId: string): Promise<RunPageView> {
  const raw = camelRow<Record<string, unknown>>(
    await apiFetch<unknown>(`/api/runs/${encodeURIComponent(runId)}`),
  )
  return {
    ...raw,
    counters: camelRows(raw.counters),
    alerts: camelRows(raw.alerts),
    refusals: camelRows(raw.refusals),
    decisions: camelRows(raw.decisions),
    effects: camelRows(raw.effects),
    history: camelRows(raw.history),
    attempts: camelOptional(raw.attempts),
    cost: camelOptional(raw.cost),
    ticketMark: camelOptional(raw.ticketMark),
    workspaces: camelOptional(raw.workspaces),
    usage: camelOptional(raw.usage),
  } as RunPageView
}

export async function fetchPlan(planId: string): Promise<PlanView> {
  const raw = camelRow<Record<string, unknown>>(
    await apiFetch<unknown>(`/api/plans/${encodeURIComponent(planId)}`),
  )
  return { ...raw, members: camelRows(raw.members) } as PlanView
}

export async function fetchWorkflows(): Promise<WorkflowsView> {
  const raw = await apiFetch<{ workflows: unknown; quarantines: unknown; dispatchHolds: unknown }>(
    '/api/workflows',
  )
  return {
    workflows: Array.isArray(raw.workflows) ? (raw.workflows as WorkflowsView['workflows']) : [],
    quarantines: camelRows(raw.quarantines),
    dispatchHolds: camelRows(raw.dispatchHolds),
  }
}

export async function fetchBoard(): Promise<BoardRow[]> {
  return camelRows<BoardRow>(await apiFetch<unknown>('/api/board'))
}

// The line definition of a workflow's active version: stations in declaration order, their traits
// and the transitions between them. Null when the name has no active version (a 404, or an empty
// answer): the page then draws the line from the stations the data shows.
export async function fetchWorkflowDefinition(
  name: string,
): Promise<WorkflowDefinitionView | null> {
  let raw: unknown
  try {
    raw = await apiFetch<unknown>(`/api/workflows/${encodeURIComponent(name)}/definition`)
  } catch (e) {
    if (e instanceof ApiError && e.isNotFound) return null
    throw e
  }
  if (raw === null || raw === undefined) return null
  const row = camelRow<Record<string, unknown>>(raw)
  return {
    ...row,
    stations: camelRows(row.stations),
    transitions: camelRows(row.transitions),
  } as WorkflowDefinitionView
}

export async function fetchPendingItems(
  filter: { station?: string; state?: string } = {},
): Promise<PendingItemRow[]> {
  return camelRows<PendingItemRow>(await apiFetch<unknown>('/api/pending-items', { query: filter }))
}

export async function fetchHealthAlerts(): Promise<HealthAlertRow[]> {
  return camelRows<HealthAlertRow>(await apiFetch<unknown>('/api/health-alerts'))
}

export async function fetchVerdicts(runId: string): Promise<VerdictRow[]> {
  return camelRows<VerdictRow>(
    await apiFetch<unknown>(`/api/runs/${encodeURIComponent(runId)}/verdicts`),
  )
}

export async function fetchJournal(runId: string): Promise<JournalRow[]> {
  return camelRows<JournalRow>(
    await apiFetch<unknown>(`/api/runs/${encodeURIComponent(runId)}/journal`),
  )
}

export async function fetchGateAudit(attemptId: string): Promise<GateAuditView> {
  const raw = camelRow<Record<string, unknown>>(
    await apiFetch<unknown>(`/api/attempts/${encodeURIComponent(attemptId)}/gate-audit`),
  )
  const panels = camelRows<PanelStateRow>(raw.panels).map((p) => ({
    ...p,
    lanes: camelRows<PanelLaneRow>(p.lanes),
  }))
  return { ...raw, audit: camelRows(raw.audit), panels } as GateAuditView
}

// The Attempt's transcript (JSON lines, Admin only), as the raw text the page shows.
export async function fetchTranscript(attemptId: string): Promise<string> {
  return apiFetch<string>(`/api/attempts/${encodeURIComponent(attemptId)}/transcript`, {
    parse: 'text',
  })
}
