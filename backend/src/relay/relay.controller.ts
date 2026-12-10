import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  StreamableFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common'
import { FilesInterceptor } from '@nestjs/platform-express'
import { AuthService } from '../core/governance/auth.service'
import { isAgentIdentity, type Identity } from '../core/governance/identity'
import { MAX_FILES, MAX_FILE_BYTES, validateAttachments } from './attachment-rules'
import { z } from 'zod'
import { parseBody, queryParam } from '../core/http/zod-validation.pipe'
import { RelayService } from './relay.service'
import { escapeHdText } from './hd-ticket-mapping'
import { GitLabProjectsService } from './gitlab-projects.service'
import type { ClarifyTurn } from '../core/text-clarify/clarify.types'
import { RELAY_DIRECTIONS } from './relay-contract'
import { isInternalTicketId } from './internal/internal-config'
import { TICKET_LINK, type TicketLink } from './ticket-url'
import { ErpnextCredentialRejectedInterceptor } from './erpnext-credential-rejected.interceptor'
import type {
  AttachmentUpload,
  CreateTicketInput,
  PostThreadInput,
  SetAssigneesInput,
  SetStatusInput,
  UpdateTicketInput,
} from './relay-contract'
import { Access } from '../core/governance/access.decorator'

// Both create and update accept `direction` as a plain string off the wire — the compile-time
// `RelayDirection` union buys nothing at runtime. An unrecognized value used to reach ERPNext's
// free-text `custom_direction` field unchecked and surface as a raw 500 from whatever choked on it
// downstream; reject it here instead, at the boundary, with a message that names the problem.
// The empty string is legal: it is "no direction", on create and as a patch that clears it.
function assertValidDirection(direction: unknown): void {
  if (direction !== undefined && !RELAY_DIRECTIONS.includes(direction as never)) {
    throw new BadRequestException(
      `direction must be one of ${RELAY_DIRECTIONS.join(', ')}, got ${JSON.stringify(direction)}`,
    )
  }
}

// `custom_requirement_ref` is an ERPNext Data field. No source in this repo states its length, so this
// is ERPNext's default Data length (140); a longer value used to reach Frappe, fail there and come
// back as a bare 500. Keep in step with REQUIREMENT_REF_MAX in frontend/src/pipeline/ticketDesk.ts.
// Measured as stored: the value reaches ERPNext escaped (`escapeHdText`), so `<`, `>` and `&` take
// four or five characters there.
const REQUIREMENT_REF_MAX = 140
function assertValidRequirementRef(ref: unknown): void {
  const stored = typeof ref === 'string' ? escapeHdText(ref).length : 0
  if (stored > REQUIREMENT_REF_MAX) {
    throw new BadRequestException(
      `requirementRef is too long: ${stored} characters as stored, at most ${REQUIREMENT_REF_MAX} allowed`,
    )
  }
}

// The only four fields this boundary reads off a multer file. `multer` arrives transitively with
// @nestjs/platform-express but `@types/multer` is deliberately not a dependency, and the service
// layer has no business knowing the HTTP layer's file type — so the boundary declares its own
// minimal shape and converts to the transport-free `AttachmentUpload` before calling the service.
interface MultipartFile {
  originalname: string
  size: number
  buffer: Buffer
  mimetype?: string
}

// A multipart body cannot carry nested JSON, so the payload that would have been the request body
// travels as one text field beside the parts — `ticket` on the create route, `message` on the reply.
// Absent or unreadable is a 400 in both cases, unlike the assignees field below: a request that has
// lost the thing it was asking for is not a request. This is the one place a shape is hand-parsed
// rather than bound by Nest.
function parseJsonField<T>(field: string, raw: string | undefined): T {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new BadRequestException(`multipart field \`${field}\` (JSON) is required`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new BadRequestException(`multipart field \`${field}\` is not valid JSON`)
  }
  // Valid JSON is not yet the object the service reads fields off: `null`, `[]` or `"x"` would reach
  // it and fail there as a TypeError (500) instead of here as a 400.
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BadRequestException(`multipart field \`${field}\` must be a JSON object`)
  }
  return parsed as T
}

