import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common'
import { GovernanceService } from '../../core/governance/governance.service'
import type { Identity } from '../../core/governance/identity'
import { errorMessage } from '../../core/util/error-message'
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
  TransitionAction,
  TransitionInput,
  UpdateTicketInput,
} from '../relay-contract'
import { renderTicketBody } from '../ticket-body'
import { TitleTranslationService } from '../title-translation.service'
import { assertNotStale } from '../stale-write'
import { assertWritableProse } from '../write-language'
import type { TicketListQuery } from '../relay.service'
import type { TicketProse } from '../ticket-source'
import { JiraClientFactory } from './jira-client.factory'
import { isJiraTicketId, JIRA_CONFIG, type JiraConfig } from './jira-config'
import {
  adfToText,
  jiraIssueToParts,
  jiraIssueToTicket,
  jiraTicketFields,
  jiraUserId,
  relayStatusToJira,
  flowStageToRelay,
  textToAdf,
  ticketCreateToJira,
  ticketUpdateToJira,
  jiraUpdatedToModified,
} from './jira-issue-mapping'
import { isJiraNotFound, type JiraRestClient } from './jira-rest-client'
import { wallClockToUtcIso } from '../ticket-time'

const JIRA_ISSUE = 'Jira Issue'
const AGENT_PAGE_LENGTH = 10

// The existing action vocabulary, as the Jira-side RelayStatus each one lands in.
const ACTION_TARGET: Record<TransitionAction, string> = {
  Accept: 'Accepted',
  'Start Dev': 'In Dev',
  'Submit for Review': 'In Review',
  'Mark Done': 'Done',
  Cancel: 'Cancelled',
  Reopen: 'Open',
}

// The six RelayStatus names in workflow order; Resolved stops the clock, Open keeps it running.
const STATUS_OPTIONS: RelayStatusOption[] = [
  { name: 'Open', category: 'Open' },
  { name: 'Accepted', category: 'Open' },
  { name: 'In Dev', category: 'Open' },
  { name: 'In Review', category: 'Open' },
  { name: 'Done', category: 'Resolved' },
  { name: 'Cancelled', category: 'Resolved' },
]

// The governed Jira half of the /api/relay BFF: the same methods, signatures and governance action
// names as RelayService, talking to Jira Cloud with the acting user's own credential. Not wired into
// a module here; RelayService dispatches to it by ticket id (`owns`).
@Injectable()
export class JiraRelayService {
  private readonly logger = new Logger(JiraRelayService.name)
  private onWrite: () => void = () => undefined

  constructor(
    private readonly jira: JiraClientFactory,
    private readonly gov: GovernanceService,
    private readonly titles: TitleTranslationService,
    @Inject(JIRA_CONFIG) private readonly cfg: JiraConfig | null,
  ) {}

  // RelayService hands in the callback that clears its list cache: a write here changes the merged list.
  setOnWrite(fn: () => void): void {
    this.onWrite = fn
  }

  owns(id: string): boolean {
    return isJiraTicketId(this.cfg, id)
  }

  // Whether this deployment keeps a Jira field for the workbench project (`JIRA_FIELD_PROJECT`).
  carriesProjects(): boolean {
    return (this.cfg?.fields.project ?? '') !== ''
  }

  // Past the factory's own check, Jira is configured: every caller reached a client through it.
  private get config(): JiraConfig {
    if (!this.cfg) throw new BadRequestException('Jira is not configured')
    return this.cfg
  }

  private governWrite<T>(req: Parameters<GovernanceService['govern']>[0], fn: () => Promise<T>) {
    return this.gov.govern(req, fn).finally(() => this.onWrite())
  }

  // Display-only translation, as in RelayService.withTitle: the summary stays the English copy.
  private async withTitle(ticket: RelayTicket): Promise<RelayTicket> {
    const subject = ticket.title.en
    const translated = await this.titles.translate(subject)
    return { ...ticket, title: { ...translated, en: subject } }
  }

