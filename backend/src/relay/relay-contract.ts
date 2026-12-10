// Backend mirror of the frontend `relay/contract.ts` I/O shapes — the JSON the /api/relay BFF emits
// and accepts. Kept in sync by hand (small, stable). The mapping layer produces/consumes these.
import type { TrilingualTitle } from '../core/kb/kb-shape'

export type Side = 'DE' | 'CN'
export type RelayDirection = 'DE→CN' | 'CN→DE'
// The type above is compile-time only; a JSON body can carry anything. This is the runtime
// vocabulary the HTTP boundary checks an incoming `direction` against before it ever reaches
// ERPNext's free-text `custom_direction` field (which does not reject an unrecognized value itself
// — see the `asDirection` read-side fallback in hd-ticket-mapping.ts).
export const RELAY_DIRECTIONS: readonly RelayDirection[] = ['DE→CN', 'CN→DE']
// `ticket_type` is a Link to ERPNext's `HD Ticket Type` doctype: the vocabulary lives there, ERPNext
// validates it (an unknown name raises LinkValidationError), and nothing is mapped on the way
// through — so a plain string is the honest type. Unlike `RelayStatus`, which still arrives via a
// coercing mapper, a union here would reject every type somebody adds ERPNext-side.
export type RelayType = string
export type RelayStatus = 'Open' | 'Accepted' | 'In Dev' | 'In Review' | 'Done' | 'Cancelled'
export type Lang = 'de' | 'en' | 'zh'
export type { TrilingualTitle }

export interface ThreadMessage {
  side: Side
  author: string
  source: 'user' | 'agent'
  lang: Lang
  text: string
  at: string
}

// One row of a ticket's timeline: either something a person wrote, or something that happened to the
// ticket. Kept as two variants rather than one flattened row because they answer different questions
// and render differently — a comment has an author and a body, an event has an actor and a verb.
//
// `at` is ERPNext's naive site-local 'YYYY-MM-DD HH:MM:SS.ffffff' string, passed through unparsed:
// every other timestamp on RelayTicket already is, and re-zoning one of them here would make the
// timeline disagree with the ticket beside it.
// Something a person wrote on the ticket (an ERPNext HD Ticket Comment).
export interface TicketComment {
  id: string
  // ERPNext user id (an email) — the same identity space as `creator` and the assignees.
  author: string
  authorName: string
  // The comment body as readable text. HD Ticket Comment stores rich text, and that markup is written
  // by whoever can comment on the ticket — so it is flattened here, at the boundary, and never leaves
  // this service as HTML. Consumers render it as text; block boundaries survive as newlines.
  text: string
  at: string
  pinned: boolean
  // Files hung off this comment. They attach to the comment, not to the ticket, so they are a
  // different set from `RelayTicket.attachments` and are downloaded through the same authenticated
  // proxy (which checks the comment belongs to the ticket before serving one).
  attachments: Attachment[]
}

// Something that happened to the ticket (an ERPNext HD Ticket Activity).
export interface TicketActivity {
  id: string
  actor: string
  actorName: string
  // Helpdesk's own sentence, e.g. "set status to Replied". Pre-rendered English with no structured
  // (field, from, to) behind it — see the design doc for why it is shown verbatim.
  action: string
  at: string
  // Written by one of our unattended robots rather than a person. Shown, not hidden: a status that
  // changed by itself is exactly what a reader needs explained.
  bySystem: boolean
}

// What the model made of a ticket's description: one sentence saying what the ticket is for, then the
// concrete things it asks for. Derived on request and never stored — not here, not in ERPNext — so a
// reader always sees a digest of the description as it reads right now.
//
// Both fields are empty when there is nothing to digest. That is a real answer, not a failure: a
// ticket whose description is blank has nothing to say, and the caller renders "nothing to show"
// rather than an error.
export interface TicketDigest {
  headline: string
  todos: string[]
}

export interface LinkedMr {
  url: string
  iid: string
  merged: boolean
  at: string
}

// One file attached to a ticket, as the BFF exposes it. Deliberately carries no ERPNext URL: the
// files are private (`is_private=1`), so fetching one needs the acting user's credentials, which never
// leave the server. The browser downloads through our own proxy keyed by `name` (the Frappe File
// docname) instead.
export interface Attachment {
  name: string
  fileName: string
  size: number
  // Drives display only: images get a thumbnail, everything else a filename + download.
  isImage: boolean
  at: string
}

// One attachment's bytes, resolved server-side. The counterpart to `Attachment`: that shape names a
// file, this one is the file, fetched with the acting user's ERPNext credential so the browser needs
// neither the credential nor the ERPNext URL.
//
// Not a JSON shape, unlike the rest of this file: it is the server-side result the download route
// streams as raw bytes (`StreamableFile` plus a Content-Disposition header). `content` would not
// survive JSON transport, and the frontend contract has no counterpart.
export interface AttachmentDownload {
  fileName: string
  content: Uint8Array
  contentType?: string
}

// Which ticket system a ticket lives in. Decided by the ticket id (see `isJiraTicketId`), not stored.
export type TicketSource = 'erpnext' | 'jira' | 'internal'

