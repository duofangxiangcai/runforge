// The Activity / Audit contract (DESIGN-0021) — the one shape across the `mock | real` seam. The page
// is a read-only window onto the governance-emitted audit log (DESIGN-0014-A): a paged/filtered/time-
// bounded timeline, a `correlationId` trace, and a single-record detail. It never writes.

export type ActivityAxis = 'connector' | 'agent'
export type ActivityOutcome = 'ok' | 'denied' | 'error'

export interface Attribution {
  agent: string
  prompt: string
  skills: string[]
}

// A read-only out-link from a record to the thing it acted on (ticket / MR / run).
export interface CrossLink {
  kind: 'ticket' | 'mr' | 'run'
  label: string
  to: string
  ref?: string
}

export interface ActivityRecord {
  id: string
  at: string
  actor: string
  action: string
  target?: string
  outcome: ActivityOutcome
  axis: ActivityAxis
  runId?: string
  attribution?: Attribution
  backend: string
  summary: string
  reason?: string
  crossLink: CrossLink | null
}

export interface ActivityQuery {
  axis?: ActivityAxis
  actor?: string
  backend?: string
  outcome?: ActivityOutcome
  action?: string
  runId?: string
  from?: string
  to?: string
  cursor?: string
  limit?: number
}

export interface ActivityPage {
  records: ActivityRecord[]
  nextCursor: string | null
}

export interface ActivityTrace {
  correlationId: string
  run: ActivityRecord | null
  records: ActivityRecord[]
}

export interface ActivityService {
  getRecords(query: ActivityQuery): Promise<ActivityPage>
  getTrace(correlationId: string): Promise<ActivityTrace>
  getRecord(id: string): Promise<ActivityRecord>
}
