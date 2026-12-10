// RelayService's ERPNext reads under an already-built Frappe client: the ticket list and replies
// reads, which throw on failure, and the side reads a ticket view can live without (thread, files,
// assignment, status vocabulary), which degrade to an empty answer instead. A plain class the
// facade constructs, handing it the facade's own logger; never a Nest provider.
import type { Logger } from '@nestjs/common'
import type { FrappeDoc, ListDocsOptions } from '../core/connectors/frappe'
import { errorMessage } from '../core/util/error-message'
import type { FrappeClientFactory } from './frappe-client.factory'
import { hdTicketToTicket, scalarText, unescapeHdText } from './hd-ticket-mapping'
import type { RelayReply, RelayTicket } from './relay-contract'
import type { TicketListQuery } from './relay.service'
import { wallClockToUtcIso } from './ticket-time'
import { OptionalHdFields } from './erpnext-optional-fields'
import {
  FRAPPE_FILE,
  FRAPPE_TODO,
  HD_COMMENT,
  HD_TICKET,
  HD_TICKET_STATUS,
} from './erpnext-doctypes'

// The columns hdTicketToTicket reads, which is all the list response is built from; the two project
// fields come on top where the instance has them (`OptionalHdFields`).
const HD_TICKET_LIST_FIELDS = [
  'name',
  'subject',
  'description',
  'custom_direction',
  'ticket_type',
  'status',
  'raised_by',
  'owner',
  'custom_requirement_ref',
  'custom_repo',
  'modified',
] as const
// Statuses that hdStatusToRelay maps to Done/Cancelled (ours and the native ones).
const FINISHED_HD_STATUSES = ['Done', 'Cancelled', 'Resolved', 'Closed']

export type FrappeClient = Awaited<ReturnType<FrappeClientFactory['forIdentity']>>

export const str = (doc: FrappeDoc, key: string): string =>
  typeof doc[key] === 'string' ? (doc[key] as string) : ''

export class ErpnextTicketReads {
  // Which statuses this ERPNext instance actually has (`HD Ticket Status` records). Read once per
  // process and remembered — it is deployment shape, not per-request state, and a transition is the
  // one call that cannot afford to guess wrong. A failed read answers "unknown" for that call, which
  // is exactly the 2A mapping this code has always used: never let a status-list hiccup turn a
  // working transition into an error. It is NOT remembered, so the next transition reads again
  // rather than one blip pinning the native mapping for the life of the process.
  private statuses: ReadonlySet<string> | null = null

  // Whether this instance has the workbench project fields (design record 2026-11-04, §5.1).
  private readonly projectFields = new OptionalHdFields()

  constructor(private readonly logger: Logger) {}

  // The ticket list for RelayService.list, mapped in `timeZone` (ERPNEXT_TIME_ZONE) and not yet
  // title-translated. Opt-in paging: with no options this is still the whole table.
  async listTickets(
    client: FrappeClient,
    query: TicketListQuery,
    timeZone: string,
  ): Promise<RelayTicket[]> {
    const paged = query.limit !== undefined || !!query.offset || !!query.open
    const options: ListDocsOptions = { orderBy: 'modified desc, name desc' }
    if (query.limit !== undefined) options.limit = query.limit
    if (query.offset) options.start = query.offset
    if (query.open) options.extraFilters = [['status', 'not in', FINISHED_HD_STATUSES]]
    const docsRead = this.projectFields.list(HD_TICKET_LIST_FIELDS, (fields) =>
      client.listDocs(HD_TICKET, undefined, fields, options),
    )
    // A paged read only needs the ToDo rows of its own tickets; the full list reads the table's.
    const todosRead = paged
      ? docsRead.then((docs) =>
          this.readAllAssignees(
            client,
            docs.map((d) => scalarText(d.name)),
          ),
        )
      : this.readAllAssignees(client)
    const [docs, todos] = await Promise.all([docsRead, todosRead])
    // Group once, then look up per row: a ToDo names its ticket, so the whole list's assignment
    // comes from a single read rather than one per ticket.
    const byTicket = new Map<string, FrappeDoc[]>()
    for (const t of todos) {
      const id = str(t, 'reference_name')
      const bucket = byTicket.get(id)
      if (bucket) bucket.push(t)
      else byTicket.set(id, [t])
    }
    return docs.map((d) =>
      hdTicketToTicket(d, [], [], byTicket.get(scalarText(d.name)) ?? [], [], timeZone),
    )
  }

  // The real replies (HD Ticket Comment) created on `dayKey`, newest first, each with its ticket's
  // subject. ERPNext stores `creation` as a site-local naive string, so the day is a half-open range
  // on it, filtered server-side: both reads used to be unpaged full-table reads (every comment ever,
  // every ticket), a sizing cliff on a real instance. The prefix check stays as the definition of
  // "that day" and costs nothing on the already-narrowed rows. Only the referenced tickets are read.
  async repliesForDay(
    client: FrappeClient,
    dayKey: string,
    timeZone: string,
  ): Promise<RelayReply[]> {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(dayKey) ? new Date(`${dayKey}T00:00:00Z`) : null
    if (!day || Number.isNaN(day.getTime())) return []
    const nextDay = new Date(day.getTime() + 86_400_000).toISOString().slice(0, 10)
    const comments = await client.listDocs(
      HD_COMMENT,
      undefined,
      ['reference_ticket', 'content', 'commented_by', 'creation'],
      {
        extraFilters: [
          ['creation', '>=', dayKey],
          ['creation', '<', nextDay],
        ],
      },
    )
    const sameDay = comments.filter((c) => str(c, 'creation').startsWith(dayKey))
    if (sameDay.length === 0) return []
    const ids = [...new Set(sameDay.map((c) => str(c, 'reference_ticket')))]
    const tickets = await client.listDocs(HD_TICKET, undefined, ['name', 'subject'], {
      extraFilters: [['name', 'in', ids]],
    })
    const subjectById = new Map(
      tickets.map((t) => [scalarText(t.name), unescapeHdText(str(t, 'subject'))]),
    )
    return sameDay
      .map((c) => {
        const ticketId = str(c, 'reference_ticket')
        return {
          ticketId,
          subject: subjectById.get(ticketId) || ticketId,
          text: str(c, 'content'),
          author: str(c, 'commented_by'),
          at: str(c, 'creation'),
          atUtc: wallClockToUtcIso(str(c, 'creation'), timeZone),
        }
      })
      .sort((a, b) => b.at.localeCompare(a.at))
  }