export interface RelayTicket {
  id: string
  source: TicketSource
  title: TrilingualTitle
  // HD Ticket "Detailed Explanation" — rich-text HTML as stored by ERPNext; display-only here.
  // UNTRUSTED markup: anyone who can edit the ticket authors it, and nothing sanitises it on the way
  // through. A consumer must flatten it or render it as text, never inject it as HTML (`v-html`).
  description: string
  direction: RelayDirection
  ticketType: RelayType
  status: RelayStatus
  // The workflow's projected stage (WFR `ticketProjection`: Specifying, Planning, …) when the source
  // keeps it apart from `status` (internal: its own column; ERPNext: an HD status outside RelayStatus).
  // Absent when the source maps the stage onto its own workflow (Jira) or none was projected.
  flowStatus?: string
  creator: string
  requirementRef: string
  // The GitLab project this ticket's work lands in (`group/project`), or '' when nobody picked one.
  // Since it replaced WORKFLOW_REPO_MAP it is the ONLY thing that routes a ticket to a repository:
  // an empty value means the ticket never enters the pipeline.
  repo: string
  // The workbench project this ticket's work belongs to (its key), or '' (design record 2026-11-04,
  // §5.1). A ticket names a project or a repository, never both: a project ticket's lead run works in
  // the project's anchor repository.
  project: string
  // The project's version line the ticket is for, or '' (the project's default line).
  line: string
  attachedDiagram: string
  // Files uploaded with the ticket (Frappe `File` docs attached to this HD Ticket). Distinct from
  // `attachedDiagram`, which is a reference to an in-app diagram rather than uploaded bytes.
  attachments: Attachment[]
  // Who the ticket is assigned to, as ERPNext user ids (emails), read from Frappe's `_assign`: the
  // developers working on it. The DE/CN owner pair this used to sit beside is gone; the assignment
  // is the one answer to "whose is this".
  assignees: string[]
  thread: ThreadMessage[]
  // Two lists rather than one merged feed: the panel shows them in separate tabs, because "what people
  // said" and "what the system recorded" are read for different reasons and at different moments.
  // Both are oldest-first, and both are filled on the detail read only — the list view renders
  // neither, and building them per row would cost an extra ERPNext round trip per ticket.
  comments: TicketComment[]
  activity: TicketActivity[]
  linkedMrs: LinkedMr[]
  // The source's own change stamp, verbatim: ERPNext's naive site-local time (also the optimistic
  // lock token an update sends back), Jira's and the internal source's naive UTC time.
  modified: string
  // The same instant as ISO 8601 UTC ('2026-10-21T06:41:11.792Z'), '' when `modified` is unreadable.
  // The only time that compares across sources, so every merged sort uses it (see ticket-time.ts).
  modifiedUtc: string
}

// The sweep's thin projection of a ticket (REQ-0032 §2.4): everything the trigger layer needs and
// nothing that costs a model call. `modified` is the ERPNext-side idempotency key; `repo` is the
// project the JobRun is created against, and `ticketType` still picks the workflow line the run
// walks (WORKFLOW_MANIFEST_MAP) even though it no longer picks the repository.
export interface TicketStatusRow {
  id: string
  status: RelayStatus
  ticketType: RelayType
  repo: string
  // The workbench project and its line (§5.1), absent or '' for a repo-named ticket.
  project?: string
  line?: string
  modified: string
}

// A single real reply (HD Ticket Comment) on a ticket, flattened with its ticket subject. Consumed by
// the handoff digest to surface "what the other side actually replied" for a working day (read-only).
export interface RelayReply {
  ticketId: string
  subject: string
  text: string
  author: string
  // The source's own creation stamp, verbatim (naive site-local on ERPNext, naive UTC elsewhere).
  at: string
  // `at` as ISO 8601 UTC, '' when unreadable; what the cross-source merge sorts by.
  atUtc: string
}

export type TransitionAction =
  | 'Accept'
  | 'Start Dev'
  | 'Submit for Review'
  | 'Mark Done'
  | 'Cancel'
  | 'Reopen'

export interface CreateTicketInput {
  // Absent = 'erpnext'.
  source?: TicketSource
  title: TrilingualTitle
  description?: string
  // Not asked for any more (the form no longer shows it); absent = the source's default.
  direction?: RelayDirection
  ticketType: RelayType
  requirementRef?: string
  repo?: string
  // A workbench project key and its line instead of a repository (design record 2026-11-04, §5.1).
  project?: string
  line?: string
  attachedDiagram?: string
}

// One assignable person, in ERPNext's own field names. This is `frappe.desk.search.search_link`'s
// output shape passed straight through — deliberately not renamed or collapsed into a single label,
// so what the picker shows stays a UI decision rather than one baked into the wire format.
//
// `value` is the agent's docname — in Helpdesk the user's email, and therefore exactly what
// `assign_to.add` expects back. `description` is the doctype's search fields joined for display (the
// human name; the view renders this one). `label` appears only when the doctype defines a
// show-title-field, and for HD Agent it just repeats the docname.
export interface AgentOption {
  value: string
  description?: string
  label?: string
}

