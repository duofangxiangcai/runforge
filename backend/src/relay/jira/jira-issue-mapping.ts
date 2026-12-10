import { BadRequestException } from '@nestjs/common'
import { extractLinks, textToDescriptionHtml } from '../hd-ticket-mapping'
import { isPreviewableImage } from '../attachment-rules'
import { RELAY_DIRECTIONS } from '../relay-contract'
import { wallClockToUtcIso } from '../ticket-time'
import type {
  Attachment,
  CreateTicketInput,
  RelayDirection,
  RelayStatus,
  RelayTicket,
  TicketActivity,
  TicketComment,
  TicketParts,
  UpdateTicketPatch,
} from '../relay-contract'
import type { JiraConfig } from './jira-config'
import type {
  AdfDoc,
  AdfNode,
  JiraAttachment,
  JiraComment,
  JiraHistory,
  JiraIssue,
  JiraUser,
} from './jira-rest-client'

// Jira status name <-> RelayStatus. A write goes through the transition whose target is the mapped
// name; transition ids are never hard-coded.
const STATUS_TABLE: ReadonlyArray<readonly [string, RelayStatus]> = [
  ['To Do', 'Open'],
  ['Accepted', 'Accepted'],
  ['In Progress', 'In Dev'],
  ['In Review', 'In Review'],
  ['Done', 'Done'],
  ['Cancelled', 'Cancelled'],
]

// A name outside the table never throws: Jira workflows are editable, so the status category decides.
export function jiraStatusToRelay(name: string, category?: string): RelayStatus {
  const hit = STATUS_TABLE.find(([j]) => j === name)
  if (hit) return hit[1]
  if (category === 'indeterminate') return 'In Dev'
  if (category === 'done') return 'Done'
  return 'Open'
}

export function relayStatusToJira(status: string): string {
  return STATUS_TABLE.find(([, r]) => r === status)?.[0] ?? status
}

// Workflow stage (WFR ticketProjection of the default flow) -> the relay status whose Jira status the
// issue moves to: Jira runs its own workflow, so a stage lands on the nearest step of it. A name that
// is no stage passes through (a Jira-side status of the same name).
const STAGE_TABLE: Readonly<Record<string, RelayStatus>> = {
  Specifying: 'Accepted',
  Planning: 'Accepted',
  'In Progress': 'In Dev',
  Testing: 'In Review',
  'In Review': 'In Review',
  Releasing: 'In Review',
  Documenting: 'In Review',
  Done: 'Done',
  Cancelled: 'Cancelled',
}
export function flowStageToRelay(stage: string): string {
  return Object.hasOwn(STAGE_TABLE, stage) ? STAGE_TABLE[stage] : stage
}

const BLOCKS = new Set(['paragraph', 'heading', 'codeBlock', 'blockquote', 'panel'])

// ADF attrs are untyped JSON: print strings and numbers, never an object as '[object Object]'.
function attrText(v: unknown): string {
  return typeof v === 'string' || typeof v === 'number' ? String(v) : ''
}

function inlineText(n: AdfNode): string {
  if (n.type === 'text') return n.text ?? ''
  if (n.type === 'hardBreak') return '\n'
  if (n.type === 'mention' || n.type === 'emoji') return attrText(n.attrs?.text)
  if (n.type === 'inlineCard') return attrText(n.attrs?.url)
  return (n.content ?? []).map(inlineText).join('')
}

function blockLines(n: AdfNode, out: string[]): void {
  if (n.type === 'bulletList' || n.type === 'orderedList') {
    ;(n.content ?? []).forEach((item, i) => {
      const prefix = n.type === 'bulletList' ? '- ' : `${i + 1}. `
      const inner: string[] = []
      for (const c of item.content ?? []) blockLines(c, inner)
      out.push(...inner.map((l, j) => (j === 0 ? prefix + l : `  ${l}`)))
    })
  } else if (BLOCKS.has(n.type) && n.type !== 'blockquote' && n.type !== 'panel') {
    out.push(inlineText(n))
  } else if (n.content?.some((c) => c.content || BLOCKS.has(c.type))) {
    // doc, blockquote, panel, listItem and anything unknown: descend, or flatten a leaf.
    for (const c of n.content) blockLines(c, out)
  } else {
    const t = inlineText(n)
    if (t !== '') out.push(t)
  }
}

// ADF -> plain text: block nodes become lines, list items get a marker, hardBreak is a newline.
export function adfToText(adf: unknown): string {
  if (!adf || typeof adf !== 'object' || (adf as AdfNode).type !== 'doc') return ''
  const out: string[] = []
  blockLines(adf as AdfNode, out)
  return out.join('\n')
}

// One paragraph per non-blank line.
export function textToAdf(text: string): AdfDoc {
  const content: AdfNode[] = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .map((l) => ({ type: 'paragraph', content: [{ type: 'text', text: l }] }))
  return { type: 'doc', version: 1, content }
}