  // A missing issue is a 404 here, not a 500 (a run outlives a ticket somebody deleted).
  private async readIssue(
    client: JiraRestClient,
    id: string,
    fields?: string[],
    changelog = false,
  ) {
    try {
      return await client.getIssue(id, { fields, expandChangelog: changelog })
    } catch (err) {
      if (isJiraNotFound(err)) throw new NotFoundException(`Ticket ${id} not found`)
      throw err
    }
  }

  // Everything a detail panel shows; writes answer with this so the store never loses the thread.
  private async fullTicket(client: JiraRestClient, id: string): Promise<RelayTicket> {
    const [issue, comments] = await Promise.all([
      this.readIssue(client, id, jiraTicketFields(this.config), true),
      client.comments(id),
    ])
    return this.withTitle(jiraIssueToTicket(issue, this.config, { comments }))
  }

  async whoAmI(identity: Identity): Promise<string> {
    return this.gov.govern({ identity, action: 'relay.whoami' }, async () => {
      const client = await this.jira.forIdentity(identity)
      return jiraUserId(await client.myself())
    })
  }

  // Newest first. Jira search has no offset, so paging is a slice of the one read.
  async list(identity: Identity, query: TicketListQuery = {}): Promise<RelayTicket[]> {
    return this.gov.govern({ identity, action: 'relay.ticket.list' }, async () => {
      const client = await this.jira.forIdentity(identity)
      const cfg = this.config
      const scope = `project in (${cfg.projectKeys.join(', ')})`
      const jql = `${scope}${query.open ? ' AND statusCategory != Done' : ''} ORDER BY updated DESC`
      const issues = await client.search(jql, jiraTicketFields(cfg))
      const start = query.offset ?? 0
      const page = issues.slice(start, query.limit === undefined ? undefined : start + query.limit)
      const tickets = page.map((i) => jiraIssueToTicket(i, cfg))
      // Cache only, like RelayService.list: an uncached title shows its summary and is translated later.
      const translated = await this.titles.cached(tickets.map((t) => t.title.en))
      return tickets.map((t) => {
        const title = translated.get(t.title.en)
        return title ? { ...t, title: { ...title, en: t.title.en } } : t
      })
    })
  }

  // Thin read for the sweep: a full JQL read each call, no snapshot. A Jira outage rejects, so the
  // pass fails instead of looking like every Jira ticket vanished.
  // ponytail: a full JQL scan of every configured project, Done included, on every sweep pass; its
  // cost grows with the projects' whole history. Upgrade path: JQL `updated >= <watermark>` merged
  // into a snapshot, as RelayService does for ERPNext.
  async listStatuses(identity: Identity): Promise<TicketStatusRow[]> {
    return this.gov.govern({ identity, action: 'relay.ticket.list' }, async () => {
      const client = await this.jira.forIdentity(identity)
      const cfg = this.config
      const fields = [
        'status',
        'issuetype',
        'updated',
        ...[cfg.fields.repo, cfg.fields.project, cfg.fields.line].filter((f) => f !== ''),
      ]
      const issues = await client.search(
        `project in (${cfg.projectKeys.join(', ')}) ORDER BY updated DESC`,
        fields,
      )
      return issues.map((i) => {
        const t = jiraIssueToTicket(i, cfg)
        return {
          id: t.id,
          status: t.status,
          ticketType: t.ticketType,
          repo: t.repo,
          project: t.project,
          line: t.line,
          modified: t.modified,
        }
      })
    })
  }