// The service reads `input.title.en` before anything else, and no ValidationPipe binds this shape, so
// a body without a title object would surface as a TypeError (500). Shared by both create doors.
function assertCreateTicketInput(input: unknown): asserts input is CreateTicketInput {
  const title = (input as { title?: unknown } | null)?.title
  if (
    input === null ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    title === null ||
    typeof title !== 'object'
  ) {
    throw new BadRequestException('body must be a CreateTicketInput object with a title')
  }
}

// One upload policy for both attachment routes (ticket and reply): multer's own limits mirror
// attachment-rules.ts, so a file over the size cap is never buffered at all.
const AttachmentUploads = FilesInterceptor('files', MAX_FILES, {
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES },
  // Browsers send part filenames as raw UTF-8; multer's latin1 default mangles them.
  defParamCharset: 'utf8',
})

// An agent principal may change no internal ticket's fields, status or assignees through this door;
// reading and commenting stay open (the MCP relay connector's rule for ERPNext). Here, not in the
// service: the pipeline's own status write-back reaches RelayService with whatever identity moved
// the run, an agent's included, and must keep working.
function refuseAgentOnInternal(identity: Identity, id: string): Identity {
  if (isAgentIdentity(identity) && isInternalTicketId(id)) {
    throw new ForbiddenException(
      `An agent identity may not change internal ticket ${id}; comment on it instead`,
    )
  }
  return identity
}

// The picked assignees travel as their own multipart text field holding a JSON array — not inside
// `ticket`, because assignment is not a column on the ticket but a separate ERPNext mechanism applied
// after the insert. Unlike `ticket`, an unreadable value is not a 400: assignment is optional, so junk
// here means "nobody" rather than taking down a ticket the user did write.
function parseAssignees(raw: string | undefined): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

// Check the picked files against the attachment policy, then hand them on in the transport-free
// shape the service takes. Shared by both upload routes: a comment's attachments are not a second
// policy, so there is one place that decides and one place that converts.
//
// The policy is checked here rather than in the service because a rejected file must not leave a
// half-built ticket or comment behind — the 400 carries the full problem list, and nothing has been
// written by the time it is thrown. The frontend enforces the same limits, but a client check is
// advice and this is the boundary.
function toUploads(files: MultipartFile[] | undefined): AttachmentUpload[] {
  const uploads = files ?? []
  const problems = validateAttachments(
    uploads.map((f) => ({ fileName: f.originalname, size: f.size })),
  )
  if (problems.length > 0) {
    throw new BadRequestException({ message: 'Attachments rejected', problems })
  }
  return uploads.map((f) => ({
    fileName: f.originalname,
    size: f.size,
    content: f.buffer,
    contentType: f.mimetype,
  }))
}

