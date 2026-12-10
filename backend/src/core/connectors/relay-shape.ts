import type {
  RelayDirection,
  RelayStatus,
  RelayTicket,
  RelayType,
} from '../../relay/relay-contract'

// The lifecycle guard of the connector axis (DESIGN-0014-B), over the HD Ticket contract. The relay
// HTTP routes let a person set any status by name; a tool an agent can call gets the stricter rule:
// one step forward, or a soft cancel. ERPNext still validates the status name itself.
export interface RelayFilter {
  status?: RelayStatus
  direction?: RelayDirection
  type?: RelayType
  owner?: string // matches any assignee
}

export const STATUS_ORDER: readonly RelayStatus[] = [
  'Open',
  'Accepted',
  'In Dev',
  'In Review',
  'Done',
]

// What `erpnext.relay.advance` accepts as `to`: never `Open` (nothing moves back to it).
export const ADVANCE_TARGETS: readonly RelayStatus[] = [...STATUS_ORDER.slice(1), 'Cancelled']

export function nextStatus(current: RelayStatus): RelayStatus | null {
  const i = STATUS_ORDER.indexOf(current)
  return i === -1 || i === STATUS_ORDER.length - 1 ? null : STATUS_ORDER[i + 1]
}

export function canAdvance(from: RelayStatus, to: RelayStatus): boolean {
  if (from === 'Done' || from === 'Cancelled') return false
  return to === 'Cancelled' || nextStatus(from) === to
}

export function matchesFilter(ticket: RelayTicket, filter: RelayFilter): boolean {
  return (
    (filter.status === undefined || ticket.status === filter.status) &&
    (filter.direction === undefined || ticket.direction === filter.direction) &&
    (filter.type === undefined || ticket.ticketType === filter.type) &&
    (filter.owner === undefined || ticket.assignees.includes(filter.owner))
  )
}