// One file the caller wants attached, already read into memory by the HTTP layer. Bounded by the
// per-file size limit in attachment-rules.ts, so buffering is safe here.
export interface AttachmentUpload {
  fileName: string
  size: number
  content: Uint8Array
  contentType?: string
}

// A ticket plus an honest account of any attachment that did not make it. The ticket is created before
// its files can attach (a Frappe File row points at an existing document), so a late upload failure
// leaves a real ticket with fewer attachments than asked for — reported, never silently dropped.
export interface CreateWithAttachmentsResult {
  ticket: RelayTicket
  failedAttachments: { fileName: string; reason: string }[]
  // Same shape of honesty for assignment, and for the same reason: a ToDo points at a saved document,
  // so assigning can only happen once the ticket is real, and a failure there must not discard it.
  failedAssignees: { user: string; reason: string }[]
}

// A posted comment's ticket, plus an honest account of any file that did not make it. Same bargain as
// CreateWithAttachmentsResult, and for the same mechanical reason: a Frappe File points at a saved
// document, so the comment exists before its files can attach, and a late upload failure must not
// discard the words the user already wrote.
export interface PostThreadResult {
  ticket: RelayTicket
  failedAttachments: { fileName: string; reason: string }[]
}

export interface TransitionInput {
  id: string
  action: TransitionAction
}

// One entry of ERPNext's own status vocabulary (an `HD Ticket Status` record). `category` is
// Helpdesk's fixed three-way SLA classification — `Open` (clock runs), `Paused` (clock held),
// `Resolved` (clock stopped) — and is the only part of a status that carries machine-readable meaning;
// the name is just a label. Serving both lets the UI render ERPNext's vocabulary without our own copy
// of it.
export interface RelayStatusOption {
  name: string
  category: string
}

// A ticket's prose rendered in one language, for reading only. Never written back to ERPNext and
// never what an edit is made from: the caller edits the stored text, not this.
//
// Comments are keyed by their id rather than returned as a list, so the caller matches each one to
// the comment it already holds instead of relying on two lists staying in the same order.
export interface TicketTranslation {
  lang: string
  title: string
  description: string
  comments: Record<string, string>
}

// One entry of ERPNext's ticket-type vocabulary (an `HD Ticket Type` record). Only the name: the
// doctype's other fields (description, priority, is_system) say nothing a picker needs, and
// `disabled` records never reach the client at all.
export interface RelayTicketTypeOption {
  name: string
}

// Setting a status by name, with no action vocabulary in between: ERPNext has no state machine, so
// there is nothing for an action verb to encode that the target status does not already say.
export interface SetStatusInput {
  id: string
  status: string
}

// The whole intended assignment roster, not a delta. Frappe has no "set" call — add adds, remove
// removes one person — so somebody has to diff, and the server is where the current roster already
// is. Empty means "assigned to nobody", which is a legitimate instruction, not a no-op.
export interface SetAssigneesInput {
  id: string
  assignees: string[]
}

// PATCH payload. Stage 2B: title (native `subject`) + description (native) + direction/requirementRef/
// repo (custom fields, now that they exist in ERPNext) + ticketType (native `ticket_type`). Owners
// stay out of the patch shape — see hd-ticket-mapping.ts.
export interface UpdateTicketPatch {
  // The ticket's one real title — ERPNext's `subject`, in English. A plain string rather than the
  // trilingual shape the ticket carries: the other two languages are display-only translations of
  // this one and there is nowhere in ERPNext to put them.
  title?: string
  // No `lang` here. Prose is stored exactly as the author typed it, in English or German — nothing is
  // translated on the way in (see `write-language.ts`), so there is no language for a patch to
  // declare. A patch carrying Chinese is refused rather than rendered.
  description?: string
  direction?: RelayDirection
  requirementRef?: string
  ticketType?: RelayType
  // Re-pickable until intake freezes it onto the JobRun. '' is a real instruction (the author
  // cleared it), not an absent field — see `ticketUpdateToHd`.
  repo?: string
  // The same for the workbench project and its line. All three are locked once the ticket leaves
  // Open (`ticket-routing.ts`).
  project?: string
  line?: string
}

export interface UpdateTicketInput {
  id: string
  // Enforced by every source's `update`: a value that differs from the stored `modified` is refused
  // with 409 (see stale-write.ts). Absent skips the check, for server-side callers.
  modified?: string
  patch: UpdateTicketPatch
}

export interface PostThreadInput {
  id: string
  side: Side
  author: string
  source: 'user' | 'agent'
  lang: Lang
  text: string
}

// UC-S0-1's five parts of a ticket, kept apart rather than folded into the single string
// `RelayService.readBody` returns. This is the relay's own shape: the harness's `TicketMaterial` is
// the agent-context-facing type, and `workflow/adapter` is the seam that translates one into the
// other — the relay must not learn what a station's context contract is, and the harness must not
// learn what an HD Ticket is.
export interface TicketParts {
  title: string
  description: string
  requirements: string
  comments: string[]
  links: string[]
}
