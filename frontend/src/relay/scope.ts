// Pure list-scoping logic for the relay surfaces (DESIGN-0008 §Home card). The Home card shows the
// live tickets assigned to the current user; the pipeline's ticket page (pipeline/ticketDesk.ts)
// builds its filters on the helpers here. All DOM-free and unit-tested.

import { LANGS, type RelayStatus, type RelayTicket } from './contract'

// A ticket is in my inbox when it is assigned to me in its own source (`isAssignedToMe`) and still
// owes an action. It used to be "addressed to my side", read off the ticket's DE→CN / CN→DE
// direction; that axis is no longer asked for, and the assignment names the developer directly.
export function inMyInbox(ticket: RelayTicket, me: Partial<Record<string, string>>): boolean {
  return isAssignedToMe(ticket, me) && isLive(ticket.status)
}

export function isLive(status: RelayStatus): boolean {
  return status !== 'Cancelled' && status !== 'Done'
}

// Trilingual + id + ref free-text match (DESIGN-0008 §trilingual search). Empty query matches all.
// Field by field: one string joined from all of them would let a phrase match across the seam
// between two fields that each hold only half of it.
export function matchesQuery(ticket: RelayTicket, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) {
    return true
  }
  return [ticket.id, ticket.requirementRef, ...LANGS.map((l) => ticket.title[l])].some((field) =>
    field.toLowerCase().includes(q),
  )
}

// A ticket is the user's when it is assigned to the user's identity in the ticket's own source (an
// ERPNext email, a Jira account id, a Workbench login). A source with no known identity has none.
export function isAssignedToMe(t: RelayTicket, me: Partial<Record<string, string>>): boolean {
  const mine = me[t.source]
  return !!mine && t.assignees.includes(mine)
}