// Build the Content-Disposition for an attachment download.
//
// Always `attachment`, never `inline`: an attachment is arbitrary bytes uploaded by the other side, and
// serving one inline from our own origin would let an HTML or SVG upload execute as script on it. The UI
// needs no inline anyway — the download requires a bearer header, so the browser fetches the bytes and
// renders an image thumbnail from a blob URL.
//
// The file name is ERPNext data reaching a response header, i.e. untrusted text: a quote or a CRLF in it
// would terminate the header value and inject headers of the uploader's choosing. The quoted form is
// therefore reduced to safe ASCII, and the real name is carried in the RFC 5987 `filename*` parameter,
// which is percent-encoded and so cannot contain a delimiter. `encodeURIComponent` leaves `'()*`
// alone, and none of them is an RFC 5987 attr-char (`'` is the parameter's own delimiter), so those
// are encoded on top.
function attachmentDisposition(fileName: string): string {
  const safeAscii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (c) => `%${c.codePointAt(0)!.toString(16).toUpperCase()}`,
  )
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encoded}`
}

// The /api/relay BFF front door (Stage 1). Authenticates each call (deny-by-default); owner is the
// resolved principal. Mirrors the frontend RelayService contract: tickets list/get, meta, create,
// status, thread.
// Paging query of GET tickets: all optional; a bad value is a 400, not silently the whole table.
// Which ticket source a read without a ticket id (or a create) addresses. Absent = ERPNext, anything
// but a known source is a 400. Routes with `:id` take no source: the id decides.
const TICKET_SOURCE = z.enum(['erpnext', 'jira', 'internal']).default('erpnext')
const sourceQuery = queryParam('source', TICKET_SOURCE)

const listQuerySchema = z.object({
  source: TICKET_SOURCE,
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  open: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => v === 'true' || v === '1'),
})

// Every route answers a refused ERPNext credential as a coded 400 rather than a 500 (see the
// interceptor for why it is not passed on as a 401).
@Controller('relay')
@UseInterceptors(ErpnextCredentialRejectedInterceptor)
export class RelayController {
  constructor(
    private readonly auth: AuthService,
    private readonly relay: RelayService,
    // The repository picker's feed. Its own collaborator rather than another RelayService method:
    // it reads GitLab on the deployment's token, and RelayService is the ERPNext-per-user seam.
    private readonly repoSearch: GitLabProjectsService,
    // Where a ticket opens in its own tracker (`trackerUrl` over this deployment's bases).
    @Optional() @Inject(TICKET_LINK) private readonly ticketLink: TicketLink = () => null,
  ) {}

  private identify(authorization?: string): Identity {
    return this.auth.authenticate(AuthService.bearer(authorization))
  }

  @Get('tickets')
  // Paging is opt-in: ?limit=&offset= page the list (newest first), ?open=true drops Done/Cancelled.
  // No params = the whole table, as before.
  list(@Headers('authorization') authorization?: string, @Query() query: unknown = {}) {
    const identity = this.identify(authorization)
    const { limit, offset, open, source } = parseBody(listQuerySchema, query)
    return this.relay.list(identity, { limit, offset, open, source })
  }

  // The ticket sources this deployment has configured, for the page's source filter and selector.
  @Get('sources')
  sources(@Headers('authorization') authorization?: string) {
    this.identify(authorization)
    return this.relay.sources()
  }

  // The ERPNext identity (an email) tied to the acting user's own configured ERPNext credential —
  // the frontend caches this once per session and uses it for the Edit/Cancel/Reopen creator guards
  // (never the app login username; see lifecycle.ts).
  // Wrapped in an object rather than returned bare: Express sends a handler's `string` as
  // `text/html` with an unquoted body, which is not JSON, so the browser client's `res.json()`
  // throws and the identity is lost. Every other route here returns an object and is serialized as
  // JSON; this one has to look the same. Pinned by relay-whoami.e2e.spec.ts.
  @Get('whoami')
  async whoami(
    @Headers('authorization') authorization?: string,
    @Query('source') source?: unknown,
  ) {
    const identity = this.identify(authorization)
    return { email: await this.relay.whoAmI(identity, parseBody(sourceQuery, source)) }
  }

  @Get('tickets/:id')
  get(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    return this.relay.get(this.identify(authorization), id)
  }

  // The ticket in the tracker that holds it (ERPNext's desk, Jira's browse page), for a page that
  // offers to open it there. `url` is null when there is no such page: an internal ticket, or a
  // tracker whose base this deployment does not configure. Built from the id alone, without reading
  // the ticket, so it costs no tracker round trip.
  @Get('tickets/:id/link')
  link(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    this.identify(authorization)
    return { url: this.ticketLink(id) }
  }

  // Download one attachment. Ticket attachments are stored private in ERPNext, so they can only be read
  // with the acting user's ERPNext credential — which stays on this side. This proxy is therefore the
  // only route to the bytes: the browser is never handed an ERPNext URL or an API key. The ticket id in
  // the path is not decoration — the service checks the file is actually attached to it (see
  // RelayService.readAttachment).
  @Get('tickets/:id/attachments/:name')
  attachment(
    @Param('id') id: string,
    @Param('name') name: string,
    @Headers('authorization') authorization?: string,
  ): Promise<StreamableFile> {
    const identity = this.identify(authorization)
    return this.relay.readAttachment(identity, id, name).then(
      (file) =>
        new StreamableFile(file.content, {
          type: file.contentType ?? 'application/octet-stream',
          disposition: attachmentDisposition(file.fileName),
          length: file.content.byteLength,
        }),
    )
  }

  @Access('authenticated')
  @Post('tickets')
  create(@Body() body: CreateTicketInput, @Headers('authorization') authorization?: string) {
    assertCreateTicketInput(body)
    parseBody(sourceQuery, body.source)
    assertValidDirection(body.direction)
    assertValidRequirementRef(body.requirementRef)
    return this.relay.create(this.identify(authorization), body)
  }

  // Create a ticket and attach its files in one request. Two rules are load-bearing here:
  //
  // 1. **The attachment policy is checked before the ticket is created.** A rejected file must not
  //    leave a half-built ticket behind, so `validateAttachments` runs in the handler and answers 400
  //    with the full problem list — the frontend enforces the same limits, but a client check is
  //    advice, and this is the boundary.
  // 2. **multer's own limits mirror the policy**, so a file over the size cap is never buffered at
  //    all. A hand-crafted request that also exceeds the *count* is aborted by multer rather than
  //    reaching rule 1, which surfaces as a generic error instead of the friendly problem list —
  //    acceptable for a request no first-party client can produce, and the reason the count rule is
  //    still enforced here (it stays correct if this interceptor config ever loosens).
  // 3. **Authentication is decided by a guard, not by the handler.** Guards run before interceptors,
  //    so an anonymous caller is turned away before multer reads a single part — see AuthGuard (the global APP_GUARD).
  @Access('authenticated')
  @Post('tickets/with-attachments')
  @UseInterceptors(AttachmentUploads)
  createWithAttachments(
    @UploadedFiles() files: MultipartFile[] | undefined,
    @Body('ticket') ticket?: string,
    @Body('assignees') assignees?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.identify(authorization)
    const input = parseJsonField<CreateTicketInput>('ticket', ticket)
    assertCreateTicketInput(input)
    parseBody(sourceQuery, input.source)
    // The same direction check as the JSON create route: this second create door must not reopen
    // the free-text `custom_direction` hole that check closes.
    assertValidDirection(input.direction)
    assertValidRequirementRef(input.requirementRef)
    return this.relay.createWithAttachments(
      identity,
      input,
      toUploads(files),
      parseAssignees(assignees),
    )
  }

  // The assignable people, for the create dialog's picker. A search rather than a list: it is ERPNext's
  // own `HD Agent` roster, queried under the acting user's credential, so how many there are and who
  // may see them is ERPNext's business. No query means the first page — what the picker shows when it
  // opens, before anything is typed.
  @Get('agents')
  agents(
    @Query('q') q?: string,
    @Headers('authorization') authorization?: string,
    @Query('source') source?: unknown,
  ) {
    const identity = this.identify(authorization)
    return this.relay.searchAgents(identity, q ?? '', parseBody(sourceQuery, source))
  }

  // The GitLab projects the ticket's `repo` field can name, for the create dialog's picker. A search
  // rather than a list: a group has more projects than a dropdown should hold, and the sweep needs
  // the exact `path_with_namespace` — which is why the value the picker stores is a path and not a
  // display name. No query means the first page, what the picker shows before anything is typed.
  @Get('repos')
  repos(@Query('q') q?: string, @Headers('authorization') authorization?: string) {
    // Authenticate first: a rejected caller must not reach GitLab at all.
    this.identify(authorization)
    return this.repoSearch.search(q ?? '')
  }

  // The workbench projects the create dialog's project picker offers (design record 2026-11-04,
  // §5.1): the active projects with intake on, each with its version lines. Names and lines only,
  // nothing an authenticated user may not see on the ticket desk anyway.
  @Get('projects')
  projects(@Headers('authorization') authorization?: string) {
    this.identify(authorization)
    return this.relay.ticketProjects()
  }

  // The configured ticket sources whose tickets can carry a workbench project, so the form offers
  // the project picker only for them (a Jira deployment without JIRA_FIELD_PROJECT cannot).
  @Get('project-sources')
  projectSources(@Headers('authorization') authorization?: string) {
    this.identify(authorization)
    return this.relay.projectSources()
  }

  // AI form-fill for the create dialog: proposes field values from a brief; never creates anything.
  @Access('authenticated')
  @Post('suggest')
  suggest(@Body() body: { brief?: string }, @Headers('authorization') authorization?: string) {
    return this.relay.suggest(this.identify(authorization), body?.brief ?? '')
  }

  // AI form-fill's clarifying-question round: given transcript (must start with a non-empty draft
  // turn), either asks one more question or returns a clarified version + consistency check. Never
  // creates or modifies a ticket.
  @Access('authenticated')
  @Post('suggest/clarify/round')
  clarifyRound(
    @Body() body: { transcript?: ClarifyTurn[]; forceFinish?: boolean },
    @Headers('authorization') authorization?: string,
  ) {
    const transcript = body?.transcript ?? []
    if (transcript.length === 0 || transcript[0]?.role !== 'draft' || !transcript[0].text.trim()) {
      throw new BadRequestException('transcript must start with a non-empty draft turn')
    }
    return this.relay.clarifyRound(this.identify(authorization), transcript, body?.forceFinish)
  }

  @Access(
    'service-checked',
    'agents are refused on internal tickets in the handler (refuseAgentOnInternal)',
  )
  @Patch('tickets/:id')
  update(
    @Param('id') id: string,
    @Body() body: UpdateTicketInput,
    @Headers('authorization') authorization?: string,
  ) {
    // `patch` is required by the type but nothing enforced that at runtime: a caller that put its
    // fields at the top level instead of under `patch` used to hit `input.patch ?? {}` in the
    // service, silently degrade to the "empty patch" no-op read, and report success having changed
    // nothing. Reject the malformed shape here instead of swallowing it.
    if (body?.patch === undefined || body.patch === null || typeof body.patch !== 'object') {
      throw new BadRequestException('body.patch must be an object (see UpdateTicketPatch)')
    }
    assertValidDirection(body.patch.direction)
    assertValidRequirementRef(body.patch.requirementRef)
    // Stage 2A maps only the description; an unsupported/empty patch degrades to a read so the UI
    // stays consistent. (2B maps title/direction/type to custom fields.)
    return this.relay.update(refuseAgentOnInternal(this.identify(authorization), id), {
      ...body,
      id,
    })
  }

  // No `POST /tickets/:id/transition` here any more. ERPNext runs no state machine — `status` is a
  // plain Link to `HD Ticket Status` — so the client sets a status by name through the route below,
  // and the action-verb machine that fed this one is gone from the frontend. `RelayService.transition`
  // survives because the workflow engine still drives tickets by curated action (see
  // workflow/adapter/erpnext-hd-ticket.adapter.ts); it just no longer has an HTTP door of its own.

  // ERPNext's own status vocabulary. Served as data rather than baked into the client so that adding
  // a status stays an ERPNext-side act.
  @Get('statuses')
  statuses(@Headers('authorization') authorization?: string, @Query('source') source?: unknown) {
    const identity = this.identify(authorization)
    return this.relay.listStatusOptions(identity, parseBody(sourceQuery, source))
  }

  // ERPNext's own ticket-type vocabulary, served for the same reason as the statuses: the type is a
  // Link to `HD Ticket Type`, so adding one is an ERPNext-side act rather than a release here.
  @Get('ticket-types')
  ticketTypes(@Headers('authorization') authorization?: string, @Query('source') source?: unknown) {
    const identity = this.identify(authorization)
    return this.relay.listTicketTypeOptions(identity, parseBody(sourceQuery, source))
  }

  // A ticket's prose in one language, for reading. A POST rather than a GET because it is an egress
  // to the model on the caller's behalf — audited like every other one — and because the answer is
  // derived rather than a resource sitting at a URL. Nothing it returns is stored on the ticket.
  @Access('authenticated')
  @Post('tickets/:id/translate')
  translate(
    @Param('id') id: string,
    @Body() body: { lang?: string },
    @Headers('authorization') authorization?: string,
  ) {
    return this.relay.translateTicket(this.identify(authorization), id, body?.lang ?? 'en')
  }

  // Translate the drafts an author is still typing into the language they have to be stored in. Not
  // under `tickets/:id`: this serves the create dialog too, where there is no ticket yet, and it
  // touches no ticket in either case — what comes back goes into the author's own boxes for them to
  // review. Keyed by field so the create dialog can render a title and an explanation in one call.
  @Access('authenticated')
  @Post('drafts/translate')
  translateDraft(
    @Body() body: { texts?: Record<string, string>; lang?: string },
    @Headers('authorization') authorization?: string,
  ) {
    return this.relay.translateDraft(
      this.identify(authorization),
      body?.texts ?? {},
      body?.lang ?? 'en',
    )
  }

  // What this ticket is asking for, pulled out of its description by the model.
  //
  // POST rather than GET for the same reason `translate` is: it spends a model call on the caller's
  // behalf — audited like every other one — and the answer is derived rather than a resource sitting
  // at a URL. Nothing it returns is stored, on the ticket or anywhere else.
  //
  // `lang` is the language the reader is looking at, not the description's. It defaults to English
  // because that is what the app falls back to when nobody has picked one.
  @Access('authenticated')
  @Post('tickets/:id/digest')
  digest(
    @Param('id') id: string,
    @Body() body: { lang?: string },
    @Headers('authorization') authorization?: string,
  ) {
    return this.relay.digestTicket(this.identify(authorization), id, body?.lang ?? 'en')
  }

  // Set a status by name. The path id wins over any id in the body, as everywhere else here.
  @Access(
    'service-checked',
    'agents are refused on internal tickets in the handler (refuseAgentOnInternal)',
  )
  @Post('tickets/:id/status')
  setStatus(
    @Param('id') id: string,
    @Body() body: SetStatusInput,
    @Headers('authorization') authorization?: string,
  ) {
    return this.relay.setStatus(refuseAgentOnInternal(this.identify(authorization), id), {
      ...body,
      id,
    })
  }

  // Replace a ticket's assignment with exactly the people named. The body carries the whole intended
  // roster rather than a delta — an empty list means "assigned to nobody", which is how a ticket is
  // unassigned, so it must not be short-circuited as an empty request.
  @Access(
    'service-checked',
    'agents are refused on internal tickets in the handler (refuseAgentOnInternal)',
  )
  @Post('tickets/:id/assignees')
  setAssignees(
    @Param('id') id: string,
    @Body() body: SetAssigneesInput,
    @Headers('authorization') authorization?: string,
  ) {
    return this.relay.setAssignees(refuseAgentOnInternal(this.identify(authorization), id), {
      ...body,
      id,
    })
  }

  @Access('authenticated')
  @Post('tickets/:id/thread')
  thread(
    @Param('id') id: string,
    @Body() body: PostThreadInput,
    @Headers('authorization') authorization?: string,
  ) {
    return this.relay.postThread(this.identify(authorization), { ...body, id })
  }

  // Replying with files. The same multipart shape the create route uses, and for the same reason: a
  // browser cannot carry bytes and JSON in one JSON body, so the message travels as a text field
  // beside the parts. The ticket id comes from the path, not the body — the URL already names it, and
  // two sources for one id is a mismatch waiting to happen.
  //
  // The attachment limits are the ticket's: same per-file ceiling, same count, same blocked types.
  // Comments are not a second policy — see attachment-rules.ts.
  @Access('authenticated')
  @Post('tickets/:id/thread/with-attachments')
  @UseInterceptors(AttachmentUploads)
  threadWithAttachments(
    @Param('id') id: string,
    @UploadedFiles() files: MultipartFile[] | undefined,
    @Body('message') message?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.identify(authorization)
    const input = parseJsonField<Omit<PostThreadInput, 'id'>>('message', message)
    return this.relay.postThread(identity, { ...input, id }, toUploads(files))
  }
}
