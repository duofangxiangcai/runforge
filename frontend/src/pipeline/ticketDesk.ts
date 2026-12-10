import type { RelayTicket } from '@/relay/contract'
import { isAssignedToMe, isLive, matchesQuery } from '@/relay/scope'
import type { RunRowView } from '@/workflow/contract'

// The pipeline's ticket page: what its list shows and how its rows are drawn. Pure, so the
// components only render it.

export type DeskScope = 'open' | 'all'

// The longest requirement reference the tracker stores (ERPNext's Data field). Keep in step with
// REQUIREMENT_REF_MAX in backend/src/relay/relay.controller.ts, which refuses a longer one.
export const REQUIREMENT_REF_MAX = 140

export interface DeskFilter {
  query: string
  scope: DeskScope
  // Only the tickets assigned to the signed-in user, by the identity of each ticket's own source.
  mine: boolean
  me: Partial<Record<string, string>>
  // Whether a status counts as finished in its source (Helpdesk's `Resolved` category), for the
  // statuses this build has no name for.
  resolved: (status: string, source: string) => boolean
  // One status by name, on top of the scope: the list puts the scope on "all" when one is picked, so a
  // finished status is reachable.
  status?: string
  // One source; unset or empty is every source.
  source?: string
  // The ticket open beside the list stays in it whatever the filter says: setting it to Done must not
  // pull it out from under the reader.
  keep?: string | null
}

function isOpen(t: RelayTicket, resolved: DeskFilter['resolved']): boolean {
  return isLive(t.status) && !resolved(t.status, t.source)
}

// The query reaches further than the classic list's: the repository and the assignees are on every
// row here, so a person looks for them too.
function matchesDeskQuery(t: RelayTicket, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  if (matchesQuery(t, q)) return true
  return [t.repo, ...t.assignees].some((v) => v.toLowerCase().includes(q))
}

// Newest first by the UTC stamp, the only one that compares across sources; the source's own stamp
// for a row without it, and the id as the tie-break so the order holds still between reads. A ticket
// written here (a new one, an edit) therefore moves to the top, where the person who wrote it looks.
const recency = (t: RelayTicket) => t.modifiedUtc || t.modified
function newestFirst(a: RelayTicket, b: RelayTicket): number {
  const ra = recency(a)
  const rb = recency(b)
  if (ra !== rb) return ra < rb ? 1 : -1
  return a.id.localeCompare(b.id)
}

export function deskTickets(tickets: RelayTicket[], filter: DeskFilter): RelayTicket[] {
  return tickets
    .filter(
      (t) =>
        t.id === filter.keep ||
        ((filter.scope === 'all' || isOpen(t, filter.resolved)) &&
          (!filter.status || t.status === filter.status) &&
          (!filter.source || t.source === filter.source) &&
          (!filter.mine || isAssignedToMe(t, filter.me)) &&
          matchesDeskQuery(t, filter.query)),
    )
    .sort(newestFirst)
}

/** A stable hue per person, so one person's avatar has one colour wherever it appears. */
export function personHue(person: string): number {
  let hash = 0
  for (const ch of person) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0
  return hash % 360
}

/** The project's own name, without the groups in front of it. */
export function repoShortName(repo: string): string {
  return repo.split('/').findLast(Boolean) ?? ''
}

export type StatusTone = 'neutral' | 'accepted' | 'progress' | 'review' | 'done' | 'cancelled'

const TONES: Record<string, StatusTone> = {
  Open: 'neutral',
  Accepted: 'accepted',
  'In Dev': 'progress',
  'In Review': 'review',
  Done: 'done',
  Cancelled: 'cancelled',
}

/**
 * The colour family of a status. A status this build has no name for falls back on its Helpdesk
 * category: `Resolved` reads as done, `Paused` (the clock held, the ticket waiting on someone) as
 * review, anything else as neutral.
 */
export function statusTone(status: string, category?: string): StatusTone {
  const known = TONES[status]
  if (known) return known
  if (category === 'Resolved') return 'done'
  if (category === 'Paused') return 'review'
  return 'neutral'
}

/** A ticket's runs, the most recently changed first; the higher run number first on a tie. */
export function runsNewestFirst<T extends Pick<RunRowView, 'id' | 'updatedAt'>>(runs: T[]): T[] {
  return [...runs].sort((a, b) => {
    if (a.updatedAt === b.updatedAt) return b.id - a.id
    return a.updatedAt < b.updatedAt ? 1 : -1
  })
}

/**
 * A comment's time as a label: date and minutes. The tracker's stamp is a site-local naive string
 * (ERPNext) or a UTC one (Jira, internal) that this page never does arithmetic on, so it is cut, not
 * converted; a stamp of another shape shows as it came.
 */
export function stampLabel(at: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(at)
  return m ? `${m[1]} ${m[2]}` : at
}

/** The repositories the tickets name, once each and in order, the one held among them. */
export function knownRepos(tickets: Pick<RelayTicket, 'repo'>[], held = ''): string[] {
  const repos = new Set(tickets.map((t) => t.repo.trim()).filter(Boolean))
  if (held.trim()) repos.add(held.trim())
  return [...repos].sort((a, b) => a.localeCompare(b))
}
