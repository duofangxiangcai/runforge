import type { Identity } from '../core/governance/identity'
import type {
  AgentOption,
  AttachmentDownload,
  AttachmentUpload,
  CreateTicketInput,
  CreateWithAttachmentsResult,
  PostThreadInput,
  PostThreadResult,
  RelayReply,
  RelayStatus,
  RelayStatusOption,
  RelayTicket,
  RelayTicketTypeOption,
  SetAssigneesInput,
  SetStatusInput,
  TicketParts,
  TicketStatusRow,
  TransitionInput,
  UpdateTicketInput,
} from './relay-contract'
import type { TicketListQuery } from './relay.service'
import type { TicketRouting } from './ticket-routing'

// The prose of one ticket, for translation and the digest: stored subject, flattened description
// and each comment's text. The same shape from every source, so no caller knows which it is.
export interface TicketProse {
  subject: string
  description: string
  comments: { id: string; text: string }[]
}

// The method set a non-ERPNext ticket source serves RelayService (JiraRelayService,
// InternalRelayService). Each method mirrors the RelayService method of the same name, minus the
// `source` argument: RelayService has already picked the source by id or by the caller's `source`.
export interface SourceService {
  // Whether a ticket id belongs to this source.
  owns(id: string): boolean
  // RelayService hands in the callback that clears its list cache.
  setOnWrite(fn: () => void): void
  whoAmI(identity: Identity): Promise<string>
  list(identity: Identity, query?: TicketListQuery): Promise<RelayTicket[]>
  listStatuses(identity: Identity): Promise<TicketStatusRow[]>
  listStatusOptions(): RelayStatusOption[]
  listTicketTypeOptions(identity: Identity): Promise<RelayTicketTypeOption[]>
  searchAgents(identity: Identity, txt: string): Promise<AgentOption[]>
  get(identity: Identity, id: string): Promise<RelayTicket>
  readBody(identity: Identity, id: string): Promise<string>
  readTicketFields(
    identity: Identity,
    id: string,
    fields: readonly string[],
  ): Promise<Record<string, string | null>>
  readTicketParts(identity: Identity, id: string): Promise<TicketParts>
  // The status and routing fields as stored, for the routing checks of an update (`ticket-routing.ts`).
  readRouting(identity: Identity, id: string): Promise<TicketRouting & { status: RelayStatus }>
  readParticipants(
    identity: Identity,
    id: string,
  ): Promise<{ creator: string; assignees: string[] }>
  // Subject, description and comments as plain text, for RelayService's translation and digest.
  readProse(identity: Identity, id: string): Promise<TicketProse>
  probeTicket(identity: Identity, id: string): Promise<'present' | 'gone'>
  readAttachment(
    identity: Identity,
    ticketId: string,
    attachmentId: string,
  ): Promise<AttachmentDownload>
  create(identity: Identity, input: CreateTicketInput): Promise<RelayTicket>
  createWithAttachments(
    identity: Identity,
    input: CreateTicketInput,
    files: AttachmentUpload[],
    assignees?: string[],
  ): Promise<CreateWithAttachmentsResult>
  update(identity: Identity, input: UpdateTicketInput): Promise<RelayTicket>
  transition(identity: Identity, input: TransitionInput): Promise<RelayTicket>
  setStatus(identity: Identity, input: SetStatusInput): Promise<RelayTicket>
  // The workflow's stage (WFR ticketProjection, written by EXT TicketPort.projectStatus) as this source
  // keeps it, and whether the source shows it now (EXT's read-back confirm).
  projectFlowStatus(identity: Identity, id: string, flowStatus: string): Promise<void>
  flowStatusReflects(identity: Identity, id: string, flowStatus: string): Promise<boolean>
  setAssignees(identity: Identity, input: SetAssigneesInput): Promise<RelayTicket>
  postThread(
    identity: Identity,
    input: PostThreadInput,
    files?: AttachmentUpload[],
  ): Promise<PostThreadResult>
  readCommentTexts(
    identity: Identity,
    id: string,
  ): Promise<{ id: string; text: string; at: string }[]>
  postPlainComment(identity: Identity, id: string, text: string): Promise<void>
  // The comments created on `dayKey` ('YYYY-MM-DD'), each with its ticket's subject.
  repliesForDay(identity: Identity, dayKey: string): Promise<RelayReply[]>
}
