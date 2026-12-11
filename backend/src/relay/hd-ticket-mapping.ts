import { Logger } from '@nestjs/common'
import type { FrappeDoc } from '../core/connectors/frappe'
import { isPreviewableImage } from './attachment-rules'
import { DEFAULT_ERPNEXT_TIME_ZONE, wallClockToUtcIso } from './ticket-time'
import type {
  Attachment,
  CreateTicketInput,
  RelayDirection,
  RelayStatus,
  RelayTicket,
  ThreadMessage,
  TicketActivity,
  TicketComment,
  TicketParts,
  TransitionAction,
  UpdateTicketPatch,
} from './relay-contract'
import { sameTitle } from '../core/kb/kb-shape'
import { errorMessage } from '../core/util/error-message'

const s = (doc: FrappeDoc, key: string, fallback = ''): string =>
  typeof doc[key] === 'string' ? (doc[key] as string) : fallback

// A scalar Frappe value as text: document names are strings or (autoincrement doctypes) numbers.
// Anything else reads as empty rather than as `[object Object]`.
export const scalarText = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : ''

const logger = new Logger('hd-ticket-mapping')

// The plain-text Data fields of an HD Ticket (`subject`, `custom_requirement_ref`, `custom_repo`,
// `custom_project`, `custom_line`).
// Frappe sanitizes every such value that contains `<` or `>` and strips whatever looks like a tag,
// so "VAT <rate>%: <amount>" was stored as "VAT %: " (L-0227). Escaping on the way in leaves the
// sanitizer nothing to act on; every read decodes, so what a station reads is what was typed.
// `&amp;` is decoded last, so a typed literal `&lt;` reads back as `&lt;`, not as `<`.
export const escapeHdText = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

export const unescapeHdText = (stored: string): string =>
  stored.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')

// A plain-text Data field, decoded. Fields that are not free text (status, Link, Select, owners)
// keep reading through `s`.
const plainText = (doc: FrappeDoc, key: string): string => unescapeHdText(s(doc, key))

// One row's conversion, isolated: a comment or history row whose text hits a malformed numeric
// entity (`String.fromCodePoint` throws for a code point outside 0..0x10FFFF) must not take down
// EVERY OTHER row on the same ticket. Skipped rows are reported, not silently dropped from the
// list — a warning naming which row and why.
function mapRow<T, R>(
  rows: T[],
  label: string,
  id: (row: T) => string,
  convert: (row: T) => R,
): R[] {
  const out: R[] = []
  for (const row of rows) {
    try {
      out.push(convert(row))
    } catch (err) {
      logger.warn(
        `${label} ${id(row)} could not be converted and was skipped: ` + errorMessage(err),
      )
    }
  }
  return out
}

// custom_direction is a free-text Select value in ERPNext — an unrecognized/missing value (e.g. a
// pre-2B ticket that predates the custom field) falls back to the original Stage 2A default.
const asDirection = (value: string): RelayDirection =>
  value === 'DE→CN' || value === 'CN→DE' ? value : 'DE→CN'

const OUR_STATUSES: RelayStatus[] = ['Open', 'Accepted', 'In Dev', 'In Review', 'Done', 'Cancelled']
const HD_NATIVE = new Set(['Open', 'Replied', 'Paused', 'Resolved', 'Closed'])
// The unknown HD statuses already reported, so each is logged once per process.
const unknownStatuses = new Set<string>()

// HD Ticket status -> relay status. Forward-compatible with 2B: if the HD status name is already one
// of our labels (custom HD Ticket Status records added in 2B), use it directly; else map the native
// ones (`Open` is one of our labels, so the guard above already answers it).
export function hdStatusToRelay(hdStatus: string): RelayStatus {
  if ((OUR_STATUSES as string[]).includes(hdStatus)) return hdStatus as RelayStatus
  switch (hdStatus) {
    case 'Replied':
      return 'In Dev'
    case 'Resolved':
      return 'Done'
    case 'Closed':
      return 'Cancelled'
    default:
      // RelayStatus is a closed union, so a status this build does not know reads as Open. Said once
      // per status in the log, so the coercion is visible without a line per ticket per read.
      if (!unknownStatuses.has(hdStatus)) {
        unknownStatuses.add(hdStatus)
        logger.warn(`Unknown HD Ticket status '${hdStatus}' is reported as 'Open'`)
      }
      return 'Open'
  }
}