  async get(identity: Identity, id: string): Promise<RelayTicket> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      return this.fullTicket(await this.jira.forIdentity(identity), id)
    })
  }

  // Thin like RelayService.readBody: the description only, no title translation, no thread.
  async readBody(identity: Identity, id: string): Promise<string> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.jira.forIdentity(identity)
      const ticket = jiraIssueToTicket(
        await this.readIssue(client, id, jiraTicketFields(this.config)),
        this.config,
      )
      return renderTicketBody(ticket.title.en, ticket.description)
    })
  }

  // Failures propagate for the same reason as RelayService's: an unreachable Jira must not read as
  // a ticket without the field.
  async readTicketFields(
    identity: Identity,
    id: string,
    fields: readonly string[],
  ): Promise<Record<string, string | null>> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.jira.forIdentity(identity)
      const issue = await this.readIssue(client, id, [...fields])
      return Object.fromEntries(
        fields.map((field): [string, string | null] => {
          const v: unknown = Object.hasOwn(issue.fields, field) ? issue.fields[field] : undefined
          const text = fieldText(v)
          return [field, text.trim() === '' ? null : text]
        }),
      )
    })
  }

  async readRouting(
    identity: Identity,
    id: string,
  ): Promise<{ status: RelayStatus; repo: string; project: string; line: string }> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.jira.forIdentity(identity)
      const { repo, project, line } = this.config.fields
      const fields = ['status', ...[repo, project, line].filter((f) => f !== '')]
      const t = jiraIssueToTicket(await this.readIssue(client, id, fields), this.config)
      return { status: t.status, repo: t.repo, project: t.project, line: t.line }
    })
  }

  async readTicketParts(identity: Identity, id: string): Promise<TicketParts> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.jira.forIdentity(identity)
      const [issue, comments] = await Promise.all([
        this.readIssue(client, id, jiraTicketFields(this.config)),
        client.comments(id),
      ])
      return jiraIssueToParts(issue, comments, this.config)
    })
  }

  async readParticipants(
    identity: Identity,
    id: string,
  ): Promise<{ creator: string; assignees: string[] }> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.jira.forIdentity(identity)
      const t = jiraIssueToTicket(
        await this.readIssue(client, id, ['reporter', 'assignee']),
        this.config,
      )
      return { creator: t.creator, assignees: t.assignees }
    })
  }

  // `gone` only on a 404; any other failure says nothing about the ticket and throws.
  async probeTicket(identity: Identity, id: string): Promise<'present' | 'gone'> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.jira.forIdentity(identity)
      try {
        await client.getIssue(id, { fields: ['summary'] })
        return 'present' as const
      } catch (err) {
        if (isJiraNotFound(err)) return 'gone' as const
        throw err
      }
    })
  }

  // The text of a ticket for translation and the digest: summary, description and each comment.
  async readProse(identity: Identity, id: string): Promise<TicketProse> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.jira.forIdentity(identity)
      const [issue, comments] = await Promise.all([
        this.readIssue(client, id, ['summary', 'description']),
        client.comments(id),
      ])
      const f = issue.fields
      return {
        subject: typeof f.summary === 'string' ? f.summary : '',
        description: adfToText(f.description),
        comments: comments.map((c) => ({ id: c.id, text: adfToText(c.body) })),
      }
    })
  }

  async create(identity: Identity, input: CreateTicketInput): Promise<RelayTicket> {
    assertWritableProse({ title: input.title.en, description: input.description })
    return this.governWrite(
      { identity, action: 'relay.ticket.create', write: true, target: JIRA_ISSUE },
      async () => {
        const client = await this.jira.forIdentity(identity)
        const { key } = await client.createIssue(ticketCreateToJira(input, this.config))
        return this.fullTicket(client, key)
      },
    )
  }

  // Create, then attach files and assign: both need a saved issue. A failed upload or assignment is
  // collected, not thrown; the ticket is real and the user's text must not be lost. More than one
  // assignee is refused before anything is written.
  async createWithAttachments(
    identity: Identity,
    input: CreateTicketInput,
    files: AttachmentUpload[],
    assignees: string[] = [],
  ): Promise<CreateWithAttachmentsResult> {
    assertWritableProse({ title: input.title.en, description: input.description })
    this.assertSingleAssignee(assignees)
    return this.governWrite(
      { identity, action: 'relay.ticket.create', write: true, target: JIRA_ISSUE },
      async () => {
        const client = await this.jira.forIdentity(identity)
        const { key } = await client.createIssue(ticketCreateToJira(input, this.config))
        const { failed: failedAttachments } = await this.uploadAll(identity, client, key, files)
        const failedAssignees: CreateWithAttachmentsResult['failedAssignees'] = []
        if (assignees.length > 0) {
          try {
            await this.governWrite(
              { identity, action: 'relay.ticket.assign', write: true, target: key },
              () => this.assignTo(client, key, assignees),
            )
          } catch (err) {
            const reason = errorMessage(err)
            this.logger.warn(`Assignment failed on ticket ${key}: ${reason}`)
            failedAssignees.push(...assignees.map((user) => ({ user, reason })))
          }
        }
        return { ticket: await this.fullTicket(client, key), failedAttachments, failedAssignees }
      },
    )
  }

  // Each upload governed in its own right; a failure is collected with its reason. `action` is the
  // audit name: relay.ticket.attach for a new ticket's files, relay.thread.attach for a comment's.
  private async uploadAll(
    identity: Identity,
    client: JiraRestClient,
    key: string,
    files: AttachmentUpload[],
    action: 'relay.ticket.attach' | 'relay.thread.attach' = 'relay.ticket.attach',
  ): Promise<{ landed: string[]; failed: { fileName: string; reason: string }[] }> {
    const landed: string[] = []
    const failed: { fileName: string; reason: string }[] = []
    for (const file of files) {
      try {
        await this.governWrite({ identity, action, write: true, target: key }, () =>
          client.addAttachment(key, file),
        )
        landed.push(file.fileName)
      } catch (err) {
        const reason = errorMessage(err)
        this.logger.warn(`Attachment ${file.fileName} failed on ticket ${key}: ${reason}`)
        failed.push({ fileName: file.fileName, reason })
      }
    }
    return { landed, failed }
  }

  // Jira has one assignee per issue.
  private assertSingleAssignee(assignees: string[]): void {
    if (new Set(assignees).size > 1) {
      throw new BadRequestException('A Jira ticket has one assignee')
    }
  }

  // An email is resolved to an accountId through the user search; anything else is taken as the
  // accountId. Empty unassigns.
  private async assignTo(client: JiraRestClient, key: string, assignees: string[]): Promise<void> {
    const wanted = [...new Set(assignees)]
    this.assertSingleAssignee(wanted)
    if (wanted.length === 0) return client.setAssignee(key, null)
    const value = wanted[0]
    if (!value.includes('@')) return client.setAssignee(key, value)
    const users = await client.findUser(value)
    // The search is fuzzy and Jira often hides emails: an exact match wins, a lone hit is accepted,
    // anything else is refused rather than assigning a guess in an external system.
    const exact = users.find((u) => u.emailAddress?.toLowerCase() === value.toLowerCase())
    const user = exact ?? (users.length === 1 ? users[0] : undefined)
    if (!user) {
      throw new BadRequestException(
        users.length === 0
          ? `No Jira user matches ${value}`
          : `${value} matches several Jira users; use the account id`,
      )
    }
    return client.setAssignee(key, user.accountId)
  }

  async searchAgents(identity: Identity, txt: string): Promise<AgentOption[]> {
    return this.gov.govern(
      { identity, action: 'relay.agent.search', target: JIRA_ISSUE },
      async () => {
        const client = await this.jira.forIdentity(identity)
        const users = await client.searchAssignable(this.config.defaultProject, txt)
        return users.slice(0, AGENT_PAGE_LENGTH).map((u) => ({
          value: jiraUserId(u),
          description: u.displayName,
        }))
      },
    )
  }

  async update(identity: Identity, input: UpdateTicketInput): Promise<RelayTicket> {
    const patch = input.patch ?? {}
    assertWritableProse({ title: patch.title, description: patch.description })
    const fields = ticketUpdateToJira(patch, this.config)
    if (Object.keys(fields).length === 0) return this.get(identity, input.id)
    return this.governWrite(
      { identity, action: 'relay.ticket.update', write: true, target: input.id },
      async () => {
        const client = await this.jira.forIdentity(identity)
        if (input.modified !== undefined) {
          const issue = await this.readIssue(client, input.id, ['updated'])
          const updated = issue.fields.updated
          assertNotStale(
            input.modified,
            jiraUpdatedToModified(typeof updated === 'string' ? updated : ''),
            input.id,
          )
        }
        await client.updateIssue(input.id, fields)
        return this.fullTicket(client, input.id)
      },
    )
  }

  // Jira moves an issue only along its workflow: find the transition whose target is `jiraStatus`.
  // Transition ids are never hard-coded. None from the current status -> 409, nothing written.
  // Already in the target status -> nothing to write (Jira lists no self-transition, and a repeated
  // projection must succeed as it does on ERPNext).
  private async moveTo(client: JiraRestClient, id: string, jiraStatus: string): Promise<void> {
    const wanted = jiraStatus.toLowerCase()
    const current = (await this.readIssue(client, id, ['status'])).fields.status as
      | { name?: string }
      | undefined
    if (current?.name?.toLowerCase() === wanted) return
    const hit = (await client.transitions(id)).find((t) => t.to.name.toLowerCase() === wanted)
    if (!hit) {
      throw new ConflictException(`No transition to ${jiraStatus} from ${id}'s current status`)
    }
    await client.doTransition(id, hit.id)
  }

  async transition(identity: Identity, input: TransitionInput): Promise<RelayTicket> {
    return this.governWrite(
      { identity, action: 'relay.ticket.transition', write: true, target: input.id },
      async () => {
        if (!Object.hasOwn(ACTION_TARGET, input.action)) {
          throw new BadRequestException(`Unknown transition action ${String(input.action)}`)
        }
        const client = await this.jira.forIdentity(identity)
        await this.moveTo(client, input.id, relayStatusToJira(ACTION_TARGET[input.action]))
        return this.fullTicket(client, input.id)
      },
    )
  }

  async setStatus(identity: Identity, input: SetStatusInput): Promise<RelayTicket> {
    return this.governWrite(
      { identity, action: 'relay.ticket.status', write: true, target: input.id },
      async () => {
        const client = await this.jira.forIdentity(identity)
        await this.moveTo(client, input.id, relayStatusToJira(input.status))
        return this.fullTicket(client, input.id)
      },
    )
  }

  // A workflow stage moves the issue to the mapped step of Jira's own workflow (flowStageToRelay).
  async projectFlowStatus(identity: Identity, id: string, flowStatus: string): Promise<void> {
    await this.governWrite(
      { identity, action: 'relay.ticket.status', write: true, target: id },
      async () => {
        const client = await this.jira.forIdentity(identity)
        await this.moveTo(client, id, relayStatusToJira(flowStageToRelay(flowStatus)))
      },
    )
  }

  async flowStatusReflects(identity: Identity, id: string, flowStatus: string): Promise<boolean> {
    return (await this.readRouting(identity, id)).status === flowStageToRelay(flowStatus)
  }

  async setAssignees(identity: Identity, input: SetAssigneesInput): Promise<RelayTicket> {
    this.assertSingleAssignee(input.assignees)
    return this.governWrite(
      { identity, action: 'relay.ticket.assign', write: true, target: input.id },
      async () => {
        const client = await this.jira.forIdentity(identity)
        await this.assignTo(client, input.id, input.assignees)
        return this.fullTicket(client, input.id)
      },
    )
  }

  // Jira comments carry no files: the files go onto the issue first, then the comment ends with a
  // line naming the ones that landed.
  async postThread(
    identity: Identity,
    input: PostThreadInput,
    files: AttachmentUpload[] = [],
  ): Promise<PostThreadResult> {
    assertWritableProse({ comment: input.text })
    return this.governWrite(
      { identity, action: 'relay.thread.post', write: true, target: input.id },
      async () => {
        const client = await this.jira.forIdentity(identity)
        const { landed, failed } = await this.uploadAll(
          identity,
          client,
          input.id,
          files,
          'relay.thread.attach',
        )
        const text =
          landed.length > 0 ? `${input.text}\nAttachments: ${landed.join(', ')}` : input.text
        await client.addComment(input.id, textToAdf(text))
        return { ticket: await this.fullTicket(client, input.id), failedAttachments: failed }
      },
    )
  }

  async readCommentTexts(
    identity: Identity,
    id: string,
  ): Promise<{ id: string; text: string; at: string }[]> {
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.jira.forIdentity(identity)
      return (await client.comments(id)).map((c) => ({
        id: c.id,
        text: adfToText(c.body),
        at: jiraUpdatedToModified(c.created),
      }))
    })
  }

  async postPlainComment(identity: Identity, id: string, text: string): Promise<void> {
    assertWritableProse({ comment: text })
    return this.governWrite(
      { identity, action: 'relay.thread.post', write: true, target: id },
      async () => {
        const client = await this.jira.forIdentity(identity)
        await client.addComment(id, textToAdf(text))
      },
    )
  }

  // The comments created on `dayKey` (UTC day) on every configured project. Jira has no comment
  // search, so the issues updated since that day are read first, then each one's comments.
  // ponytail: one comments read per issue updated since the day, and JQL reads the date in the
  // bot's Jira time zone; a comment-level index (webhooks) if the digest grows slow.
  async repliesForDay(identity: Identity, dayKey: string): Promise<RelayReply[]> {
    return this.gov.govern({ identity, action: 'relay.replies.read', target: dayKey }, async () => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
        throw new BadRequestException('dayKey must be YYYY-MM-DD')
      }
      const client = await this.jira.forIdentity(identity)
      const issues = await client.search(
        `project in (${this.config.projectKeys.join(', ')}) AND updated >= "${dayKey}" ORDER BY updated DESC`,
        ['summary'],
      )
      const out: RelayReply[] = []
      for (const issue of issues) {
        const subject = typeof issue.fields.summary === 'string' ? issue.fields.summary : issue.key
        for (const c of await client.comments(issue.key)) {
          const at = jiraUpdatedToModified(c.created)
          if (!at.startsWith(dayKey)) continue
          out.push({
            ticketId: issue.key,
            subject,
            text: adfToText(c.body),
            author: jiraUserId(c.author),
            at,
            atUtc: wallClockToUtcIso(at, 'UTC'),
          })
        }
      }
      return out
    })
  }

  // Bytes of one attachment, with the acting user's own credential. The attachment id must be listed
  // on the issue named in the request, so a caller cannot read an unrelated file by guessing an id;
  // a mismatch is the same 404 as a file that does not exist.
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
        const client = await this.jira.forIdentity(identity)
        const issue = await this.readIssue(client, ticketId, ['attachment'])
        const onIssue = (
          Array.isArray(issue.fields.attachment) ? issue.fields.attachment : []
        ).some((a: { id?: string }) => a?.id === attachmentId)
        if (!onIssue) throw new NotFoundException('Attachment not found on this ticket')
        const meta = await client.attachment(attachmentId)
        if (!meta.content) throw new NotFoundException('Attachment not found on this ticket')
        const file = await client.download(meta.content)
        return {
          fileName: meta.filename,
          content: file.content,
          contentType: file.contentType ?? meta.mimeType,
        }
      },
    )
  }

  listStatusOptions(): RelayStatusOption[] {
    return STATUS_OPTIONS
  }

  async listTicketTypeOptions(identity: Identity): Promise<RelayTicketTypeOption[]> {
    return this.gov.govern({ identity, action: 'relay.ticket-type.list' }, async () => {
      const client = await this.jira.forIdentity(identity)
      return (await client.issueTypes(this.config.defaultProject))
        .filter((t) => !t.subtask && t.name !== 'Epic')
        .map((t) => ({ name: t.name }))
    })
  }
}

// A Jira field value as text: strings as is, numbers printed, ADF documents flattened, else ''.
function fieldText(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number') return String(v)
  if (v && typeof v === 'object') return adfToText(v)
  return ''
}
