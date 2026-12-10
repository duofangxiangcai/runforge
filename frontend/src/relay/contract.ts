// The DE↔CN relay contract every front-end consumer codes against (DESIGN-0008). The relay's real
// backend is **Frappe** (the `DE-CN Collaboration` DocType + Workflow) reached through the existing
// native ERPNext connector (DESIGN-0014-B) — never our TS. So this contract mirrors the *DocType
// shape*, not a bespoke service: the demo binds an in-session **mock provider**, the real path binds a
// **fetch provider** to a governed `/api/relay` BFF. Same interface, swap by config. Nothing here
// branches on a source or a transport — that is what keeps the front end a thin, data-driven consumer.

export type Side = 'DE' | 'CN'

// Which way the work is being handed (DESIGN-0008 §DocType `direction`).
export type RelayDirection = 'DE→CN' | 'CN→DE'

// The collaboration item kind (`ticket_type`), a Link to ERPNext's own `HD Ticket Type` doctype —
// so the vocabulary is ERPNext's, not this build's, and a plain string is the honest type for it. It
// is deliberately looser than `RelayStatus` below: statuses arrive through a mapper that coerces
// them into the union, types now travel verbatim in both directions, so a union here would reject
// every type somebody adds in ERPNext.
export type RelayType = string

// Which tracker holds a ticket. Mirrors the backend's `TicketSource`; the id decides it on every
// per-ticket route, so only list/create and the vocabulary reads name one.
// `internal` is the workbench's own engine (ids AIWB-<n>); it needs no credential.
export type TicketSource = 'erpnext' | 'jira' | 'internal'
// The four this build ships labels for. A fallback for the create form when the live vocabulary
// cannot be read (no ERPNext credential, say) — never a filter over what ERPNext returns.
export const RELAY_TYPES: RelayType[] = ['Feature', 'Bug', 'Question', 'Spec']

// The statuses this build has names and colours for. Not a state machine: every status is reachable
// from every other one. The union is closed on the wire, though: ERPNext owns the vocabulary
// (`HD Ticket Status`), and the backend's mapper (`hdStatusToRelay`) coerces a name this union never
// listed to `Open`, so a value outside it never reaches the client as a `RelayStatus`. Filters that
// take ERPNext's own names (the ticket desk's status filter, `SetStatusInput.status`) are plain
// strings for that reason. `Cancelled` is a soft terminal — there is **no delete**.
export type RelayStatus = 'Open' | 'Accepted' | 'In Dev' | 'In Review' | 'Done' | 'Cancelled'

export type Lang = 'de' | 'en' | 'zh'
export const LANGS: Lang[] = ['de', 'en', 'zh']

// The languages a ticket can be *stored* in. Chinese is missing on purpose: it is a reading language
// here, rendered on demand and never written back, so an author who thinks in Chinese translates their
// draft into one of these before submitting it. The server enforces the same rule — see the backend's
// write-language.ts — because a client-side check is advice.
export type WriteLang = 'de' | 'en'
export const WRITE_LANGS: WriteLang[] = ['en', 'de']

// Trilingual title (DESIGN-0008 §Goals) so either side reads it natively.
export type TrilingualTitle = Record<Lang, string>

// One clarification-thread message. `source` distinguishes a human reply from an agent write-back
// (DESIGN-0008 §thread; agent messages must be visibly distinct — REQ-0016).
export interface ThreadMessage {
  side: Side
  author: string
  source: 'user' | 'agent'
  lang: Lang
  text: string
  at: string // ISO timestamp
}

// Something a person wrote on the ticket (an ERPNext HD Ticket Comment). Mirrors the backend's
// `TicketComment`.
//
// `at` is ERPNext's naive site-local 'YYYY-MM-DD HH:MM:SS' string, not an ISO instant — treat it as a
// label, not as something to do arithmetic on.
export interface TicketComment {
  id: string
  author: string
  authorName: string
  // The body as readable text. ERPNext stores rich text written by whoever can comment on the ticket;
  // the backend flattens it at the boundary so no markup ever reaches this app. Render it as text —
  // block boundaries survive as newlines.
  text: string
  at: string
  pinned: boolean
  // Files posted with this comment. They hang off the comment, not the ticket, so they are a different
  // set from `RelayTicket.attachments` — but they download through the same authenticated proxy.
  attachments: Attachment[]
}