// Our own label for each action — what the status WOULD be if the instance could express it.
const ACTION_TO_LABEL: Record<TransitionAction, RelayStatus> = {
  Accept: 'Accepted',
  'Start Dev': 'In Dev',
  'Submit for Review': 'In Review',
  'Mark Done': 'Done',
  Cancel: 'Cancelled',
  Reopen: 'Open',
}

// Transition action -> target HD status. `available` is the instance's HD Ticket Status vocabulary
// (see RelayService.transition): when it already carries our label — Stage 2B, which the live
// cids-erpnext instance turned out to be — write that, because there the 2A targets do not exist at
// all and Frappe rejects them with a LinkValidationError. Per action, never all-or-nothing: a
// half-migrated instance keeps the native target for the labels it lacks. Omitting `available` keeps
// the 2A mapping byte-for-byte, so every existing caller and deployment is unaffected.
export function actionToHdStatus(
  action: TransitionAction,
  available?: ReadonlySet<string>,
): string {
  // proto-lookup-safe: `action` is typed `TransitionAction`, a closed string-literal union with
  // no runtime cast anywhere onto it (its one caller passes a literal from `ErpNextHdTicketAdapter`'s
  // own `STATION_TO_PROJECTION` table), and `ACTION_TO_LABEL` maps every member, so this can never
  // read an `Object.prototype` name.
  const label = ACTION_TO_LABEL[action]
  if (label && available?.has(label)) return label
  switch (action) {
    case 'Start Dev':
    case 'Submit for Review':
      return 'Replied'
    case 'Mark Done':
      return 'Resolved'
    case 'Cancel':
      return 'Closed'
    case 'Accept':
    case 'Reopen':
    default:
      return 'Open'
  }
}

// No relay type -> HD Ticket Type mapping any more. `ticket_type` is a Link to the `HD Ticket Type`
// doctype, so its vocabulary is ERPNext's to hold and ERPNext's to validate (an unknown name raises
// LinkValidationError). The mapping that used to live here folded Feature and Spec into
// `Unspecified` on the way out and read every non-Bug/Question value back as `Spec` — a value the
// user picked came back as a different one, which a read-only label hid and an inline picker would
// not. Whoever needs Feature or Spec creates those records in ERPNext.

// A Frappe `File` doc attached to an HD Ticket -> the BFF's Attachment shape. Whether the file counts
// as a previewable image is attachment policy, so it comes from attachment-rules.ts.
export function fileToAttachment(file: FrappeDoc): Attachment {
  const fileName = s(file, 'file_name')
  return {
    name: scalarText(file.name),
    fileName,
    size: typeof file.file_size === 'number' ? file.file_size : 0,
    isImage: isPreviewableImage(fileName),
    at: s(file, 'creation'),
  }
}

// Assignment lives in `ToDo` documents, one per assignee, pointing back at the ticket through
// `reference_type`/`reference_name`. The `_assign` field on the ticket is only a denormalized cache
// Frappe maintains alongside them — and it does not come back on a single-document read, so it is not
// something to read from. Frappe's own `assign_to.get` queries ToDo exactly this way.
//
// Cancelled/Closed rows are skipped: withdrawing an assignment closes its ToDo rather than deleting
// it, so counting those would keep showing people the work was taken back from. De-duplicated because
// one person can hold more than one open ToDo on the same document.
const RETIRED_TODO_STATUSES = new Set(['Cancelled', 'Closed'])

