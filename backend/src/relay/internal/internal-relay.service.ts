import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { AuthAccountStore } from '../../core/governance/auth-account.store'
import { GovernanceService } from '../../core/governance/governance.service'
import { AGENT_ROLE, type Identity } from '../../core/governance/identity'
import { errorMessage } from '../../core/util/error-message'
import { actionToHdStatus, extractLinks } from '../hd-ticket-mapping'
import {
  RELAY_DIRECTIONS,
  type AgentOption,
  type AttachmentDownload,
  type AttachmentUpload,
  type CreateTicketInput,
  type CreateWithAttachmentsResult,
  type PostThreadInput,
  type PostThreadResult,
  type RelayReply,
  type RelayStatus,
  type RelayStatusOption,
  type RelayTicket,
  type RelayTicketTypeOption,
  type SetAssigneesInput,
  type SetStatusInput,
  type TicketParts,
  type TicketStatusRow,
  type TransitionInput,
  type UpdateTicketInput,
} from '../relay-contract'
import type { TicketListQuery } from '../relay.service'
import type { TicketProse } from '../ticket-source'
import { renderTicketBody } from '../ticket-body'
import { TitleTranslationService } from '../title-translation.service'
import { assertNotStale } from '../stale-write'
import { assertWritableProse } from '../write-language'
import { internalId, internalSeq, isInternalTicketId } from './internal-config'
import {
  INTERNAL_STATUS_OPTIONS,
  INTERNAL_SYSTEM_ACTORS,
  INTERNAL_TICKET_TYPES,
  internalRowToTicket,
} from './internal-ticket-mapping'
import {
  InternalTicketStore,
  type InternalTicketInput,
  type InternalTicketRow,
} from './internal-ticket.store'
import { wallClockToUtcIso } from '../ticket-time'

const INTERNAL_TICKET = 'Internal Ticket'
const AGENT_PAGE_LENGTH = 10
const MAX_REQUIREMENT_REF = 140
const STATUS_NAMES: ReadonlySet<string> = new Set(INTERNAL_STATUS_OPTIONS.map((o) => o.name))

// Ticket column behind each field name a repository's title convention may ask for.
const FIELD_OF: Record<string, keyof InternalTicketRow> = {
  subject: 'subject',
  description: 'description',
  direction: 'direction',
  ticket_type: 'ticketType',
  status: 'status',
  creator: 'creator',
  requirement_ref: 'requirementRef',
  repo: 'repo',
  project: 'project',
  line: 'line',
}

// The built-in half of the /api/relay BFF: the same methods, signatures and governance action names
// as JiraRelayService, on the Postgres store. The governed identity is the actor, so there is no
// credential lookup. Not wired into a module here; RelayService dispatches to it by ticket id.
@Injectable()
export class InternalRelayService {
  private readonly logger = new Logger(InternalRelayService.name)
  private onWrite: () => void = () => undefined

  constructor(
    private readonly store: InternalTicketStore,
    private readonly accounts: AuthAccountStore,
    private readonly gov: GovernanceService,
    private readonly titles: TitleTranslationService,
  ) {}

  // RelayService hands in the callback that clears its list cache: a write here changes the merged list.
  setOnWrite(fn: () => void): void {
    this.onWrite = fn
  }

  owns(id: string): boolean {
    return isInternalTicketId(id)
  }

  private governWrite<T>(req: Parameters<GovernanceService['govern']>[0], fn: () => Promise<T>) {
    return this.gov.govern(req, fn).finally(() => this.onWrite())
  }

  // Display-only translation, as in RelayService.withTitle: the subject stays the English copy.
  private async withTitle(ticket: RelayTicket): Promise<RelayTicket> {
    const subject = ticket.title.en
    const translated = await this.titles.translate(subject)
    return { ...ticket, title: { ...translated, en: subject } }
  }

  // A missing ticket is a 404 here, not a 500 (a run outlives a ticket somebody deleted).
  private async readRow(id: string): Promise<InternalTicketRow> {
    const row = isInternalTicketId(id) ? await this.store.get(internalSeq(id)) : null
    if (!row) throw new NotFoundException(`Ticket ${id} not found`)
    return row
  }