// Email when Jira exposes it (it often hides it), else the accountId: the same value everywhere a
// person is named, so creator, assignees, whoAmI and comment authors compare equal.
export function jiraUserId(u: JiraUser | null | undefined): string {
  return u?.emailAddress || u?.accountId || ''
}

// '2026-10-21T10:00:00.000+0200' -> '2026-10-21 08:00:00.000', so it sorts with ERPNext's strings.
// Unparseable input is passed through rather than invented.
export function jiraUpdatedToModified(updated: string): string {
  const t = Date.parse(updated.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))
  if (Number.isNaN(t)) return updated
  return new Date(t).toISOString().replace('T', ' ').replace('Z', '')
}

export const JIRA_TICKET_FIELDS: string[] = [
  'summary',
  'description',
  'status',
  'issuetype',
  'reporter',
  'assignee',
  'attachment',
  'updated',
]

// The base list plus whichever custom field ids are configured.
export function jiraTicketFields(cfg: JiraConfig): string[] {
  const custom = [
    cfg.fields.repo,
    cfg.fields.requirementRef,
    cfg.fields.direction,
    cfg.fields.project,
    cfg.fields.line,
  ]
  return [...JIRA_TICKET_FIELDS, ...custom.filter((f) => f !== '')]
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {}

function customText(issue: JiraIssue, fieldId: string): string {
  const fields = issue.fields as Record<string, unknown>
  return fieldId !== '' && Object.hasOwn(fields, fieldId) ? str(fields[fieldId]).trim() : ''
}

function toAttachment(a: JiraAttachment): Attachment {
  return {
    name: a.id,
    fileName: a.filename,
    size: typeof a.size === 'number' ? a.size : 0,
    isImage: (a.mimeType ?? '').startsWith('image/') || isPreviewableImage(a.filename),
    at: a.created ? jiraUpdatedToModified(a.created) : '',
  }
}

function toComments(rows: JiraComment[]): TicketComment[] {
  return rows
    .map((c) => ({
      id: c.id,
      author: jiraUserId(c.author),
      authorName: c.author?.displayName ?? jiraUserId(c.author),
      text: adfToText(c.body),
      at: jiraUpdatedToModified(c.created),
      // Jira has no pinned comments and comments carry no files of their own.
      pinned: false,
      attachments: [],
    }))
    .sort((a, b) => a.at.localeCompare(b.at))
}

// Changelog items -> "set <field> to <value>" / "cleared <field>", one row per item.
function toActivity(histories: JiraHistory[], botIds: ReadonlySet<string>): TicketActivity[] {
  const out: TicketActivity[] = []
  for (const h of histories) {
    const actor = jiraUserId(h.author)
    for (const [i, item] of h.items.entries()) {
      const to = typeof item.toString === 'string' ? item.toString : ''
      out.push({
        id: `${h.id}-${i}`,
        actor,
        actorName: h.author?.displayName ?? actor,
        action: to === '' ? `cleared ${item.field}` : `set ${item.field} to ${to}`,
        at: jiraUpdatedToModified(h.created),
        bySystem: actor !== '' && botIds.has(actor),
      })
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at))
}

const asDirection = (value: string): RelayDirection =>
  (RELAY_DIRECTIONS as readonly string[]).includes(value) ? (value as RelayDirection) : 'DE→CN'

export function jiraIssueToTicket(
  issue: JiraIssue,
  cfg: JiraConfig,
  extra: { comments?: JiraComment[]; botIds?: ReadonlySet<string> } = {},
): RelayTicket {
  const f = issue.fields
  const summary = str(f.summary)
  const status = obj(f.status)
  const assignee = jiraUserId(f.assignee as JiraUser | null | undefined)
  const dirField = cfg.fields.direction
  const rawDirection = dirField === '' ? '' : str(obj(f[dirField]).value)
  return {
    id: issue.key,
    source: 'jira',
    title: { de: summary, en: summary, zh: summary },
    description: textToDescriptionHtml(adfToText(f.description)),
    direction: asDirection(rawDirection),
    ticketType: str(obj(f.issuetype).name),
    status: jiraStatusToRelay(str(status.name), str(obj(status.statusCategory).key) || undefined),
    creator: jiraUserId(f.reporter as JiraUser | null | undefined),
    requirementRef: customText(issue, cfg.fields.requirementRef),
    repo: customText(issue, cfg.fields.repo),
    project: customText(issue, cfg.fields.project),
    line: customText(issue, cfg.fields.line),
    attachedDiagram: '',
    attachments: (Array.isArray(f.attachment) ? (f.attachment as JiraAttachment[]) : []).map(
      toAttachment,
    ),
    assignees: assignee === '' ? [] : [assignee],
    thread: [],
    comments: toComments(extra.comments ?? []),
    activity: toActivity(issue.changelog?.histories ?? [], extra.botIds ?? new Set()),
    linkedMrs: [],
    modified: jiraUpdatedToModified(str(f.updated)),
    modifiedUtc: wallClockToUtcIso(jiraUpdatedToModified(str(f.updated)), 'UTC'),
  }
}

// The pipeline's view of a ticket: same five parts as hdTicketToParts.
export function jiraIssueToParts(
  issue: JiraIssue,
  comments: JiraComment[],
  cfg: JiraConfig,
): TicketParts {
  const description = adfToText(issue.fields.description)
  const commentTexts = comments.map((c) => adfToText(c.body))
  return {
    title: str(issue.fields.summary),
    description,
    requirements: customText(issue, cfg.fields.requirementRef),
    comments: commentTexts,
    links: extractLinks([description, ...commentTexts]),
  }
}

// A workbench project or line named on a Jira ticket needs the field the deployment keeps it in
// (`JIRA_FIELD_PROJECT`, `JIRA_FIELD_LINE`). Without it the value would be dropped silently, and a
// patch switching a ticket from its repository to a project would clear the repository while the
// project went nowhere, so the write is refused (400) before anything is sent. Clearing a value is
// no claim and passes.
function assertJiraCarriesRouting(
  routing: { project?: unknown; line?: unknown },
  cfg: JiraConfig,
): void {
  const named = (v: unknown) => typeof v === 'string' && v.trim() !== ''
  if (named(routing.project) && cfg.fields.project === '') {
    throw new BadRequestException(
      'this deployment keeps no Jira field for the workbench project (JIRA_FIELD_PROJECT is not ' +
        'set), so a Jira ticket cannot name one',
    )
  }
  if (named(routing.line) && cfg.fields.line === '') {
    throw new BadRequestException(
      'this deployment keeps no Jira field for the version line (JIRA_FIELD_LINE is not set), so a ' +
        'Jira ticket cannot name one',
    )
  }
}

// The custom field ids come from configuration, so they are written as own keys
// (Object.fromEntries) rather than by bracket assignment, which a `__proto__` id would turn into a
// prototype change.
export function ticketCreateToJira(
  input: CreateTicketInput,
  cfg: JiraConfig,
): Record<string, unknown> {
  assertJiraCarriesRouting(input, cfg)
  const fields: Record<string, unknown> = {
    project: { key: cfg.defaultProject },
    summary: input.title.en || input.title.de || input.title.zh,
    issuetype: { name: input.ticketType },
  }
  if (input.description) fields.description = textToAdf(input.description)
  const custom: [string, unknown][] = []
  if (cfg.fields.direction !== '' && input.direction !== undefined) {
    custom.push([cfg.fields.direction, { value: input.direction }])
  }
  if (cfg.fields.repo !== '' && input.repo !== undefined) custom.push([cfg.fields.repo, input.repo])
  if (cfg.fields.project !== '' && input.project !== undefined) {
    custom.push([cfg.fields.project, input.project])
  }
  if (cfg.fields.line !== '' && input.line !== undefined) custom.push([cfg.fields.line, input.line])
  if (cfg.fields.requirementRef !== '' && input.requirementRef !== undefined) {
    custom.push([cfg.fields.requirementRef, input.requirementRef])
  }
  return { ...fields, ...Object.fromEntries(custom) }
}

// Only what the patch names. `typeof`, not truthiness: '' clears a field.
export function ticketUpdateToJira(
  patch: UpdateTicketPatch,
  cfg: JiraConfig,
): Record<string, unknown> {
  assertJiraCarriesRouting(patch, cfg)
  const fields: Record<string, unknown> = {}
  if (typeof patch.title === 'string') fields.summary = patch.title
  if (typeof patch.description === 'string') fields.description = textToAdf(patch.description)
  if (typeof patch.ticketType === 'string') fields.issuetype = { name: patch.ticketType }
  const custom: [string, unknown][] = []
  if (typeof patch.direction === 'string' && cfg.fields.direction !== '') {
    custom.push([cfg.fields.direction, { value: patch.direction }])
  }
  if (typeof patch.requirementRef === 'string' && cfg.fields.requirementRef !== '') {
    custom.push([cfg.fields.requirementRef, patch.requirementRef])
  }
  if (typeof patch.repo === 'string' && cfg.fields.repo !== '')
    custom.push([cfg.fields.repo, patch.repo])
  if (typeof patch.project === 'string' && cfg.fields.project !== '')
    custom.push([cfg.fields.project, patch.project])
  if (typeof patch.line === 'string' && cfg.fields.line !== '')
    custom.push([cfg.fields.line, patch.line])
  return { ...fields, ...Object.fromEntries(custom) }
}