export function todosToAssignees(todos: FrappeDoc[]): string[] {
  const users = todos
    .filter((t) => !RETIRED_TODO_STATUSES.has(s(t, 'status')))
    .map((t) => s(t, 'allocated_to'))
    .filter((u) => u !== '')
  return [...new Set(users)]
}

// The local-parts of the ERPNext accounts our own unattended jobs act as. Mirrors
// `SWEEP_IDENTITY.username` in workflow/triggers/sweep.service.ts, deliberately duplicated rather than
// imported: that module imports RelayService, so importing it back would close a cycle. Matching on
// the local-part rather than the full address keeps it working across instances whose mail domain
// differs. Getting this wrong only mislabels a badge — it never changes what the timeline shows.
export const SYSTEM_ACTORS = new Set(['workflow-sweep-bot'])

const localPart = (user: string): string => user.split('@')[0]

// Helpdesk joins a `{email, image, name}` object onto every activity row. Prefer it: the raw column is
// a username ("Administrator") while `user.email` is the identity everything else in this app is keyed
// by. A row without the join still has to name its author, so the raw column is the fallback.
const joinedUser = (doc: FrappeDoc, rawKey: string): { id: string; name: string } => {
  const raw = s(doc, rawKey)
  const user = doc.user
  if (user && typeof user === 'object') {
    const u = user as Record<string, unknown>
    const email = typeof u.email === 'string' ? u.email : ''
    const name = typeof u.name === 'string' ? u.name : ''
    return { id: email || raw, name: name || email || raw }
  }
  return { id: raw, name: raw }
}

// The block-level tags whose boundaries carry meaning: dropping them silently would run two paragraphs
// together into one sentence that nobody wrote.
const BLOCK_BOUNDARY = /<\/(?:p|div|li|h[1-6]|tr)\s*>|<br\s*\/?>/gi

// Elements whose *contents* are code rather than prose. Stripping only their tags would leave the
// script body sitting in the feed as text — inert, but nonsense the author never meant to say.
const CODE_ELEMENT = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi

// The named entities Frappe's editor emits. Decoded **after** tags are stripped, never before: doing
// it first would turn an escaped `&lt;script&gt;` back into a live tag, which is the whole attack.
const ENTITIES: Array<[RegExp, string]> = [
  [/&nbsp;/g, ' '],
  [/&quot;/g, '"'],
  [/&apos;/g, "'"],
  [/&lt;/g, '<'],
  [/&gt;/g, '>'],
  [/&amp;/g, '&'],
]

// Frappe's editor escapes typography numerically — `&#8217;` for an apostrophe, `&#8220;`/`&#8221;`
// for quotes — so a named-entity table alone leaves those raw in the feed.
const NUMERIC_ENTITY = /&#(\d+);/g

// ERPNext's rich text -> readable plain text.
//
// A comment body is authored by whoever may comment on the ticket, so it is untrusted markup. It is
// flattened at this boundary rather than sanitized and forwarded: an allowlist sanitizer is a thing to
// get subtly wrong, and this app has no need to render the author's markup — the timeline is a compact
// feed, and paragraphs surviving as newlines is all the structure it ever showed.
//
// Order is load-bearing: block boundaries -> newline, then every remaining tag removed, then entities
// decoded. Decoding earlier would re-create tags out of escaped text.
//
// The result is plain TEXT, not safe HTML: a typed `&lt;b&gt;` decodes back to the characters `<b>`,
// because that is what the author wrote. Every consumer must render it as text (Vue's `{{ }}`), never
// through `v-html` or any other HTML sink.
// Exported for the round-trip test: it is the inverse of `textToDescriptionHtml`, and either half
// silently changing would break the pairing without either half's own tests noticing.
// Every `<...>` tag removed: the same result as `.replace(/<[^>]*>/g, '')`, written as a scan
// because that regex is quadratic on a long run of `<` without a closing `>`.
function stripTags(text: string): string {
  let out = ''
  let pos = 0
  for (let open = text.indexOf('<'); open !== -1; open = text.indexOf('<', pos)) {
    const close = text.indexOf('>', open)
    if (close === -1) break
    out += text.slice(pos, open)
    pos = close + 1
  }
  return out + text.slice(pos)
}