// Something that happened to the ticket (an ERPNext HD Ticket Activity).
export interface TicketActivity {
  id: string
  actor: string
  actorName: string
  // Helpdesk's pre-rendered English sentence, e.g. "set status to Replied". Shown verbatim: there is
  // no structured (field, from, to) behind it to translate from.
  action: string
  at: string
  // One of our unattended robots, not a person. Badged rather than hidden — a status that changed by
  // itself is the thing a reader most needs explained.
  bySystem: boolean
}

// A linked merge request (DESIGN-0008 §linked_mrs) — the evidence the loop-closure gate checks.
export interface LinkedMr {
  url: string
  iid: string
  merged: boolean
  at: string
}

// One file attached to a ticket. Deliberately carries no ERPNext URL: attachments are stored private,
// so reading one needs the acting user's ERPNext credential, which never leaves the server — the
// browser fetches through our own proxy keyed by `name` (the Frappe File docname). `isImage` is a
// display decision made server-side (and excludes SVG, which is scriptable XML).
export interface Attachment {
  name: string
  fileName: string
  size: number
  isImage: boolean
  at: string
}

// The full relay shape (DESIGN-0008 §DocType `DE-CN Collaboration`). `modified` is Frappe's native
// optimistic-concurrency marker (REQ-0024) carried through so a stale save can be rejected.
export interface RelayTicket {
  id: string // DECN-#### (ERPNext), <KEY>-# (Jira) or AIWB-# (internal)
  source: TicketSource
  title: TrilingualTitle
  // "Detailed Explanation" — ERPNext stores rich-text HTML; render as text, never as raw HTML.
  description: string
  direction: RelayDirection
  ticketType: RelayType
  status: RelayStatus
  // The workflow's stage (ticketProjection: Specifying, Planning, …) when the source keeps it apart
  // from `status` (internal tracker, ERPNext); absent otherwise (Jira maps it onto its own workflow).
  flowStatus?: string
  creator: string
  requirementRef: string
  // The GitLab project this ticket's work lands in (`group/project`), '' when nobody picked one.
  // It is the only thing that routes a ticket to a repository: empty means the automation never
  // picks the ticket up.
  repo: string
  // The workbench project this ticket's work belongs to (its key) and the project's version line, ''
  // when none (design record 2026-11-04, §5.1). A ticket names a project or a repository, never both.
  // Optional in this mirror: an older backend omits them, and a missing one reads as ''.
  project?: string
  line?: string
  attachedDiagram: string
  // Files uploaded with the ticket. Distinct from `attachedDiagram`, which references an in-app
  // diagram rather than uploaded bytes.
  attachments: Attachment[]
  // Who the ticket is assigned to, as ERPNext user ids (emails): the developers working on it. This
  // is ERPNext's own assignment (`_assign`/ToDo), the one answer to "whose is this".
  assignees: string[]
  thread: ThreadMessage[]
  // Two lists rather than one merged feed: the panel shows them in separate tabs, because "what people
  // said" and "what the system recorded" are read for different reasons. Both oldest-first, and both
  // filled on the detail read only — a list row carries empty lists, not missing ones.
  comments: TicketComment[]
  activity: TicketActivity[]
  linkedMrs: LinkedMr[]
  // The source's own stamp, verbatim: ERPNext's naive site-local time (sent back as the lock token),
  // Jira's and the internal source's naive UTC time. Never compared across sources.
  modified: string
  // The same instant as ISO 8601 UTC, '' when the backend could not read `modified`. The only time
  // that compares across sources, so every merged sort uses it.
  modifiedUtc: string
}

// ---- Write inputs ------------------------------------------------------------------------------

