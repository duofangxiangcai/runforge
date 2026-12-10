import { MCP_SERVICE_USERNAME } from '../../core/governance/identity'
import { sameTitle } from '../../core/kb/kb-shape'
import { APPROVAL_IDENTITY } from '../../core/identity/approval-identity'
import { isPreviewableImage } from '../attachment-rules'
import { wallClockToUtcIso } from '../ticket-time'
import { SYSTEM_ACTORS, textToDescriptionHtml } from '../hd-ticket-mapping'
import {
  RELAY_DIRECTIONS,
  type Attachment,
  type RelayDirection,
  type RelayStatus,
  type RelayTicket,
  type RelayStatusOption,
} from '../relay-contract'
import { internalId } from './internal-config'
import type {
  InternalActivityRow,
  InternalAttachmentMeta,
  InternalCommentRow,
  InternalTicketRow,
} from './internal-ticket.store'

// The six statuses in workflow order; Resolved stops the clock, Open keeps it running.
export const INTERNAL_STATUS_OPTIONS: RelayStatusOption[] = [
  { name: 'Open', category: 'Open' },
  { name: 'Accepted', category: 'Open' },
  { name: 'In Dev', category: 'Open' },
  { name: 'In Review', category: 'Open' },
  { name: 'Done', category: 'Resolved' },
  { name: 'Cancelled', category: 'Resolved' },
]

export const INTERNAL_TICKET_TYPES = ['Feature', 'Bug', 'Question', 'Spec'] as const

// Identities no person logs in as: the ERPNext mapping's set plus the two other unattended callers.
export const INTERNAL_SYSTEM_ACTORS: ReadonlySet<string> = new Set([
  ...SYSTEM_ACTORS,
  APPROVAL_IDENTITY.username,
  MCP_SERVICE_USERNAME,
])

const asStatus = (v: string): RelayStatus =>
  INTERNAL_STATUS_OPTIONS.some((o) => o.name === v) ? (v as RelayStatus) : 'Open'

const asDirection = (v: string): RelayDirection =>
  (RELAY_DIRECTIONS as readonly string[]).includes(v) ? (v as RelayDirection) : 'DE→CN'

const toAttachment = (a: InternalAttachmentMeta): Attachment => ({
  name: a.id,
  fileName: a.fileName,
  size: a.size,
  isImage: isPreviewableImage(a.fileName),
  at: a.at,
})

// A system identity has no login account, so its raw username is the name.
export interface InternalTicketExtra {
  comments?: InternalCommentRow[]
  activity?: InternalActivityRow[]
  attachments?: InternalAttachmentMeta[]
  names?: Map<string, string>
}

export function internalRowToTicket(
  row: InternalTicketRow,
  extra: InternalTicketExtra = {},
): RelayTicket {
  const nameOf = (user: string): string => extra.names?.get(user) ?? user
  return {
    id: internalId(row.seq),
    source: 'internal',
    title: sameTitle(row.subject),
    description: textToDescriptionHtml(row.description),
    direction: asDirection(row.direction),
    ticketType: row.ticketType,
    status: asStatus(row.status),
    ...(row.flowStatus ? { flowStatus: row.flowStatus } : {}),
    creator: row.creator,
    requirementRef: row.requirementRef,
    repo: row.repo,
    project: row.project ?? '',
    line: row.line ?? '',
    attachedDiagram: '',
    attachments: (extra.attachments ?? []).map(toAttachment),
    assignees: row.assignees,
    thread: [],
    comments: (extra.comments ?? []).map((c) => ({
      id: c.id,
      author: c.author,
      authorName: nameOf(c.author),
      text: c.text,
      at: c.at,
      pinned: false,
      attachments: c.attachments.map(toAttachment),
    })),
    activity: (extra.activity ?? []).map((a) => ({
      id: a.id,
      actor: a.actor,
      actorName: nameOf(a.actor),
      action: a.action,
      at: a.at,
      bySystem: INTERNAL_SYSTEM_ACTORS.has(a.actor),
    })),
    linkedMrs: [],
    modified: row.modified,
    modifiedUtc: wallClockToUtcIso(row.modified, 'UTC'),
  }
}