  private async nameMap(): Promise<Map<string, string>> {
    return new Map((await this.accounts.membershipAccounts()).map((a) => [a.username, a.name]))
  }

  // Everything a detail panel shows; writes answer with this so the store never loses the thread.
  private async fullTicket(id: string): Promise<RelayTicket> {
    const row = await this.readRow(id)
    const [comments, activity, attachments, names] = await Promise.all([
      this.store.comments(row.seq),
      this.store.activity(row.seq),
      this.store.attachments(row.seq),
      this.nameMap(),
    ])
    return this.withTitle(internalRowToTicket(row, { comments, activity, attachments, names }))
  }

  async whoAmI(identity: Identity): Promise<string> {
    return this.gov.govern({ identity, action: 'relay.whoami' }, async () => identity.username)
  }

  // Newest first.
  async list(identity: Identity, query: TicketListQuery = {}): Promise<RelayTicket[]> {
    return this.gov.govern({ identity, action: 'relay.ticket.list' }, async () => {
      const rows = await this.store.list({
        open: query.open,
        limit: query.limit,
        offset: query.offset,
      })
      const tickets = rows.map((r) => internalRowToTicket(r))
      // Cache only, like RelayService.list: an uncached title shows its subject and is translated later.
      const translated = await this.titles.cached(tickets.map((t) => t.title.en))
      return tickets.map((t) => {
        const title = translated.get(t.title.en)
        return title ? { ...t, title: { ...title, en: t.title.en } } : t
      })
    })
  }

  // Thin read for the sweep: one full read each call, no snapshot.
  async listStatuses(identity: Identity): Promise<TicketStatusRow[]> {
    return this.gov.govern({ identity, action: 'relay.ticket.list' }, async () =>
      (await this.store.statusRows()).map((r) => ({
        id: internalId(r.seq),
        status: r.status as RelayStatus,
        ticketType: r.ticketType,
        repo: r.repo,
        project: r.project,
        line: r.line,
        modified: r.modified,
      })),
    )
  }