export interface CreateTicketInput {
  // Absent = 'erpnext'.
  source?: TicketSource
  title: TrilingualTitle
  description?: string
  // Not asked for at present; absent = the source's default.
  direction?: RelayDirection
  ticketType: RelayType
  requirementRef?: string
  repo?: string
  // A workbench project key and its line instead of a repository.
  project?: string
  line?: string
  attachedDiagram?: string
}

// A created ticket plus an honest account of any file that did not make it. A Frappe `File` row points
// at an existing document, so the ticket must be created before anything can attach to it — which means
// a late upload failure leaves a real ticket with fewer files than asked for. It is reported, never
// silently dropped, and never rolled back: the ticket (and the text the user wrote) is worth keeping.
export interface CreateWithAttachmentsResult {
  ticket: RelayTicket
  failedAttachments: { fileName: string; reason: string }[]
  // Same honesty for assignment, for the same reason: a ToDo points at a saved document, so assigning
  // can only happen once the ticket is real, and a failure there must not discard it.
  failedAssignees: { user: string; reason: string }[]
}

// One project as the picker offers it. `path` is what gets stored on the ticket and later cloned;
// `name` is only what the dropdown shows.
export interface RepoOption {
  path: string
  name: string
}

export interface RepoSearchResult {
  configured: boolean
  projects: RepoOption[]
}

// One workbench project a ticket can name (`GET /api/relay/projects`): the active projects with
// intake on, each with its version lines, the default line first.
export interface TicketProject {
  key: string
  name: string
  intake: boolean
  lines: { line: string; label: string }[]
}

// One assignable person, in ERPNext's own field names — `frappe.desk.search.search_link`'s output
// shape, passed through rather than renamed, so this contract stays checkable against what ERPNext
// actually answers.
//
// `value` is the agent's docname — in Helpdesk the user's email, and therefore exactly what the
// assignment call expects back. `description` is the human name (the picker shows this one). `label`
// exists only for doctypes with a show-title-field, and for HD Agent it repeats the docname, which is
// why it is not what gets displayed.
export interface AgentOption {
  value: string
  description?: string
  label?: string
}

// A patch over the requirement core (only legal while the lifecycle is unlocked — the provider
// enforces it server-side too). `modified` is sent back for the optimistic-concurrency check.
export interface UpdateTicketInput {
  id: string
  modified: string
  patch: UpdateTicketPatch
}

// `title` is a plain string, not the ticket's trilingual shape: ERPNext holds exactly one title
// (`subject`, in English) and the other two languages are display-only translations of it, generated
// on read and never stored. Sending three would be offering the server something it cannot keep.
export interface UpdateTicketPatch extends Partial<
  Pick<
    RelayTicket,
    'direction' | 'ticketType' | 'requirementRef' | 'description' | 'repo' | 'project' | 'line'
  >
> {
  title?: string
  // No `lang` here. Prose is stored exactly as the author typed it, in English or German — nothing is
  // translated on the way in, so there is no language for a patch to declare. A patch carrying
  // Chinese is refused by the server; the panel does not offer the edit in the first place.
}

// A posted comment's ticket, plus an honest account of any file that did not make it.
export interface PostThreadResult {
  ticket: RelayTicket
  failedAttachments: { fileName: string; reason: string }[]
}

// One entry of ERPNext's own status vocabulary (an `HD Ticket Status` record), served by the BFF
// rather than declared here. `category` is Helpdesk's fixed three-way SLA classification — `Open`
// (clock runs), `Paused` (clock held), `Resolved` (clock stopped); it is the only machine-readable
// part of a status, the name being a label the UI translates when it can and shows verbatim when it
// cannot.
export interface RelayStatusOption {
  name: string
  category: string
}

// What the model made of a ticket's description: one sentence saying what the ticket is for, then the
// concrete things it asks for. Derived on request and stored nowhere — not in ERPNext, not in this
// app — so it can never disagree with the description it came from.
//
// Both fields empty means "nothing to digest", not "it failed": a ticket with a blank description has
// nothing to say, and the panel renders that rather than an error.
export interface TicketDigest {
  headline: string
  todos: string[]
}

