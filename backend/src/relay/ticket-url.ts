import { linkBase } from '../core/util/trailing-slash'
import { isInternalTicketId } from './internal/internal-config'
import { isJiraTicketId, type JiraConfig } from './jira/jira-config'

// Where a ticket can be opened, built on the server for the same two reasons as every other external
// link: the bases live in backend env (the browser must not learn them from a config endpoint just to
// string-concatenate), and a link guessed from a half-configured deployment 404s, which is worse than
// plain text. Each builder returns null when its base is unconfigured.

export interface TicketUrlBases {
  erpnext: string
  jira: string | null
  isJira: (id: string) => boolean
}

// The bases of a deployment: its ERPNext URL and its Jira config, which also says which refs are
// Jira's. The one place both link builders take them from.
export function ticketUrlBases(
  erpnext: string | undefined,
  jira: JiraConfig | null,
): TicketUrlBases {
  return {
    erpnext: erpnext ?? '',
    jira: jira?.baseUrl ?? null,
    isJira: (id) => isJiraTicketId(jira, id),
  }
}

// The Frappe desk URL for an HD Ticket (or the Jira browse page for a Jira ref, or the Workbench's own
// ticket page for an internal one), the form this repo's own runbooks already use
// (docs/erpnext-helpdesk-config-for-relay.md). The ref is encoded: it is external data, and a ref
// with a slash in it would otherwise silently produce a different path.
export function ticketUrl(ticketRef: string, bases: TicketUrlBases): string | null {
  if (ticketRef === '') return null
  // An internal ticket lives on the Workbench's own ticket page, which needs no configured base.
  if (isInternalTicketId(ticketRef))
    return `/pipeline/tickets?ticket=${encodeURIComponent(ticketRef)}`
  return trackerUrl(ticketRef, bases)
}

// The ticket in the tracker that holds it, outside the Workbench: ERPNext's desk or Jira's browse
// page. Null for an internal ticket, whose tracker is the Workbench itself, and for a source whose
// base is not configured.
export function trackerUrl(ticketRef: string, bases: TicketUrlBases): string | null {
  if (ticketRef === '' || isInternalTicketId(ticketRef)) return null
  if (bases.isJira(ticketRef)) {
    const jira = linkBase(bases.jira ?? undefined)
    return jira ? `${jira}/browse/${encodeURIComponent(ticketRef)}` : null
  }
  const root = linkBase(bases.erpnext)
  return root ? `${root}/app/hd-ticket/${encodeURIComponent(ticketRef)}` : null
}

// The injection token for `trackerUrl` bound to this deployment's bases (see relay.module.ts).
export const TICKET_LINK = Symbol('TICKET_LINK')
export type TicketLink = (ticketRef: string) => string | null

// `trackerUrl` over a deployment's bases. The ERPNext base is read per call: it is an integration
// setting an admin can change while the process runs.
export function ticketLinkFor(erpnext: () => string, jira: JiraConfig | null): TicketLink {
  return (id) => trackerUrl(id, ticketUrlBases(erpnext(), jira))
}