// Spaces and tabs before every line break removed: the same result as `.replace(/[ \t]+\n/g, '\n')`,
// written as a scan because that regex is quadratic on a long run of spaces without a line break.
function trimLineEnds(text: string): string {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]
    let end = line.length
    while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end--
    lines[i] = line.slice(0, end)
  }
  return lines.join('\n')
}

export function htmlToText(html: string): string {
  const stripped = stripTags(html.replace(CODE_ELEMENT, '').replace(BLOCK_BOUNDARY, '\n'))
  // `&amp;` is decoded last, so `&amp;lt;` reads back as the literal text `&lt;` rather than becoming
  // a `<` that the earlier passes are no longer there to catch. The numeric pass runs first for the
  // same reason it is safe to: `&#60;` would otherwise decode to `<` after the stripper had gone.
  const numeric = stripped.replace(NUMERIC_ENTITY, (whole, code: string) => {
    const point = Number(code)
    // `<` and `>` stay escaped rather than becoming characters a later reader might treat as markup;
    // everything else (typographic quotes, dashes, non-Latin text) decodes.
    return point === 60 || point === 62 ? whole : String.fromCodePoint(point)
  })
  const decoded = ENTITIES.reduce((acc, [entity, char]) => acc.replace(entity, char), numeric)
  return trimLineEnds(decoded)
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Both lists are sorted here rather than trusted from ERPNext: `history` arrives newest-first and
// `comments` oldest-first, and a reader follows a ticket forwards. The timestamps are ERPNext's
// zero-padded naive strings, which sort lexicographically in the same order they sort chronologically.
const byTime = <T extends { at: string }>(rows: T[]): T[] =>
  [...rows].sort((a, b) => a.at.localeCompare(b.at))

// Helpdesk's `comments` collection -> what people wrote, oldest first.
//
// Each row carries its own files: Helpdesk joins them on (`get_attachments("HD Ticket Comment", …)`),
// and they hang off the comment rather than the ticket, so they are a different set from the ticket's
// own attachments.
export function activitiesToComments(comments: FrappeDoc[]): TicketComment[] {
  return byTime(
    mapRow(
      comments,
      'comment',
      (c) => s(c, 'name'),
      (c) => {
        const author = joinedUser(c, 'commented_by')
        return {
          id: s(c, 'name'),
          author: author.id,
          authorName: author.name,
          text: htmlToText(s(c, 'content')),
          at: s(c, 'creation'),
          pinned: Boolean(c.is_pinned),
          attachments: (Array.isArray(c.attachments) ? (c.attachments as FrappeDoc[]) : []).map(
            fileToAttachment,
          ),
        }
      },
    ),
  )
}

// Helpdesk's `history` collection -> what happened to the ticket, oldest first.
export function activitiesToActivity(history: FrappeDoc[]): TicketActivity[] {
  return byTime(
    mapRow(
      history,
      'history row',
      (h) => s(h, 'name'),
      (h) => {
        const actor = joinedUser(h, 'owner')
        return {
          id: s(h, 'name'),
          actor: actor.id,
          actorName: actor.name,
          action: s(h, 'action'),
          at: s(h, 'creation'),
          bySystem: SYSTEM_ACTORS.has(localPart(actor.id)),
        }
      },
    ),
  )
}

// The same rows as `activitiesToComments`, in the older thread shape. Derived from it rather than
// mapped a second time, so the text is flattened and the author joined exactly as there: a second
// mapping put the raw stored markup and the bare username on the wire.
export function commentsToThread(comments: FrappeDoc[]): ThreadMessage[] {
  return activitiesToComments(comments).map((c) => ({
    side: 'CN',
    author: c.author,
    source: 'user',
    lang: 'en',
    text: c.text,
    at: c.at,
  }))
}

// HD Ticket doc (+ comments) -> RelayTicket. `title` is set to the raw subject for all 3 langs as a
// placeholder; the service overrides it with display-only translations. direction/requirement ref
// read the 2B custom fields (custom_direction/custom_requirement_ref); a doc that predates them (or
// omits them) degrades to the Stage 2A defaults.
export function hdTicketToTicket(
  doc: FrappeDoc,
  comments: FrappeDoc[],
  files: FrappeDoc[] = [],
  todos: FrappeDoc[] = [],
  history: FrappeDoc[] = [],
  timeZone: string = DEFAULT_ERPNEXT_TIME_ZONE,
): RelayTicket {
  const subject = plainText(doc, 'subject')
  return {
    id: scalarText(doc.name),
    source: 'erpnext',
    title: sameTitle(subject),
    description: s(doc, 'description'),
    direction: asDirection(s(doc, 'custom_direction')),
    // Verbatim: whatever `HD Ticket Type` record the ticket points at. A ticket with none reads as
    // empty rather than being invented into a type nobody chose.
    ticketType: s(doc, 'ticket_type'),
    status: hdStatusToRelay(s(doc, 'status', 'Open')),
    // An HD status that is none of ours nor Helpdesk's own is a workflow stage (ticketProjection).
    ...(HD_NATIVE.has(s(doc, 'status', 'Open')) ||
    (OUR_STATUSES as string[]).includes(s(doc, 'status', 'Open'))
      ? {}
      : { flowStatus: s(doc, 'status') }),
    creator: s(doc, 'raised_by') || s(doc, 'owner'),
    requirementRef: plainText(doc, 'custom_requirement_ref'),
    repo: plainText(doc, 'custom_repo'),
    // The workbench project and its line (design record 2026-11-04, §5.1). An ERPNext without the
    // two custom fields reads them as empty, so its tickets name no project.
    project: plainText(doc, 'custom_project'),
    line: plainText(doc, 'custom_line'),
    attachedDiagram: '',
    attachments: files.map(fileToAttachment),
    // Like the thread and the files, a separate read: assignment lives in ToDo documents that point at
    // this ticket, not on the ticket document.
    assignees: todosToAssignees(todos),
    thread: commentsToThread(comments),
    // The same rows the thread is built from, plus the ticket's own history. A caller that read
    // neither (the list) gets two empty lists rather than half-built ones.
    comments: activitiesToComments(comments),
    activity: activitiesToActivity(history),
    linkedMrs: [],
    modified: s(doc, 'modified'),
    modifiedUtc: wallClockToUtcIso(s(doc, 'modified'), timeZone),
  }
}

// Plain text -> the HTML that `description` actually is on an HD Ticket. Two jobs, both required:
//
// Escaping, because Helpdesk renders this field as markup. Text typed into our editor arrives as
// text, and storing it raw would let "<img onerror=…>" become a live tag in somebody else's browser
// — our own panel is safe (it strips tags for display) but Helpdesk's is not, and writing an XSS
// into a system we share is not made acceptable by our side happening to be immune.
//
// Paragraphs, because HTML collapses newlines. Without this a description typed on four lines comes
// back as one run-on line the next time anybody reads it. `</p>` is what the reading side turns back
// into a newline, so the round trip keeps the shape the author gave it.
export function textToDescriptionHtml(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ''
  return trimmed
    .split(/\n/)
    .map(escapeHdText)
    .map((line) => `<p>${line}</p>`)
    .join('')
}

// Update payload — Stage 2B: title (native `subject`, escaped like every Data field) + description
// (native) + direction/requirement ref/ticket type/repo (custom fields / native field). Owners stay out
// of the patch (see relay-contract.ts's UpdateTicketPatch).
export function ticketUpdateToHd(patch: UpdateTicketPatch): FrappeDoc {
  const doc: FrappeDoc = {}
  if (typeof patch.title === 'string') doc.subject = escapeHdText(patch.title)
  if (typeof patch.description === 'string')
    doc.description = textToDescriptionHtml(patch.description)
  if (typeof patch.direction === 'string') doc.custom_direction = patch.direction
  if (typeof patch.requirementRef === 'string')
    doc.custom_requirement_ref = escapeHdText(patch.requirementRef)
  if (typeof patch.ticketType === 'string') doc.ticket_type = patch.ticketType
  // `typeof`, not truthiness: '' is how the panel says "I cleared the repo", and a falsy check would
  // make the field settable but never unsettable.
  if (typeof patch.repo === 'string') doc.custom_repo = escapeHdText(patch.repo)
  if (typeof patch.project === 'string') doc.custom_project = escapeHdText(patch.project)
  if (typeof patch.line === 'string') doc.custom_line = escapeHdText(patch.line)
  return doc
}

// Create payload — the original subject + the type verbatim + the 2B custom fields (direction when
// given, requirement ref) + the user's detailed explanation. No translation is ever sent to ERPNext.
export function ticketCreateToHd(input: CreateTicketInput): FrappeDoc {
  const subject = input.title.en || input.title.zh || input.title.de || 'Untitled'
  const doc: FrappeDoc = {
    subject: escapeHdText(subject),
    ticket_type: input.ticketType,
  }
  if (input.direction) doc.custom_direction = input.direction
  if (input.description?.trim()) doc.description = textToDescriptionHtml(input.description)
  if (input.requirementRef) doc.custom_requirement_ref = escapeHdText(input.requirementRef)
  if (input.repo) doc.custom_repo = escapeHdText(input.repo)
  if (input.project) doc.custom_project = escapeHdText(input.project)
  if (input.line) doc.custom_line = escapeHdText(input.line)
  return doc
}

// Every http(s) URL a ticket carries, in first-appearance order and de-duplicated. An HD Ticket has
// no link field: what a ticket links to is written into its description and its comments, so that
// text is the only place the list can come from. Trailing sentence punctuation is trimmed, because a
// URL written at the end of a sentence keeps that sentence's full stop; a closing bracket or quote
// ends the match rather than being trimmed after it, so a URL inside `<...>` or `(...)` survives
// whole.
const URL_PATTERN = /https?:\/\/[^\s<>"'`)\]]+/g

// Trailing sentence punctuation removed: the same result as `.replace(/[.,;:!?]+$/, '')`, written as a
// scan because that regex is quadratic on a long run of punctuation in the middle of a URL.
function trimTrailingPunctuation(url: string): string {
  let end = url.length
  while (end > 0 && '.,;:!?'.includes(url[end - 1])) end--
  return url.slice(0, end)
}

export function extractLinks(texts: readonly string[]): string[] {
  const found: string[] = []
  for (const text of texts) {
    for (const match of text.match(URL_PATTERN) ?? []) {
      const url = trimTrailingPunctuation(match)
      if (url !== '' && !found.includes(url)) found.push(url)
    }
  }
  return found
}

// UC-S0-1's five parts, straight off the HD Ticket document and its activity rows.
//
// `requirements` is the ticket's `custom_requirement_ref` — the same field `hdTicketToTicket` exposes
// as `requirementRef`, and the only place an HD Ticket states what requirement it implements. A
// ticket naming none reads as an empty string, never as an invented requirement.
//
// The comments are read as text (`activitiesToComments` flattens the stored markup and sorts
// oldest-first), because what a ticket asks for moves in its thread: "actually, drop the retry list"
// is a change to the ask, and a station-0 agent given only the description would spec a superseded
// version of it.
export function hdTicketToParts(doc: FrappeDoc, comments: FrappeDoc[]): TicketParts {
  const description = htmlToText(s(doc, 'description'))
  const commentTexts = activitiesToComments(comments).map((c) => c.text)
  return {
    title: plainText(doc, 'subject'),
    description,
    requirements: plainText(doc, 'custom_requirement_ref'),
    comments: commentTexts,
    links: extractLinks([description, ...commentTexts]),
  }
}
