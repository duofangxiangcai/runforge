import type { CallContext, DbTime, PortRead, WriteContext, WriteOutcome } from '../types'

// TicketPort (EXT §2.3). A TicketRef is the source's own ticket id (ERPNext name, Jira key,
// AIWB-<n>); the source is derived from it the way the relay routes it.
export type TicketRef = string
export type TicketSourceName = 'erpnext' | 'jira' | 'internal'

export interface TicketFacts {
  ref: TicketRef
  source: 'erpnext' | 'jira' | 'internal'
  title: string
  description: string
  status: string
  ticketType: string
  repo: string
  project: string
  line: string
  creator: string
  assignees: string[]
  modifiedUtc: string
}

export interface TicketCreate {
  source: TicketSourceName
  title: { en: string; de?: string; zh?: string }
  description: string
  ticketType: string
  repo?: string
  project?: string
  line?: string
}

export interface TicketAmendment {
  text: string
  sourceMarker: 'advisor'
  acceptedBy: string
  acceptedAt: string
}

export interface ClarificationAnswer {
  questionId: string // the question comment's wb-effect marker
  answer: string
  by: string
  at: string
}

export type TicketWriteOp =
  | { kind: 'projectStatus'; ref: TicketRef; state: string }
  | { kind: 'comment'; ref: TicketRef }
  | { kind: 'create'; source: TicketSourceName }

export interface TicketPort {
  listIntake(
    source: TicketSourceName,
    since: DbTime,
    ctx: CallContext,
  ): Promise<PortRead<TicketFacts[]>>
  // The sources this deployment has configured (intake reads each when the flow names none).
  intakeSources(): TicketSourceName[]
  readTicket(ref: TicketRef, ctx: CallContext): Promise<PortRead<TicketFacts>>
  probeDeleted(
    refs: TicketRef[],
    ctx: CallContext,
  ): Promise<PortRead<{ deleted: TicketRef[]; readable: TicketRef[] }>>
  projectStatus(
    ref: TicketRef,
    p: { state: string; round: number },
    w: WriteContext,
  ): Promise<WriteOutcome<{ skipped?: 'same-state' | 'older-round' }>>
  comment(
    ref: TicketRef,
    body: string,
    w: WriteContext,
  ): Promise<WriteOutcome<{ commentId: string }>>
  create(req: TicketCreate, w: WriteContext): Promise<WriteOutcome<TicketRef>>
  // Advisor suggestions a person accepted (SAT's advisor_amendment view, K-053 / F-141).
  readAmendments(ref: TicketRef, ctx: CallContext): Promise<PortRead<TicketAmendment[]>>
  // Level-4 answers (F-154): ticket comments after a workbench question comment (marker line).
  readClarificationAnswers(
    ref: TicketRef,
    ctx: CallContext,
  ): Promise<PortRead<ClarificationAnswer[]>>
  assist(
    kind: 'summary' | 'form-suggest' | 'clarify',
    ref: TicketRef,
    ctx: CallContext,
  ): Promise<PortRead<string>>
  confirm(
    op: TicketWriteOp,
    w: WriteContext,
  ): Promise<PortRead<{ applied: boolean; value?: unknown }>>
}

export const TICKET_PORT = Symbol('TICKET_PORT')