  async get(identity: Identity, id: string): Promise<RelayTicket> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, () =>
      this.fullTicket(id),
    )
  }

  // Thin like RelayService.readBody: the description only, no title translation, no thread.
  async readBody(identity: Identity, id: string): Promise<string> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const ticket = internalRowToTicket(await this.readRow(id))
      return renderTicketBody(ticket.title.en, ticket.description)
    })
  }

  // Failures propagate, as in RelayService: a missing ticket must not read as one without the field.
  async readTicketFields(
    identity: Identity,
    id: string,
    fields: readonly string[],
  ): Promise<Record<string, string | null>> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const row = await this.readRow(id)
      return Object.fromEntries(
        fields.map((field): [string, string | null] => {
          const column = Object.hasOwn(FIELD_OF, field) ? FIELD_OF[field] : undefined
          const v = column ? row[column] : ''
          return [field, typeof v === 'string' && v.trim() !== '' ? v : null]
        }),
      )
    })
  }

  async readRouting(
    identity: Identity,
    id: string,
  ): Promise<{ status: RelayStatus; repo: string; project: string; line: string }> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const t = internalRowToTicket(await this.readRow(id))
      return { status: t.status, repo: t.repo, project: t.project, line: t.line }
    })
  }

  async readTicketParts(identity: Identity, id: string): Promise<TicketParts> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const row = await this.readRow(id)
      const texts = (await this.store.comments(row.seq)).map((c) => c.text)
      return {
        title: row.subject,
        description: row.description,
        requirements: row.requirementRef,
        comments: texts,
        links: extractLinks([row.description, ...texts]),
      }
    })
  }

  async readParticipants(
    identity: Identity,
    id: string,
  ): Promise<{ creator: string; assignees: string[] }> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const row = await this.readRow(id)
      return { creator: row.creator, assignees: row.assignees }
    })
  }

  // `gone` only when the row is not there; a store failure says nothing about the ticket and throws.
  async probeTicket(identity: Identity, id: string): Promise<'present' | 'gone'> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      if (!isInternalTicketId(id)) return 'gone' as const
      return (await this.store.get(internalSeq(id))) ? ('present' as const) : ('gone' as const)
    })
  }

  // The text of a ticket for translation and the digest: subject, description and each comment.
  async readProse(identity: Identity, id: string): Promise<TicketProse> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const row = await this.readRow(id)
      const comments = await this.store.comments(row.seq)
      return {
        subject: row.subject,
        description: row.description,
        comments: comments.map((c) => ({ id: c.id, text: c.text })),
      }
    })
  }

  // The store has no check on type; direction and the reference length are refused here too so the
  // caller gets a 400 rather than a database error.
  private assertFields(f: {
    ticketType?: string
    direction?: string
    requirementRef?: string
  }): void {
    if (
      f.ticketType !== undefined &&
      !(INTERNAL_TICKET_TYPES as readonly string[]).includes(f.ticketType)
    ) {
      throw new BadRequestException(`ticketType must be one of ${INTERNAL_TICKET_TYPES.join(', ')}`)
    }
    if (
      f.direction !== undefined &&
      !(RELAY_DIRECTIONS as readonly string[]).includes(f.direction)
    ) {
      throw new BadRequestException(`direction must be one of ${RELAY_DIRECTIONS.join(', ')}`)
    }
    if (f.requirementRef !== undefined && f.requirementRef.length > MAX_REQUIREMENT_REF) {
      throw new BadRequestException(
        `requirementRef must be at most ${MAX_REQUIREMENT_REF} characters`,
      )
    }
  }

  private toStoreInput(input: CreateTicketInput): InternalTicketInput {
    return {
      subject: input.title.en || input.title.de || input.title.zh,
      description: input.description ?? '',
      // The column is NOT NULL; an unasked direction stores the one every source reads a missing
      // value as (`asDirection`).
      direction: input.direction ?? 'DE→CN',
      ticketType: input.ticketType,
      requirementRef: input.requirementRef ?? '',
      repo: input.repo ?? '',
      project: input.project ?? '',
      line: input.line ?? '',
    }
  }

  private assertCreate(input: CreateTicketInput): void {
    assertWritableProse({ title: input.title.en, description: input.description })
    // NOT NULL in the store, so a missing one is refused here rather than as a 500.
    if (input.ticketType === undefined) {
      throw new BadRequestException(`ticketType must be one of ${INTERNAL_TICKET_TYPES.join(', ')}`)
    }
    this.assertFields(input)
  }

  // Every assignee must be a login account; a typo would otherwise put work on nobody's queue.
  private async assertKnownAssignees(assignees: string[]): Promise<void> {
    if (!Array.isArray(assignees)) throw new BadRequestException('assignees must be a list')
    if (assignees.length === 0) return
    const known = await this.nameMap()
    const unknown = [...new Set(assignees)].filter((u) => !known.has(u))
    if (unknown.length > 0) {
      throw new BadRequestException(`Unknown assignees: ${unknown.join(', ')}`)
    }
  }

  async create(identity: Identity, input: CreateTicketInput): Promise<RelayTicket> {
    this.assertCreate(input)
    return this.governWrite(
      { identity, action: 'relay.ticket.create', write: true, target: INTERNAL_TICKET },
      async () => {
        const row = await this.store.create(identity.username, this.toStoreInput(input))
        return this.fullTicket(internalId(row.seq))
      },
    )
  }

  // Create, then attach files and assign: a failed upload or assignment is collected, not thrown;
  // the ticket is real and the user's text must not be lost.
  async createWithAttachments(
    identity: Identity,
    input: CreateTicketInput,
    files: AttachmentUpload[],
    assignees: string[] = [],
  ): Promise<CreateWithAttachmentsResult> {
    this.assertCreate(input)
    await this.assertKnownAssignees(assignees)
    return this.governWrite(
      { identity, action: 'relay.ticket.create', write: true, target: INTERNAL_TICKET },
      async () => {
        const { seq } = await this.store.create(identity.username, this.toStoreInput(input))
        const id = internalId(seq)
        const failedAttachments: CreateWithAttachmentsResult['failedAttachments'] = []
        for (const file of files) {
          try {
            await this.governWrite(
              { identity, action: 'relay.ticket.attach', write: true, target: id },
              () => this.store.addAttachment(identity.username, seq, file),
            )
          } catch (err) {
            const reason = errorMessage(err)
            this.logger.warn(`Attachment ${file.fileName} failed on ticket ${id}: ${reason}`)
            failedAttachments.push({ fileName: file.fileName, reason })
          }
        }
        const failedAssignees: CreateWithAttachmentsResult['failedAssignees'] = []
        if (assignees.length > 0) {
          try {
            await this.governWrite(
              { identity, action: 'relay.ticket.assign', write: true, target: id },
              () => this.store.setAssignees(identity.username, seq, assignees),
            )
          } catch (err) {
            const reason = errorMessage(err)
            this.logger.warn(`Assignment failed on ticket ${id}: ${reason}`)
            failedAssignees.push(...assignees.map((user) => ({ user, reason })))
          }
        }
        return { ticket: await this.fullTicket(id), failedAttachments, failedAssignees }
      },
    )
  }

  // Login accounts by username, name or email, case-insensitive; people only (no Agent role, no robots).
  // ponytail: one full account read per keystroke search; add a SQL filter if the table grows large.
  async searchAgents(identity: Identity, txt: string): Promise<AgentOption[]> {
    return this.gov.govern(
      { identity, action: 'relay.agent.search', target: INTERNAL_TICKET },
      async () => {
        const q = txt.trim().toLowerCase()
        return (await this.accounts.membershipAccounts())
          .filter(
            (a) =>
              a.role !== AGENT_ROLE &&
              !INTERNAL_SYSTEM_ACTORS.has(a.username) &&
              (a.username.toLowerCase().includes(q) ||
                a.name.toLowerCase().includes(q) ||
                (a.email ?? '').toLowerCase().includes(q)),
          )
          .slice(0, AGENT_PAGE_LENGTH)
          .map((a) => ({ value: a.username, description: a.name }))
      },
    )
  }

  async update(identity: Identity, input: UpdateTicketInput): Promise<RelayTicket> {
    const patch = input.patch ?? {}
    assertWritableProse({ title: patch.title, description: patch.description })
    this.assertFields(patch)
    const fields: Partial<InternalTicketInput> = {
      subject: patch.title,
      description: patch.description,
      direction: patch.direction,
      ticketType: patch.ticketType,
      requirementRef: patch.requirementRef,
      repo: patch.repo,
      project: patch.project,
      line: patch.line,
    }
    if (Object.values(fields).every((v) => v === undefined)) return this.get(identity, input.id)
    return this.governWrite(
      { identity, action: 'relay.ticket.update', write: true, target: input.id },
      async () => {
        const row = await this.readRow(input.id)
        assertNotStale(input.modified, row.modified, input.id)
        await this.store.update(identity.username, row.seq, fields)
        return this.fullTicket(input.id)
      },
    )
  }

  private async moveTo(identity: Identity, id: string, status: string): Promise<RelayTicket> {
    if (!STATUS_NAMES.has(status)) {
      throw new BadRequestException(`status must be one of ${[...STATUS_NAMES].join(', ')}`)
    }
    const row = await this.readRow(id)
    await this.store.setStatus(identity.username, row.seq, status)
    return this.fullTicket(id)
  }

  async transition(identity: Identity, input: TransitionInput): Promise<RelayTicket> {
    return this.governWrite(
      { identity, action: 'relay.ticket.transition', write: true, target: input.id },
      // Every status name is "available", so the action table answers with our own labels.
      () => this.moveTo(identity, input.id, actionToHdStatus(input.action, STATUS_NAMES)),
    )
  }

  async setStatus(identity: Identity, input: SetStatusInput): Promise<RelayTicket> {
    return this.governWrite(
      { identity, action: 'relay.ticket.status', write: true, target: input.id },
      () => this.moveTo(identity, input.id, input.status),
    )
  }

  // The stage goes into its own column (flow_status): the six statuses stay the people's.
  async projectFlowStatus(identity: Identity, id: string, flowStatus: string): Promise<void> {
    const stage = flowStatus.trim()
    if (stage === '' || stage.length > 64)
      throw new BadRequestException('workflow stage must be 1..64 characters')
    await this.governWrite(
      { identity, action: 'relay.ticket.status', write: true, target: id },
      async () => {
        const row = await this.readRow(id)
        await this.store.setFlowStatus(identity.username, row.seq, stage)
      },
    )
  }

  async flowStatusReflects(identity: Identity, id: string, flowStatus: string): Promise<boolean> {
    return this.gov.govern(
      { identity, action: 'relay.ticket.read', target: id },
      async () => (await this.readRow(id)).flowStatus === flowStatus.trim(),
    )
  }

  async setAssignees(identity: Identity, input: SetAssigneesInput): Promise<RelayTicket> {
    await this.assertKnownAssignees(input.assignees)
    return this.governWrite(
      { identity, action: 'relay.ticket.assign', write: true, target: input.id },
      async () => {
        const row = await this.readRow(input.id)
        await this.store.setAssignees(identity.username, row.seq, input.assignees)
        return this.fullTicket(input.id)
      },
    )
  }

  // The comment lands first, then each file hangs off it; a refused file is collected with its
  // reason and never discards the words already written.
  async postThread(
    identity: Identity,
    input: PostThreadInput,
    files: AttachmentUpload[] = [],
  ): Promise<PostThreadResult> {
    assertWritableProse({ comment: input.text })
    return this.governWrite(
      { identity, action: 'relay.thread.post', write: true, target: input.id },
      async () => {
        const row = await this.readRow(input.id)
        const comment = await this.store.addComment(identity.username, row.seq, input.text)
        const failedAttachments: PostThreadResult['failedAttachments'] = []
        for (const file of files) {
          try {
            await this.governWrite(
              { identity, action: 'relay.thread.attach', write: true, target: input.id },
              () => this.store.addAttachment(identity.username, row.seq, file, comment.id),
            )
          } catch (err) {
            const reason = errorMessage(err)
            this.logger.warn(`Attachment ${file.fileName} failed on ticket ${input.id}: ${reason}`)
            failedAttachments.push({ fileName: file.fileName, reason })
          }
        }
        return { ticket: await this.fullTicket(input.id), failedAttachments }
      },
    )
  }

  async readCommentTexts(
    identity: Identity,
    id: string,
  ): Promise<{ id: string; text: string; at: string }[]> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const row = await this.readRow(id)
      return (await this.store.comments(row.seq)).map((c) => ({
        id: c.id,
        text: c.text,
        at: c.at,
      }))
    })
  }

  async postPlainComment(identity: Identity, id: string, text: string): Promise<void> {
    assertWritableProse({ comment: text })
    return this.governWrite(
      { identity, action: 'relay.thread.post', write: true, target: id },
      async () => {
        const row = await this.readRow(id)
        await this.store.addComment(identity.username, row.seq, text)
      },
    )
  }

  // The comments created on `dayKey` (UTC day), each with its ticket's subject.
  async repliesForDay(identity: Identity, dayKey: string): Promise<RelayReply[]> {
    return this.gov.govern({ identity, action: 'relay.replies.read', target: dayKey }, async () =>
      (await this.store.commentsOnDay(dayKey)).map((r) => ({
        ticketId: internalId(r.seq),
        subject: r.subject,
        text: r.text,
        author: r.author,
        at: r.at,
        atUtc: wallClockToUtcIso(r.at, 'UTC'),
      })),
    )
  }

  // The store scopes the read by ticket, so an attachment id from another ticket is the same 404 as
  // a file that does not exist.
  async readAttachment(
    identity: Identity,
    ticketId: string,
    attachmentId: string,
  ): Promise<AttachmentDownload> {
    return this.gov.govern(
      {
        identity,
        action: 'relay.ticket.attachment.read',
        target: `${ticketId}/${attachmentId}`,
      },
      async () => {
        const file = isInternalTicketId(ticketId)
          ? await this.store.readAttachment(internalSeq(ticketId), attachmentId)
          : null
        if (!file) throw new NotFoundException('Attachment not found on this ticket')
        return file
      },
    )
  }

  listStatusOptions(): RelayStatusOption[] {
    return INTERNAL_STATUS_OPTIONS
  }

  async listTicketTypeOptions(identity: Identity): Promise<RelayTicketTypeOption[]> {
    return this.gov.govern({ identity, action: 'relay.ticket-type.list' }, async () =>
      INTERNAL_TICKET_TYPES.map((name) => ({ name })),
    )
  }
}
