// Delivers a level-4 escalation to the work order's own ticket, as a comment a developer will see
// there (DESIGN suspension-lifecycle §escalation routing). `routeEscalation` composes the
// destination (`to: 'ticket'`); this port is what actually writes it. The HARNESS writes the
// comment — the agent that raised the escalation never gets a handle on this port.
export interface TicketCommentPort {
  // `ticketRef` is the work order's own ticket, as carried on JobRun.ticketRef.
  post(input: { targetSite: string; ticketRef: string; comment: string }): Promise<void>
}

export const TICKET_COMMENT_PORT = Symbol('TICKET_COMMENT_PORT')