  // What people wrote and what happened to the ticket, in one call to Helpdesk's own aggregate.
  //
  // One call rather than two listDocs: the aggregate joins each row to its author (so no second lookup
  // to turn "Administrator" into a name) and applies Helpdesk's own permission checks per collection —
  // a caller who may not read the history gets an empty list back from Helpdesk rather than a 403 that
  // would take the whole ticket down.
  //
  // Tolerated like the files and the assignment: a ticket nobody can show the history of is still
  // worth opening, so a refusal degrades to an empty feed and a warning rather than an error.
  async readActivities(
    client: FrappeClient,
    id: string,
  ): Promise<{ comments: FrappeDoc[]; history: FrappeDoc[] }> {
    try {
      return await client.getTicketActivities(id)
    } catch (err) {
      this.logger.warn(`Activity read failed for ticket ${id}: ${errorMessage(err)}`)
      return { comments: [], history: [] }
    }
  }

  // Every ticket's assignment in one read, for the list. Narrowed to the three columns the grouping
  // needs — this is the whole ToDo table filtered to ticket rows, so a `fields=["*"]` read of it would
  // be far heavier than the ticket list it accompanies.
  //
  // Tolerated like the thread: a list without assignment is far more useful than no list at all.
  private async readAllAssignees(client: FrappeClient, ticketIds?: string[]): Promise<FrappeDoc[]> {
    if (ticketIds?.length === 0) return []
    try {
      return await client.listDocs(
        FRAPPE_TODO,
        { reference_type: HD_TICKET },
        ['reference_name', 'allocated_to', 'status'],
        ticketIds ? { extraFilters: [['reference_name', 'in', ticketIds]] } : undefined,
      )
    } catch (err) {
      this.logger.warn(`ToDo list read failed: ${errorMessage(err)}`)
      return []
    }
  }

  // The `File` docs attached to one ticket. Filtered on the attachment link, never an unfiltered read
  // of every file on the site. Tolerated like the thread: a ticket still renders without its files.
  async readAttachments(client: FrappeClient, id: string): Promise<FrappeDoc[]> {
    try {
      return await client.listDocs(FRAPPE_FILE, {
        attached_to_doctype: HD_TICKET,
        attached_to_name: id,
      })
    } catch (err) {
      this.logger.warn(`File read failed for ticket ${id}: ${errorMessage(err)}`)
      return []
    }
  }

  // The ToDo documents that assign this ticket. Assignment is not readable off the ticket document:
  // Frappe keeps it in ToDo rows (`reference_type`/`reference_name`), with `_assign` as a cache that a
  // single-document read does not even return. Frappe's own `assign_to.get` queries ToDo the same way.
  //
  // Cancelled/Closed rows are filtered in `todosToAssignees` rather than in the query: `listDocs`
  // encodes every filter as an equality, and widening that shared encoding for one caller is a bigger
  // change than dropping two rows here. A ticket has a handful of ToDos, not a table's worth.
  //
  // Tolerated like the thread and the files: a ticket still renders without its assignment.
  async readAssignees(client: FrappeClient, id: string): Promise<FrappeDoc[]> {
    try {
      return await client.listDocs(FRAPPE_TODO, { reference_type: HD_TICKET, reference_name: id }, [
        'name',
        'allocated_to',
        'status',
      ])
    } catch (err) {
      this.logger.warn(`ToDo read failed for ticket ${id}: ${errorMessage(err)}`)
      return []
    }
  }

  // Whether `commentName` is a comment on `ticketId`. Read under the acting user's own credential, so
  // a comment they may not see answers the same way one that does not exist does: false, and the
  // caller gets the same 404 either way.
  async commentBelongsTo(
    client: FrappeClient,
    commentName: string,
    ticketId: string,
  ): Promise<boolean> {
    try {
      const comment = await client.getDoc(HD_COMMENT, commentName)
      return str(comment, 'reference_ticket') === ticketId
    } catch {
      return false
    }
  }

  async statusVocabulary(client: FrappeClient): Promise<ReadonlySet<string>> {
    if (this.statuses) return this.statuses
    try {
      const docs = await client.listDocs(HD_TICKET_STATUS, undefined, ['name'])
      this.statuses = new Set(docs.map((d) => scalarText(d.name)))
    } catch (err) {
      this.logger.warn(
        `HD Ticket Status read failed, using the native mapping for now: ${errorMessage(err)}`,
      )
      return new Set()
    }
    return this.statuses
  }
}