// A ticket's prose rendered in one language, for reading only. Never stored on the ticket and never
// what an edit is made from: an edit goes to the text ERPNext holds, because a machine rendering has
// nowhere to be saved and no way of telling which words the author would have chosen.
//
// Comments are keyed by id rather than listed, so each one is matched to the comment the caller
// already holds instead of trusting two lists to stay in the same order.
export interface TicketTranslation {
  // The language asked for: `translateTicket(id, lang)` is the only producer.
  lang: Lang
  title: string
  description: string
  comments: Record<string, string>
}

// One entry of ERPNext's ticket-type vocabulary (an `HD Ticket Type` record). Just the name — the
// doctype's other fields say nothing a picker needs, and the disabled ones never reach the client
// (ERPNext's own `ticket_type` link filters them out too, so offering one would offer a choice that
// cannot be saved).
export interface RelayTicketTypeOption {
  name: string
}

// Setting a status by name. ERPNext has no state machine, so there is no action verb to encode: the
// target status is the whole instruction.
export interface SetStatusInput {
  id: string
  status: string
}

// The whole intended assignment roster, not a delta. Frappe offers no "set" call, so somebody has to
// diff against the current one — that happens server-side, where the current roster already is. An
// empty list means "assigned to nobody" and is the only way to unassign.
export interface SetAssigneesInput {
  id: string
  assignees: string[]
}

export interface PostThreadInput {
  id: string
  side: Side
  author: string
  source: 'user' | 'agent'
  lang: Lang
  text: string
}

// AI form-fill proposal (DESIGN-0008 §AI form-fill): partial field values the dialog merges in.
// The assistant only FILLS — a human reviews and submits.
export type Suggestion = Partial<
  Pick<CreateTicketInput, 'title' | 'direction' | 'ticketType' | 'description'>
>

// A clarify-round transcript turn (mirrors backend/src/core/text-clarify/clarify.types.ts). The dialog
// holds this locally — no store state, no persistence (ClarifyService itself is stateless).
export type ClarifyTurn =
  | { role: 'draft'; text: string }
  | { role: 'question'; text: string }
  | { role: 'answer'; text: string }

export type ClarifyRoundResult =
  | { phase: 'question'; question: string }
  | {
      phase: 'done'
      clarifiedText: string
      // null = not verified (protocol parse failed) — never the same as "verified, no issues found"
      consistencyCheck: { reconstructedIntent: string; differences: string[] } | null
    }

// The one retrieval+write contract. Every write returns the updated ticket so the store stays in
// sync without a re-fetch. A guarded write that the state machine refuses rejects with an Error
// (the connector / Frappe Workflow would do the same) — the UI turns it into a clean message.
export interface ListTicketsOptions {
  limit?: number
  offset?: number
  open?: boolean
}

export interface RelayService {
  // `limit`/`offset`/`open` are the BFF's opt-in paging and open-only filter; no options = every ticket.
  list(opts?: ListTicketsOptions & { source?: TicketSource }): Promise<RelayTicket[]>
  // The trackers this deployment has configured, in display order.
  listSources(): Promise<TicketSource[]>
  get(id: string): Promise<RelayTicket>
  create(input: CreateTicketInput): Promise<RelayTicket>
  // Create a ticket together with its files. Separate from `create` because the transport differs
  // (multipart, since files are bytes) and so does the answer: some files may fail after the ticket is
  // already real. Callers with nothing to attach keep using `create`.
  createWithAttachments(
    input: CreateTicketInput,
    files: File[],
    assignees: string[],
  ): Promise<CreateWithAttachmentsResult>
  // The assignable people, searched rather than listed: it is ERPNext's `HD Agent` roster, queried
  // under the caller's own credential, so ERPNext decides who is visible and how a query matches. An
  // empty query asks for the first page — what the picker shows before anything is typed.
  searchAgents(q: string, source?: TicketSource): Promise<AgentOption[]>
  // The GitLab projects the ticket's `repo` field can name, searched as the user types. `configured`
  // false means this deployment has no GitLab credential — the form then falls back to a plain text
  // box instead of showing an empty dropdown that reads as "there are no projects".
  searchRepos(q: string): Promise<RepoSearchResult>
  // The workbench projects a ticket can name instead of a repository: this deployment's active
  // projects with intake on. Empty when there are none, which leaves the form a repository picker.
  listProjects(): Promise<TicketProject[]>
  // The configured sources whose tickets can carry a workbench project (a Jira deployment without
  // JIRA_FIELD_PROJECT cannot): the form offers the project picker for these alone.
  listProjectSources(): Promise<TicketSource[]>
  // Fetch one attachment's bytes. Attachments are private in ERPNext and the download is authenticated
  // with a bearer header, so a plain `<img src>` or link cannot reach them — the caller gets a Blob and
  // makes an object URL out of it.
  downloadAttachment(ticketId: string, name: string): Promise<Blob>
  update(input: UpdateTicketInput): Promise<RelayTicket>
  // ERPNext's status vocabulary, so the UI never carries its own copy of it.
  listStatuses(source?: TicketSource): Promise<RelayStatusOption[]>
  // Same arrangement for the ticket types: `ticket_type` is a Link to `HD Ticket Type`, so the list
  // of them is ERPNext's, and adding one there is enough to make it pickable here.
  listTicketTypes(source?: TicketSource): Promise<RelayTicketTypeOption[]>
  // The ticket's prose in one language, for reading. One call for the whole ticket rather than one
  // per field: a busy ticket would otherwise cost a model round trip per paragraph.
  translateTicket(id: string, lang: Lang): Promise<TicketTranslation>
  // What the ticket is asking for, pulled out of its description. `lang` is the language the reader
  // is looking at, not the description's. Recomputed per call — there is no cache to go stale.
  digestTicket(id: string, lang: Lang): Promise<TicketDigest>
  // Turn the drafts an author is still typing into a language a ticket can be stored in. Not tied to a
  // ticket: the create dialog uses it before one exists. Keyed by field and sent together, so a title
  // and its explanation come back worded alike. What comes back goes into the author's own boxes for
  // them to read and edit — it is never submitted on its own.
  translateDraft(texts: Record<string, string>, lang: WriteLang): Promise<Record<string, string>>
  // Move a ticket to a named status. Unguarded by design: ERPNext validates the name and nothing else.
  setStatus(input: SetStatusInput): Promise<RelayTicket>
  // Replace a ticket's assignment with exactly these people. Empty unassigns everyone.
  setAssignees(input: SetAssigneesInput): Promise<RelayTicket>
  // Post a comment, optionally with files. The files hang off the comment rather than the ticket, so
  // "this file came with that message" stays true. Answers the ticket plus whichever files did not
  // land: the comment is already posted by then, and losing the text to a failed upload would be the
  // worse trade.
  postThread(input: PostThreadInput, files?: File[]): Promise<PostThreadResult>
  // Real-AI form fill via the BFF; the mock realizes it with the offline heuristic.
  suggest(brief: string): Promise<Suggestion>
  // Multi-round clarify for the create dialog: asks a clarifying question when the brief is too
  // vague, or returns a clarified version + consistency check once satisfied.
  clarifyRound(transcript: ClarifyTurn[], forceFinish?: boolean): Promise<ClarifyRoundResult>
  // The signed-in user's ERPNext identity (an email) — resolved via their own configured ERPNext
  // credential. Used for the Edit/Cancel/Reopen creator guards (never the app login username; see
  // lifecycle.ts). Rejects if no ERPNext credential is configured — the caller should fail open
  // (skip caching it) rather than surface an error for what is a background enhancement.
  whoAmI(source?: TicketSource): Promise<string>
  // Where the ticket opens in the tracker that holds it (ERPNext's desk, Jira's browse page), built
  // server-side from the deployment's bases. Null when there is no such page: an internal ticket,
  // whose tracker is the Workbench itself, or a tracker this deployment configures no base for.
  ticketLink(id: string): Promise<string | null>
}
