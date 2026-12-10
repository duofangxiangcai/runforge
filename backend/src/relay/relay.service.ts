import {
  BadRequestException,
  GatewayTimeoutException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common'
import { FrappeTimeoutError, isFrappeNotFound, type FrappeDoc } from '../core/connectors/frappe'
import { ClarifyService } from '../core/text-clarify/clarify.service'
import type { ClarifyRoundResult, ClarifyTurn } from '../core/text-clarify/clarify.types'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import { TextGenerationService } from '../core/textgen/textgen.service'
import { FormSuggestionService, type FormSuggestion } from './form-suggestion.service'
import { FrappeClientFactory } from './frappe-client.factory'
import { attributed, erpnextIdentityOf, principalOf, raisedBy } from './shared-erpnext-identity'
import { RELAY_TICKET_CLARIFY_CONTEXT } from './relay-clarify-context'
import {
  actionToHdStatus,
  hdTicketToParts,
  hdTicketToTicket,
  ticketCreateToHd,
  activitiesToComments,
  htmlToText,
  ticketUpdateToHd,
  scalarText,
  todosToAssignees,
  unescapeHdText,
} from './hd-ticket-mapping'
import { DescriptionDigestService } from './description-digest.service'
import { TextTranslationService } from './text-translation.service'
import { renderTicketBody } from './ticket-body'
import { TitleTranslationService } from './title-translation.service'
import { assertWritableProse } from './write-language'
import { JiraRelayService } from './jira/jira-relay.service'
import { InternalRelayService } from './internal/internal-relay.service'
import { isInternalTicketId } from './internal/internal-config'
import type { SourceService, TicketProse } from './ticket-source'
import { pinnedIfLive } from '../core/settings/reloadable'
import {
  FRAPPE_FILE,
  FRAPPE_TODO,
  HD_AGENT,
  HD_COMMENT,
  HD_TICKET,
  HD_TICKET_STATUS,
  HD_TICKET_TYPE,
} from './erpnext-doctypes'
import { assertNotStale } from './stale-write'
import { wallClockToUtcIso } from './ticket-time'
import { ErpnextTicketReads, str, type FrappeClient } from './erpnext-ticket-reads'
import { ErpnextStatusSnapshots } from './erpnext-status-snapshot'
import { ErpnextTicketWrites } from './erpnext-ticket-writes'
import { INTERNAL_OFF, SWITCHED_OFF, readEverySource } from './relay-sources'
import {
  draftItems,
  draftTranslation,
  ticketTranslationItems,
  toTicketTranslation,
} from './ticket-translation'
import type {
  AgentOption,
  AttachmentDownload,
  AttachmentUpload,
  CreateTicketInput,
  CreateWithAttachmentsResult,
  PostThreadInput,
  PostThreadResult,
  RelayReply,
  RelayTicket,
  TicketDigest,
  TicketParts,
  TicketStatusRow,
  RelayStatusOption,
  RelayTicketTypeOption,
  TicketTranslation,
  TicketSource,
  SetAssigneesInput,
  SetStatusInput,
  TransitionInput,
  UpdateTicketInput,
} from './relay-contract'
import { errorMessage } from '../core/util/error-message'
import {
  TICKET_PROJECT_CATALOG,
  assertOneTarget,
  assertProjectRouting,
  assertRoutingShape,
  assertRoutingUnlocked,
  mergedRouting,
  routingChanges,
  routingPatchOf,
  touchesRouting,
  type TicketProject,
  type TicketProjectCatalog,
  type TicketRouting,
} from './ticket-routing'
import type { RelayStatus } from './relay-contract'

const NO_ROUTING: TicketRouting = { repo: '', project: '', line: '' }

// Matches what Helpdesk's own agent picker asks for. A picker is for recognising a name, not browsing
// a directory — the search narrows it, so a longer page would just be more to scroll past.
const AGENT_PAGE_LENGTH = 10
const LIST_CACHE_TTL_MS = 20_000
// How far ERPNext's clock may run behind this one when a timed-out create looks its ticket up
// (createHdTicket): a ticket created up to this long before the call started still counts as its.
const CREATE_LOOKUP_CLOCK_SKEW_MS = 60_000

export interface TicketListQuery {
  limit?: number
  offset?: number
  open?: boolean
}

// A ticket attribute as the attributes read returns it. Decoded: the plain-text fields are stored
// escaped (`escapeHdText`). A blank string reads as null, like a missing value.
function attributeValue(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return unescapeHdText(value)
  if (typeof value === 'number') return String(value)
  return null
}

// The governed /api/relay BFF service (Stage 2A). Talks the real Helpdesk HD Ticket per acting user;
// reads/writes ride GovernanceService. Titles are translated for display only (TitleTranslationService)
// and NEVER written back to ERPNext.
@Injectable()
export class RelayService {
  private readonly logger = new Logger(RelayService.name)
  private readonly listCache = new Map<string, { rows: RelayTicket[]; expires: number }>()
  // Bumped by every write; a list() that started before a bump must not store its result.
  private listGeneration = 0
  // The extracted ERPNext parts, sharing this service's logger (and so its log context).
  private readonly erpnextReads = new ErpnextTicketReads(this.logger)
  private readonly statusSnapshots = new ErpnextStatusSnapshots()
  private readonly erpnextWrites = new ErpnextTicketWrites(this.logger, (req, fn) =>
    this.governWrite(req, fn),
  )

  constructor(
    private readonly frappe: FrappeClientFactory,
    private readonly gov: GovernanceService,
    private readonly titles: TitleTranslationService,
    private readonly formSuggestion: FormSuggestionService,
    private readonly clarify: ClarifyService,
    private readonly textgen: TextGenerationService,
    private readonly translations: TextTranslationService,
    private readonly digests: DescriptionDigestService,
    // Reloadable on the ticket settings (RelayModule): live while Jira is configured
    // (JIRA_BASE_URL + JIRA_PROJECT_KEYS). The explicit token matters: a `T | null` parameter emits
    // `Object` as its design type, which Nest cannot resolve, so without it @Optional() injects null
    // even when the provider exists.
    @Optional()
    @Inject(JiraRelayService)
    private readonly jiraSource: JiraRelayService | null = null,
    // Reloadable as well: live while INTERNAL_TICKETS_ENABLED=true.
    @Optional()
    @Inject(InternalRelayService)
    private readonly internalSource: InternalRelayService | null = null,
    // This deployment's workbench projects (design record 2026-11-04, §5.1), for the checks of a
    // ticket naming one. Absent: only the shape of the project and line is checked.
    @Optional()
    @Inject(TICKET_PROJECT_CATALOG)
    private readonly projects: TicketProjectCatalog | null = null,
  ) {
    // Hooked up front as well, for the instances in effect at boot.
    this.live(this.jiraSource)
    this.live(this.internalSource)
  }

  // A Jira or internal write changes the merged list too, so it clears the same cache ours do.
  private readonly onSourceWrite = () => this.invalidateLists()

  // The source's instance in effect now, or null while it is switched off. The write hook is set on
  // every read, because a settings change rebuilds the source without it.
  private live<T extends SourceService>(source: T | null): T | null {
    const svc = pinnedIfLive(source)
    svc?.setOnWrite(this.onSourceWrite)
    return svc
  }

  private get jira(): JiraRelayService | null {
    return this.live(this.jiraSource)
  }

  private get internal(): InternalRelayService | null {
    return this.live(this.internalSource)
  }

  // The sources this deployment has configured, for the page's source filter and create selector.
  sources(): TicketSource[] {
    const out: TicketSource[] = []
    if (this.frappe.configured) out.push('erpnext')
    if (this.jira) out.push('jira')
    if (this.internal) out.push('internal')
    return out
  }

  // The configured sources whose tickets can carry a workbench project (§5.1): ERPNext and the
  // internal tracker always, Jira only with `JIRA_FIELD_PROJECT` set. The ticket form offers projects
  // for these alone; a write naming one elsewhere is refused (`ticketCreateToJira`).
  projectSources(): TicketSource[] {
    return this.sources().filter((s) => s !== 'jira' || this.jira?.carriesProjects() === true)
  }

  // The source that owns this ticket id: the internal source for `AIWB-<n>` (a prefix reserved at
  // startup, so no Jira key can claim it), Jira for a configured project key, else null = ERPNext.
  // An `AIWB-` id while the internal source is off gets SWITCHED_OFF, whose every method rejects
  // with a 404, so `probeTicket` rejects rather than answering 'gone' and the sweep leaves the run.
  private sourceFor(id: string): SourceService | null {
    if (isInternalTicketId(id)) return this.internal ?? SWITCHED_OFF
    const jira = this.jira
    return jira?.owns(id) ? jira : null
  }

  // The source this ticket id belongs to, by sourceFor's rule (an `AIWB-` id is internal even while
  // that source is off).
  sourceOf(id: string): TicketSource {
    if (isInternalTicketId(id)) return 'internal'
    return this.jira?.owns(id) ? 'jira' : 'erpnext'
  }

  // For the reads that carry no ticket id: run `fn` on the source the caller asked for, null for
  // ERPNext. A rejection rather than a throw, so a caller sees one failure shape either way.
  private bySource<T>(
    source: TicketSource | undefined,
    fn: (source: SourceService) => Promise<T>,
  ): Promise<T> | null {
    if (source === undefined || source === 'erpnext') return null
    const svc = source === 'jira' ? this.jira : this.internal
    if (!svc) {
      const why = source === 'jira' ? 'Jira is not configured' : INTERNAL_OFF
      return Promise.reject(new BadRequestException(why))
    }
    return fn(svc)
  }

  // AI form-fill (audited egress: the user's brief reaches the model). 503 when no model — the
  // frontend then falls back to its offline heuristic.
  suggest(identity: Identity, brief: string): Promise<FormSuggestion> {
    return this.gov.govern({ identity, action: 'relay.form.suggest', target: brief }, () =>
      this.formSuggestion.suggest(brief),
    )
  }

  // AI form-fill's clarifying-question round (Ticket is ClarifyService's second consumer, after
  // Handoff). Stateless: the caller resends the full transcript each round. 503 mirrors suggest()'s
  // convention so the frontend falls back the same way.
  clarifyRound(
    identity: Identity,
    transcript: ClarifyTurn[],
    forceFinish = false,
  ): Promise<ClarifyRoundResult> {
    if (!this.textgen.available('textgen:relay')) {
      return Promise.reject(new ServiceUnavailableException('AI clarify is not available'))
    }
    return this.gov.govern({ identity, action: 'relay.form.clarify', target: 'clarify' }, () =>
      this.clarify.round({ domainContext: RELAY_TICKET_CLARIFY_CONTEXT, transcript, forceFinish }),
    )
  }

  // The acting user's ERPNext identity (an email): whoever their own API key/secret is, or their SSO
  // email on the deployment's shared key (shared-erpnext-identity.ts). Lets the frontend know "who am
  // I in ERPNext" so it can compare against a ticket's `creator` (also an ERPNext identity) instead of
  // the app login username (a different identity space, see lifecycle.ts). Read-only; never
  // registered as a write.
  whoAmI(identity: Identity, source: TicketSource = 'erpnext'): Promise<string> {
    return (
      this.bySource(source, (j) => j.whoAmI(identity)) ??
      this.gov.govern({ identity, action: 'relay.whoami' }, async () => {
        const client = await this.frappe.forIdentity(identity)
        return erpnextIdentityOf(client, identity)
      })
    )
  }

  // Replace a ticket's placeholder title (raw subject in all 3 langs) with display-only translations.
  //
  // English is not one of them: `subject` is the English copy — prose written in another language is
  // translated on the way in — so the model is only ever asked for the two renderings that do not
  // exist yet. Letting its English answer through instead of the stored one was a quiet way to lose
  // the title: what the panel showed, and therefore what an edit started from, was a paraphrase of
  // the subject, and saving after touching one word wrote the paraphrase back as the real title.
  private async withTitle(ticket: RelayTicket): Promise<RelayTicket> {
    const subject = ticket.title.en
    const translated = await this.titles.translate(subject)
    return { ...ticket, title: { ...translated, en: subject } }
  }

  // hdTicketToTicket in this deployment's ERPNext site time zone (ERPNEXT_TIME_ZONE).
  private hdTicket(
    doc: FrappeDoc,
    comments: FrappeDoc[],
    files: FrappeDoc[] = [],
    todos: FrappeDoc[] = [],
    history: FrappeDoc[] = [],
  ): RelayTicket {
    return hdTicketToTicket(doc, comments, files, todos, history, this.frappe.timeZone)
  }

  // The real replies (HD Ticket Comment) created on `dayKey` ('YYYY-MM-DD', the source region's working
  // day). Flattened with each comment's ticket subject so the handoff digest can show "what the other
  // side actually replied" instead of a seeded placeholder. Read-only, governed, per acting user.
  // ERPNext stores `creation` as a site-local 'YYYY-MM-DD HH:MM:SS' naive string, so we match on the
  // date prefix (the listDocs port only does equality filters; a date-prefix client-side filter is
  // robust enough for a per-working-day digest).
  //
  // Every configured source is read, as listStatuses does: a source whose read fails is logged and
  // left out, and only when every one fails does the call reject. Newest first across sources, by
  // `atUtc`, since `at` is site-local on ERPNext and UTC elsewhere.
  // ponytail: each source still cuts `dayKey` by its own clock (ERPNext site-local, Jira and internal
  // UTC), so a reply near midnight can land on a neighbouring day; filter on `atUtc` against one
  // named zone if the digest needs exact day edges.
  async repliesForDay(identity: Identity, dayKey: string): Promise<RelayReply[]> {
    const { jira, internal } = this
    const reads: Array<[TicketSource, () => Promise<RelayReply[]>]> = []
    if (this.frappe.configured || (!jira && !internal)) {
      reads.push(['erpnext', () => this.erpnextRepliesForDay(identity, dayKey)])
    }
    if (jira) reads.push(['jira', () => jira.repliesForDay(identity, dayKey)])
    if (internal) reads.push(['internal', () => internal.repliesForDay(identity, dayKey)])
    const rows = await readEverySource(this.logger, 'Replies', reads)
    return rows.sort((a, b) => b.atUtc.localeCompare(a.atUtc))
  }

  private erpnextRepliesForDay(identity: Identity, dayKey: string): Promise<RelayReply[]> {
    return this.gov.govern({ identity, action: 'relay.replies.read', target: dayKey }, async () => {
      const client = await this.frappe.forIdentity(identity)
      return this.erpnextReads.repliesForDay(client, dayKey, this.frappe.timeZone)
    })
  }

  // Opt-in paging: with no options this is still the whole table, as the frontend's client-side
  // paging expects. `open` drops finished tickets (Done/Cancelled and the native Resolved/Closed).
  // Cached per source, principal and query for LIST_CACHE_TTL_MS; any write through this service, or
  // one a Jira/internal source reports, clears it. A Jira or internal hit is governed here (one audit
  // row per call, as for ERPNext); a miss is governed by the source's own list.
  list(
    identity: Identity,
    { source, ...query }: TicketListQuery & { source?: TicketSource } = {},
  ): Promise<RelayTicket[]> {
    const keyFor = (principal: string) =>
      `${source ?? 'erpnext'}|${principal}|${query.limit ?? ''}|${query.offset ?? 0}|${query.open ? 1 : 0}`
    const other = this.bySource(source, async (j) => {
      const key = keyFor(identity.username)
      const cached = this.listCache.get(key)
      if (cached && cached.expires > Date.now()) {
        return this.gov.govern({ identity, action: 'relay.ticket.list' }, async () => cached.rows)
      }
      const generation = this.listGeneration
      const rows = await j.list(identity, query)
      if (generation === this.listGeneration) {
        this.listCache.set(key, { rows, expires: Date.now() + LIST_CACHE_TTL_MS })
      }
      return rows
    })
    if (other) return other
    return this.gov.govern({ identity, action: 'relay.ticket.list' }, async () => {
      const generation = this.listGeneration
      // The credential first: on the shared key every person reads the same list.
      const client = await this.frappe.forIdentity(identity)
      const key = keyFor(principalOf(client, identity))
      const hit = this.listCache.get(key)
      if (hit && hit.expires > Date.now()) return hit.rows
      const tickets = await this.erpnextReads.listTickets(client, query, this.frappe.timeZone)
      // Cache only, one query for the whole list: a title not translated yet shows its subject in
      // every language and is translated in the background. Awaiting the model here (one call per
      // uncached title) is what made the ticket page take about a minute on a cold cache.
      const translated = await this.titles.cached(tickets.map((t) => t.title.en))
      const rows = tickets.map((t) => {
        const subject = t.title.en
        const title = translated.get(subject)
        return title ? { ...t, title: { ...title, en: subject } } : t
      })
      if (generation === this.listGeneration) {
        this.listCache.set(key, { rows, expires: Date.now() + LIST_CACHE_TTL_MS })
      }
      return rows
    })
  }

  // A write may change any cached list, so drop them all rather than reason about which.
  private governWrite<T>(req: Parameters<GovernanceService['govern']>[0], fn: () => Promise<T>) {
    return this.gov.govern(req, fn).finally(() => this.invalidateLists())
  }

  private invalidateLists(): void {
    this.listGeneration++
    this.listCache.clear()
  }

  // Thin read for REQ-0032's sweep: no withTitle() (a model call on a cache miss), no comments read.
  //
  // Incremental (P6 step 3): the full table is read on the first pass after boot and again every
  // FULL_RECONCILE_MS; in between only tickets with `modified` >= watermark - overlap are read and
  // merged into an in-process snapshot, and the caller still gets the whole snapshot. A ticket
  // deleted in ERPNext is not a modification, so each incremental pass also reads the ticket names
  // alone (small, unpaged) and drops snapshot rows whose name is gone; a failed names read fails the
  // whole pass with no snapshot or watermark change.
  // Still governed, so each pass writes its audit row as before. In-process state: single replica.
  //
  // Every configured source is read; Jira's rows follow ERPNext's. A source whose read fails is
  // logged and left out of this pass rather than failing it: the sweep concludes a ticket is gone
  // only from a single probe read answering 404 (SweepService), never from its absence here, so one
  // broken source (a bot with no Jira credential yet) must not stop the other's intake. Only when
  // every configured source failed does the call reject, so a total outage still fails the pass.
  // With no other source bound, ERPNext is read even unconfigured, keeping its 400 as before. The
  // internal source is read only while switched on, so no new JobRun starts from an `AIWB-` ticket.
  async listStatuses(identity: Identity): Promise<TicketStatusRow[]> {
    const { jira, internal } = this
    const reads: Array<[TicketSource, () => Promise<TicketStatusRow[]>]> = []
    if (this.frappe.configured || (!jira && !internal)) {
      reads.push(['erpnext', () => this.erpnextStatuses(identity)])
    }
    if (jira) reads.push(['jira', () => jira.listStatuses(identity)])
    if (internal) reads.push(['internal', () => internal.listStatuses(identity)])
    return readEverySource(this.logger, 'Ticket status', reads)
  }

  private erpnextStatuses(identity: Identity): Promise<TicketStatusRow[]> {
    return this.gov.govern({ identity, action: 'relay.ticket.list' }, async () => {
      const client = await this.frappe.forIdentity(identity)
      return this.statusSnapshots.read(principalOf(client, identity), client, this.frappe.timeZone)
    })
  }

  // Read one attachment's bytes with the acting user's own ERPNext credential. The files are stored
  // private, so this proxy is the only way a browser can see them at all: neither the ERPNext URL nor
  // the API key ever leaves the server.
  //
  // A File docname is on its own enough for Frappe to serve the file — which is exactly why it is not
  // enough here. The File doc's own `attached_to_*` link is checked against the ticket named in the
  // request, so a caller cannot read an unrelated file by guessing a docname. A mismatch answers 404,
  // the same as a file that does not exist, so the endpoint cannot be used to probe what does.
  readAttachment(
    identity: Identity,
    ticketId: string,
    fileName: string,
  ): Promise<AttachmentDownload> {
    const owner = this.sourceFor(ticketId)
    if (owner) return owner.readAttachment(identity, ticketId, fileName)
    return this.gov.govern(
      {
        identity,
        action: 'relay.ticket.attachment.read',
        target: `${ticketId}/${fileName}`,
      },
      async () => {
        const client = await this.frappe.forIdentity(identity)
        const doc = await client.getDoc(FRAPPE_FILE, fileName)
        const url = str(doc, 'file_url')
        const host = str(doc, 'attached_to_doctype')
        const hostName = str(doc, 'attached_to_name')
        // Two legal hosts, and each one is proved rather than assumed. A file on the ticket links
        // straight to it. A file on a comment links to the comment, so the comment is read back and
        // its own ticket compared — one hop, not a blanket "any comment attachment will do", which
        // would let a caller read every comment file on the site by naming their own ticket here.
        const onTicket = host === HD_TICKET && hostName === ticketId
        const onComment =
          host === HD_COMMENT &&
          hostName !== '' &&
          (await this.erpnextReads.commentBelongsTo(client, hostName, ticketId))
        if ((!onTicket && !onComment) || !url) {
          throw new NotFoundException('Attachment not found on this ticket')
        }
        const file = await client.downloadFile(url)
        return { fileName: str(doc, 'file_name') || fileName, ...file }
      },
    )
  }

  // Everything a detail panel shows, assembled around a ticket document the caller already holds.
  //
  // Writes answer with this rather than with the document alone, because the caller does not merge:
  // the store replaces the ticket it holds with whatever came back. A half-built answer therefore
  // does not merely omit the files and the roster, it erases them from the panel while ERPNext still
  // has them — and the panel cannot recover on its own, since re-selecting the same ticket is a
  // no-op. The three reads are independent, so they go out together.
  private async fullTicket(client: FrappeClient, id: string, doc: FrappeDoc): Promise<RelayTicket> {
    const [activities, files, todos] = await Promise.all([
      this.erpnextReads.readActivities(client, id),
      this.erpnextReads.readAttachments(client, id),
      this.erpnextReads.readAssignees(client, id),
    ])
    return this.withTitle(this.hdTicket(doc, activities.comments, files, todos, activities.history))
  }

  // What this ticket is asking for, pulled out of its description by the model.
  //
  // Derived on every call and stored nowhere — not here, not in ERPNext. That costs a model call per
  // press, which is the trade the button makes: a digest can never disagree with the description it
  // came from, because there is no older copy of it anywhere to disagree with.
  //
  // Governed but not a write: nothing about the ticket changes. The envelope is here for the egress —
  // the user's description leaves for the model, and that is what the audit trail is for.
  digestTicket(identity: Identity, id: string, lang: string): Promise<TicketDigest> {
    return this.gov.govern({ identity, action: 'relay.ticket.digest', target: id }, async () => {
      const prose = await this.readProse(identity, id)
      // The description AND the thread. A ticket's requirements move in its comments — "actually,
      // drop the retry list" is a change to what the ticket asks for — so a digest built from the
      // description alone would state a superseded version of the ask with a straight face.
      //
      // Both flattened: ERPNext keeps them as HTML, and markup in the prompt buys nothing but tokens
      // and an invitation for tags to come back out in the answer. `activitiesToComments` sorts
      // oldest-first, which is what lets the model read the thread as a timeline.
      return this.digests.digest(
        { description: prose.description, comments: prose.comments.map((c) => c.text) },
        lang,
      )
    })
  }

  // The ticket's prose from whichever source owns it. Jira's comes flattened out of ADF by
  // JiraRelayService; ERPNext's is flattened out of HTML here.
  private async readProse(identity: Identity, id: string): Promise<TicketProse> {
    const owner = this.sourceFor(id)
    if (owner) return owner.readProse(identity, id)
    const client = await this.frappe.forIdentity(identity)
    const [doc, activities] = await Promise.all([
      client.getDoc(HD_TICKET, id),
      this.erpnextReads.readActivities(client, id),
    ])
    // The stored subject, read off the document rather than taken from a mapped ticket. The cache
    // these translations live in is content-addressed, so it has to be keyed on exactly the string
    // ERPNext holds — translating a display rendering of it would look up a key nobody ever wrote
    // and pay the model again for every ticket. Decoded like every other read of it, so the key and
    // the text the model sees are what was typed, not its escaped storage form.
    return {
      subject: unescapeHdText(str(doc, 'subject')),
      description: htmlToText(str(doc, 'description')),
      comments: activitiesToComments(activities.comments).map((c) => ({ id: c.id, text: c.text })),
    }
  }

  // REQ-0038. The one ticket read the harness makes: what the agent is being asked to do, mounted
  // as `.harness/ticket.md` by a station declaring `preload: ['ticket-body']`. Thin for the same
  // reason listStatuses() is — no withTitle() (a model call on a cache miss) and no comments read —
  // but for a different budget: this runs once per agent dispatch, and every second here is spent
  // inside the sweep's advisory lock. Failures propagate: see the spec.
  readBody(identity: Identity, id: string): Promise<string> {
    const owner = this.sourceFor(id)
    if (owner) return owner.readBody(identity, id)
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.frappe.forIdentity(identity)
      const doc = await client.getDoc(HD_TICKET, id)
      const ticket = this.hdTicket(doc, [])
      return renderTicketBody(ticket.title.en, ticket.description)
    })
  }

  // The named fields of one ticket, for a repository's title convention
  // (`harness/config-model/repo-convention.ts`, bound as `TICKET_FIELDS_READER`): each field's value
  // as text, `null` when the ticket carries none or an empty one. One document read, no title
  // translation and no comments, for readBody's reasons. Failures propagate: a reader that answered
  // every field `null` would make an unreachable ERPNext look like a ticket without a Jira key.
  readTicketFields(
    identity: Identity,
    id: string,
    fields: readonly string[],
  ): Promise<Record<string, string | null>> {
    const owner = this.sourceFor(id)
    if (owner) return owner.readTicketFields(identity, id, fields)
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.frappe.forIdentity(identity)
      const doc = await client.getDoc(HD_TICKET, id)
      // `Object.fromEntries` defines each field as an own property, so a field named like a
      // prototype member (`constructor`, `__proto__`) is a plain value, never an inherited one.
      return Object.fromEntries(
        fields.map((field): [string, string | null] => {
          const value: unknown = doc[field]
          return [field, attributeValue(value)]
        }),
      )
    })
  }

  // UC-S0-1. The ticket's five parts, for a station whose context contract declares
  // `preload: ['ticket']`. Thin for the same reasons readBody above is — no withTitle (a model call
  // on a cache miss), no attachment or assignee read — but it does read the thread, because that is
  // where a ticket's ask actually moves.
  //
  // Failures propagate, exactly like readBody: station 0 dispatches a paid agent run on the strength
  // of what this returns, and an agent handed a half-read ticket produces something plausible and
  // wrong. The sweep's per-JobRun catch retries on the next tick.
  readTicketParts(identity: Identity, id: string): Promise<TicketParts> {
    const owner = this.sourceFor(id)
    if (owner) return owner.readTicketParts(identity, id)
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.frappe.forIdentity(identity)
      const [doc, activities] = await Promise.all([
        client.getDoc(HD_TICKET, id),
        this.erpnextReads.readActivities(client, id),
      ])
      return hdTicketToParts(doc, activities.comments)
    })
  }

  // Who this ticket concerns. Another thin read, like readBody: no withTitle (a cache miss there
  // calls the model), no comments, no files. The caller is the debug terminal's admission check, and
  // it runs on a WebSocket upgrade's critical path — but "thin" was always about avoiding the model
  // call and the comment/file fetches, not about avoiding a `listDocs` over a handful of ToDo rows.
  //
  // Assignees are read the same way `readAssignees` reads them for a full ticket view: a ToDo query,
  // not the document's `_assign` field. `_assign` looks like the cheap answer, but it is a
  // denormalized cache that Frappe does not even return on a single-document read (see readAssignees'
  // own comment below) — reading it here would make the "or assignee" half of the admission rule
  // silently dead against the real instance. The two reads go out together with Promise.all.
  readParticipants(
    identity: Identity,
    id: string,
  ): Promise<{ creator: string; assignees: string[] }> {
    const owner = this.sourceFor(id)
    if (owner) return owner.readParticipants(identity, id)
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.frappe.forIdentity(identity)
      const [doc, todos] = await Promise.all([
        client.getDoc(HD_TICKET, id),
        client.listDocs(FRAPPE_TODO, { reference_type: HD_TICKET, reference_name: id }, [
          'name',
          'allocated_to',
          'status',
        ]),
      ])
      const ticket = this.hdTicket(doc, [])
      return { creator: ticket.creator, assignees: todosToAssignees(todos) }
    })
  }

  // A ticket ERPNext has no document for is a 404 here, not a 500: the run page asks for the ticket
  // of every run, and a run outlives a ticket somebody deleted (design record 2026-10-15, 7.1). Only
  // the document read is mapped; every other failure keeps the mapping it had.
  get(identity: Identity, id: string): Promise<RelayTicket> {
    const owner = this.sourceFor(id)
    if (owner) return owner.get(identity, id)
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.frappe.forIdentity(identity)
      const doc = await client.getDoc(HD_TICKET, id).catch((err: unknown) => {
        if (isFrappeNotFound(err)) throw new NotFoundException(`Ticket ${id} not found`)
        throw err
      })
      return this.fullTicket(client, id, doc)
    })
  }

  /**
   * Whether ERPNext still has this ticket, by a read of that one document: `gone` only when ERPNext
   * answers "not found", `present` when the document reads. Any other failure (an outage, a refused
   * credential) throws, because it says nothing about the ticket. The sweep's probe for a run whose
   * ticket left its list read (`SweepService`): a list that came back short is not evidence, a
   * single read answering 404 is. Thin like `readBody`: no title, no thread, no files.
   */
  probeTicket(identity: Identity, id: string): Promise<'present' | 'gone'> {
    const owner = this.sourceFor(id)
    if (owner) return owner.probeTicket(identity, id)
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.frappe.forIdentity(identity)
      try {
        await client.getDoc(HD_TICKET, id)
        return 'present' as const
      } catch (err) {
        if (isFrappeNotFound(err)) return 'gone' as const
        throw err
      }
    })
  }

  // A new ticket's routing (§5.1), checked for every source before anything is written: a repository
  // or a workbench project of this deployment with one of its lines, never both. The shape checks
  // throw at once; only a ticket naming a project waits for the catalog, so a repo-named create runs
  // exactly as it did before the checks existed.
  private withCreateRouting<T>(input: CreateTicketInput, write: () => Promise<T>): Promise<T> {
    const patch = routingPatchOf(input as unknown as Record<string, unknown>)
    assertRoutingShape(patch)
    const routing = mergedRouting(NO_ROUTING, patch)
    assertOneTarget(routing)
    if (routing.project === '' || !this.projects) return write()
    return assertProjectRouting(this.projects, routing).then(write)
  }

  // A patch's routing (§5.1), checked against the ticket as stored: the lifecycle lock, one target,
  // and the project of a changed project or line. Only a patch naming a routing field costs the read;
  // any other patch goes straight to the write, as before the checks existed.
  private withUpdateRouting<T>(
    identity: Identity,
    input: UpdateTicketInput,
    write: () => Promise<T>,
  ): Promise<T> {
    const body = (input.patch ?? {}) as Record<string, unknown>
    if (!touchesRouting(body)) return write()
    return this.checkUpdateRouting(identity, input.id, body).then(write)
  }

  private async checkUpdateRouting(
    identity: Identity,
    id: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    const patch = routingPatchOf(body)
    assertRoutingShape(patch)
    const stored = await this.readRouting(identity, id)
    assertRoutingUnlocked(stored.status, stored, patch)
    const routing = mergedRouting(stored, patch)
    assertOneTarget(routing)
    if (routingChanges(stored, patch).some((f) => f !== 'repo')) {
      await assertProjectRouting(this.projects, routing)
    }
  }

  // The workbench projects the ticket form offers (§5.1): the active ones with intake on, each with
  // its lines. None while no catalog is wired.
  async ticketProjects(): Promise<TicketProject[]> {
    return (await this.projects?.listIntake?.()) ?? []
  }

  // A ticket's status and routing fields as stored, one thin read (no title, no thread).
  readRouting(identity: Identity, id: string): Promise<TicketRouting & { status: RelayStatus }> {
    const owner = this.sourceFor(id)
    if (owner) return owner.readRouting(identity, id)
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.frappe.forIdentity(identity)
      const t = this.hdTicket(await client.getDoc(HD_TICKET, id), [])
      return { status: t.status, repo: t.repo, project: t.project, line: t.line }
    })
  }

  create(identity: Identity, input: CreateTicketInput): Promise<RelayTicket> {
    return this.withCreateRouting(input, () => this.createChecked(identity, input))
  }

  private createChecked(identity: Identity, input: CreateTicketInput): Promise<RelayTicket> {
    const other = this.bySource(input.source, (j) => j.create(identity, input))
    if (other) return other
    assertWritableProse({ title: input.title.en, description: input.description })
    return this.governWrite(
      { identity, action: 'relay.ticket.create', write: true, target: HD_TICKET },
      async () => {
        const client = await this.frappe.forIdentity(identity)
        const created = await this.createHdTicket(client, {
          ...ticketCreateToHd(input),
          ...raisedBy(client, identity),
        })
        return this.withTitle(this.hdTicket(created, []))
      },
    )
  }

  // One HD Ticket create. A create that times out on this side may still have been carried out by
  // ERPNext: under four concurrent creates ERPNext took over 10 s, every ticket landed, and the 500
  // the user got invited a retry that would have created each one twice (live 2026-11-16, finding
  // #1). So a timeout looks the ticket up: the newest one with this subject, owned by this
  // credential's account (and raised by this person, on the shared key), created since the call
  // started, is this create's ticket. The match is by content because HD Ticket has no field for a
  // client-generated idempotency key, and adding one is an ERPNext customization outside this repo.
  // Nothing found (or the lookup failing too) is a 504 that says the ticket may still appear, never
  // a plain server error that reads as "nothing happened".
  // ponytail: two creates with the same subject by one person inside one timeout window resolve to
  // the newer ticket; a custom idempotency field on HD Ticket removes that if it ever matters.
  private async createHdTicket(client: FrappeClient, doc: FrappeDoc): Promise<FrappeDoc> {
    const startedAt = Date.now()
    try {
      return await client.createDoc(HD_TICKET, doc)
    } catch (err) {
      if (!(err instanceof FrappeTimeoutError)) throw err
      const landed = await this.ticketCreatedSince(client, doc, startedAt).catch(() => null)
      if (landed) return landed
      throw new GatewayTimeoutException(
        'ERPNext did not confirm the ticket in time; it may still have been created. Check the ticket list before creating it again.',
      )
    }
  }

  private async ticketCreatedSince(
    client: FrappeClient,
    doc: FrappeDoc,
    startedAt: number,
  ): Promise<FrappeDoc | null> {
    const filters: Record<string, unknown> = { subject: doc.subject, owner: await client.whoAmI() }
    if (doc.raised_by !== undefined) filters.raised_by = doc.raised_by
    const [newest] = await client.listDocs(HD_TICKET, filters, undefined, {
      orderBy: 'creation desc',
      limit: 1,
    })
    if (newest === undefined) return null
    const created = Date.parse(wallClockToUtcIso(str(newest, 'creation'), this.frappe.timeZone))
    return created >= startedAt - CREATE_LOOKUP_CLOCK_SKEW_MS ? newest : null
  }

  // Create a ticket and attach its files in one governed call. The order is forced by Frappe: a File
  // row points at (doctype, docname), so the ticket has to exist first — the same ordering Frappe's own
  // Desk (attachments disabled until saved) and Helpdesk UIs impose. Each upload is governed and
  // audited in its own right, so an attachment leaves its own trail rather than hiding inside the
  // create record. An upload that fails is collected, not thrown: the ticket is already real, and
  // pretending otherwise would lose the user's text.
  createWithAttachments(
    identity: Identity,
    input: CreateTicketInput,
    files: AttachmentUpload[],
    assignees: string[] = [],
  ): Promise<CreateWithAttachmentsResult> {
    return this.withCreateRouting(input, () =>
      this.createWithAttachmentsChecked(identity, input, files, assignees),
    )
  }

  private createWithAttachmentsChecked(
    identity: Identity,
    input: CreateTicketInput,
    files: AttachmentUpload[],
    assignees: string[],
  ): Promise<CreateWithAttachmentsResult> {
    const other = this.bySource(input.source, (j) =>
      j.createWithAttachments(identity, input, files, assignees),
    )
    if (other) return other
    assertWritableProse({ title: input.title.en, description: input.description })
    return this.governWrite(
      { identity, action: 'relay.ticket.create', write: true, target: HD_TICKET },
      async () => {
        const client = await this.frappe.forIdentity(identity)
        const created = await this.createHdTicket(client, {
          ...ticketCreateToHd(input),
          ...raisedBy(client, identity),
        })
        const id = scalarText(created.name)

        const { attached, failedAttachments } = await this.erpnextWrites.attachToTicket(
          identity,
          client,
          id,
          files,
        )

        const failedAssignees = await this.erpnextWrites.assign(identity, client, id, assignees)
        // Reflect what actually landed without a round trip: assign_to.add is one call for the whole
        // list, so either everyone was assigned or nobody was. Shaped as the ToDo rows a read would
        // have returned, so the mapping has one input format rather than two.
        const todos =
          failedAssignees.length === 0
            ? assignees.map((u) => ({ allocated_to: u, status: 'Open' }))
            : []

        const ticket = await this.withTitle(this.hdTicket(created, [], attached, todos))
        return { ticket, failedAttachments, failedAssignees }
      },
    )
  }

  // The assignable people: ERPNext's own `HD Agent` list, searched through Frappe's Link autocomplete
  // so matching and visibility are decided by ERPNext under the acting user's credential rather than
  // reimplemented here. An HD Agent's docname is the user's email — the same value assign_to.add wants
  // back, so no second lookup is needed to turn a pick into an assignment.
  //
  // The hits go on unchanged, in search_link's own value/description/label. Picking one of the three
  // as "the label" here would impose that choice on every consumer, and the choice belongs to whoever
  // renders the picker — see AgentOption.
  searchAgents(
    identity: Identity,
    txt: string,
    source: TicketSource = 'erpnext',
  ): Promise<AgentOption[]> {
    return (
      this.bySource(source, (j) => j.searchAgents(identity, txt)) ??
      this.gov.govern({ identity, action: 'relay.agent.search', target: HD_AGENT }, async () => {
        const client = await this.frappe.forIdentity(identity)
        return await client.searchLink({
          doctype: HD_AGENT,
          txt,
          // Disabled agents have left; Administrator is a system account, not a person to hand work to.
          filters: { is_active: true, name: ['not in', ['Administrator']] },
          pageLength: AGENT_PAGE_LENGTH,
        })
      })
    )
  }

  // PATCH (Stage 2A: description only — see ticketUpdateToHd). An empty patch degrades to a read so
  // the UI always gets a consistent ticket back.
  //
  // Nothing translates on the way in — here or on create. Prose is stored in the language it was
  // written in, and every other rendering is derived from it at read time; `assertWritableProse` is
  // the guard that keeps the stored language to one this side can write.
  //
  // What that replaces stored an English translation as the record and kept the author's own words in
  // the translation cache. That put the original somewhere it could be evicted, re-keyed by an edit
  // to the English, or simply missed on a hash that did not match — and when any of those happened,
  // the author was shown a paraphrase of their own sentence with no way back to what they wrote.
  // A cache is not a place to keep the only copy of something.
  update(identity: Identity, input: UpdateTicketInput): Promise<RelayTicket> {
    return this.withUpdateRouting(identity, input, () => this.updateChecked(identity, input))
  }

  private updateChecked(identity: Identity, input: UpdateTicketInput): Promise<RelayTicket> {
    const owner = this.sourceFor(input.id)
    if (owner) return owner.update(identity, input)
    const patch = input.patch ?? {}
    assertWritableProse({ title: patch.title, description: patch.description })
    if (Object.keys(ticketUpdateToHd(patch)).length === 0) {
      return this.get(identity, input.id)
    }
    return this.governWrite(
      { identity, action: 'relay.ticket.update', write: true, target: input.id },
      async () => {
        const client = await this.frappe.forIdentity(identity)
        // Compared against the document as stored, just before the write. Frappe's own check would
        // need the wall-clock `modified` echoed back in its exact format; this one needs none.
        // Residual race: an edit landing between this read and the PUT still wins.
        assertNotStale(
          input.modified,
          str(await client.getDoc(HD_TICKET, input.id), 'modified'),
          input.id,
        )
        const updated = await client.updateDoc(HD_TICKET, input.id, ticketUpdateToHd(patch))
        return this.fullTicket(client, input.id, updated)
      },
    )
  }

  // Move a ticket by curated action verb. No HTTP route reaches this any more — the UI sets a status
  // by name through `setStatus`, because ERPNext runs no state machine to transition through. It
  // survives for the workflow engine, whose stations are declared as actions rather than as ERPNext
  // status names (see workflow/adapter/erpnext-hd-ticket.adapter.ts).
  transition(identity: Identity, input: TransitionInput): Promise<RelayTicket> {
    const owner = this.sourceFor(input.id)
    if (owner) return owner.transition(identity, input)
    return this.governWrite(
      { identity, action: 'relay.ticket.transition', write: true, target: input.id },
      async () => {
        const client = await this.frappe.forIdentity(identity)
        const updated = await client.updateDoc(HD_TICKET, input.id, {
          status: actionToHdStatus(input.action, await this.erpnextReads.statusVocabulary(client)),
        })
        return this.fullTicket(client, input.id, updated)
      },
    )
  }

  // ERPNext's status vocabulary, read straight from the `HD Ticket Status` doctype. The UI renders
  // whatever this returns, so adding a status is an ERPNext-side act with no code change here.
  //
  // Jira's and the internal source's are the fixed six-name vocabulary; governed here because both
  // services serve it without an identity.
  listStatusOptions(
    identity: Identity,
    source: TicketSource = 'erpnext',
  ): Promise<RelayStatusOption[]> {
    return (
      this.bySource(source, (j) =>
        this.gov.govern({ identity, action: 'relay.status.list' }, () => j.listStatusOptions()),
      ) ??
      this.gov.govern({ identity, action: 'relay.status.list' }, async () => {
        const client = await this.frappe.forIdentity(identity)
        const docs = await client.listDocs(HD_TICKET_STATUS, undefined, ['name', 'category'])
        return docs.map((d) => ({ name: String(d.name), category: scalarText(d.category) }))
      })
    )
  }

  // The ticket's prose in one language, for reading. Title, explanation and every comment in a
  // single call — a ticket is read as a whole, and translating it field by field would be one model
  // round trip per paragraph.
  //
  // What gets translated is the ticket's stored subject and description. The explanation is flattened
  // out of its HTML first: the model is being asked to translate prose, and handing it markup gets
  // markup back with the tags moved around. What comes back is display-only and, like the trilingual
  // titles, never written to ERPNext.
  translateTicket(identity: Identity, id: string, lang: string): Promise<TicketTranslation> {
    return this.gov.govern({ identity, action: 'relay.ticket.translate', target: id }, async () => {
      // The stored subject, read off the source rather than taken from a mapped ticket: see
      // readProse for why the content-addressed cache needs exactly that string.
      const prose = await this.readProse(identity, id)
      const translated = await this.translations.translate(ticketTranslationItems(prose), lang)
      return toTicketTranslation(lang, prose, translated)
    })
  }

  // Turn the drafts an author is still holding into the language they have to be stored in. This is
  // the other half of the write rule: the guard refuses Chinese, and this is how somebody who thinks
  // in Chinese gets past it without writing English themselves.
  //
  // Takes a whole set of fields rather than one string, because the create dialog translates a title
  // and an explanation together. One call keeps their wording consistent — two calls can render the
  // same term two ways, and a ticket whose heading and body disagree reads as two different asks.
  //
  // Deliberately not a write, and deliberately not attached to a ticket: what comes back goes into the
  // author's own boxes, where they read it and can change it before anything is submitted. That review
  // step is the whole point — the alternative is translating silently during the save, which puts
  // sentences into ERPNext that nobody has ever read.
  //
  // Only `en` and `de` are accepted. Translating a draft into Chinese would produce something that
  // cannot be stored, so asking for it is a caller bug worth refusing rather than a request worth
  // serving.
  translateDraft(
    identity: Identity,
    texts: Record<string, string>,
    lang: string,
  ): Promise<Record<string, string>> {
    const items = draftItems(texts, lang)
    return this.gov.govern({ identity, action: 'relay.draft.translate' }, async () => {
      const translated = await this.translations.translate(items, lang)
      return draftTranslation(items, translated)
    })
  }

  // ERPNext's ticket-type vocabulary, read straight from the `HD Ticket Type` doctype — the same
  // arrangement as the statuses above, and for the same reason: adding a type is an ERPNext-side act.
  //
  // `disabled: 0` is not a policy of ours. `HD Ticket Type` carries a `disabled` check and HD
  // Ticket's own `ticket_type` field declares `link_filters` that exclude those records, so a
  // disabled type is one ERPNext will not accept on a write either — offering it would be offering a
  // choice that cannot be saved.
  listTicketTypeOptions(
    identity: Identity,
    source: TicketSource = 'erpnext',
  ): Promise<RelayTicketTypeOption[]> {
    return (
      this.bySource(source, (j) => j.listTicketTypeOptions(identity)) ??
      this.gov.govern({ identity, action: 'relay.ticket-type.list' }, async () => {
        const client = await this.frappe.forIdentity(identity)
        const docs = await client.listDocs(HD_TICKET_TYPE, { disabled: 0 }, ['name'])
        return docs.map((d) => ({ name: String(d.name) }))
      })
    )
  }

  // The workflow's stage (EXT TicketPort.projectStatus): each source keeps it its own way (internal: a
  // column; Jira: its workflow's mapped step); ERPNext stores the stage name as the HD status.
  async projectFlowStatus(identity: Identity, id: string, flowStatus: string): Promise<void> {
    const owner = this.sourceFor(id)
    if (owner) return owner.projectFlowStatus(identity, id, flowStatus)
    await this.setStatus(identity, { id, status: flowStatus })
  }

  flowStatusReflects(identity: Identity, id: string, flowStatus: string): Promise<boolean> {
    const owner = this.sourceFor(id)
    if (owner) return owner.flowStatusReflects(identity, id, flowStatus)
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.frappe.forIdentity(identity)
      return String((await client.getDoc(HD_TICKET, id)).status ?? '') === flowStatus
    })
  }

  // Write a status by name. Unlike transition() this maps nothing: the name the caller sends is the
  // name ERPNext stores, because ERPNext validates it against `HD Ticket Status` itself.
  setStatus(identity: Identity, input: SetStatusInput): Promise<RelayTicket> {
    const owner = this.sourceFor(input.id)
    if (owner) return owner.setStatus(identity, input)
    return this.governWrite(
      { identity, action: 'relay.ticket.status', write: true, target: input.id },
      async () => {
        const client = await this.frappe.forIdentity(identity)
        const updated = await client.updateDoc(HD_TICKET, input.id, { status: input.status })
        return this.fullTicket(client, input.id, updated)
      },
    )
  }

  // Set a ticket's assignment to exactly the people named, on a ticket that already exists.
  //
  // The caller sends the whole intended roster and the difference is worked out here, because Frappe
  // offers no "set": `assign_to.add` only adds, `assign_to.remove` only removes, and remove matches a
  // single ToDo owner — hence one call per departing person. Doing the diff server-side also keeps the
  // client from having to know the current roster before it can express an intent.
  //
  // Unlike the create path, a failure here throws rather than being collected: there is no
  // just-written ticket at risk, and a caller that asked for a roster is entitled to know it did not
  // land.
  setAssignees(identity: Identity, input: SetAssigneesInput): Promise<RelayTicket> {
    const owner = this.sourceFor(input.id)
    if (owner) return owner.setAssignees(identity, input)
    return this.governWrite(
      { identity, action: 'relay.ticket.assign', write: true, target: input.id },
      async () => {
        const client = await this.frappe.forIdentity(identity)
        const current = todosToAssignees(await this.erpnextReads.readAssignees(client, input.id))
        const wanted = [...new Set(input.assignees)]
        const added = wanted.filter((u) => !current.includes(u))
        const dropped = current.filter((u) => !wanted.includes(u))
        if (added.length > 0) {
          await client.assignTo({ doctype: HD_TICKET, docname: input.id, users: added })
        }
        // Frappe has no transaction across these calls, so a failed removal leaves the part before
        // it applied. That part is still recorded in the history and named in the log before the
        // failure is reported, so the feed and the log say what actually changed.
        const removed: string[] = []
        for (const user of dropped) {
          try {
            await client.unassignFrom({ doctype: HD_TICKET, docname: input.id, user })
          } catch (err) {
            await this.erpnextWrites.logAssignment(client, input.id, added, removed)
            this.logger.warn(
              `Assignment on ticket ${input.id} applied partially (added: ${added.join(', ') || 'none'}; ` +
                `removed: ${removed.join(', ') || 'none'}); removing ${user} failed: ${errorMessage(err)}`,
            )
            throw err
          }
          removed.push(user)
        }
        await this.erpnextWrites.logAssignment(client, input.id, added, dropped)
        const doc = await client.getDoc(HD_TICKET, input.id)
        return this.fullTicket(client, input.id, doc)
      },
    )
  }

  // Post a comment, optionally with files hanging off it.
  //
  // The files attach to the **comment**, not to the ticket: that is what keeps "this file came with
  // that message" true, and it is the link the download check verifies before serving one. It also
  // forces the ordering — a Frappe File points at a saved document, so the comment is created first
  // and the uploads follow, exactly as the ticket's own attachments do.
  //
  // A failed upload is collected, never thrown: by then the comment is real, and throwing would lose
  // the text with it. Each file that did not land is named back to the caller instead.
  postThread(
    identity: Identity,
    input: PostThreadInput,
    files: AttachmentUpload[] = [],
  ): Promise<PostThreadResult> {
    const owner = this.sourceFor(input.id)
    if (owner) return owner.postThread(identity, input, files)
    assertWritableProse({ comment: input.text })
    return this.governWrite(
      { identity, action: 'relay.thread.post', write: true, target: input.id },
      async () => {
        const client = await this.frappe.forIdentity(identity)
        // Who said it. Frappe stamps `owner` on its own, but Helpdesk's read API joins the display
        // name off `commented_by` — leave it unset and the comment comes back authorless, which is
        // what our own posts used to look like beside Helpdesk's. Best-effort: a comment nobody can
        // name still beats losing what the user wrote.
        let commentedBy = ''
        try {
          commentedBy = await client.whoAmI()
        } catch (err) {
          this.logger.warn(
            `whoAmI failed while posting to ${input.id}; comment will be authorless: ${errorMessage(
              err,
            )}`,
          )
        }
        const comment = await client.createDoc(HD_COMMENT, {
          reference_ticket: input.id,
          content: attributed(client, identity, input.text),
          ...(commentedBy ? { commented_by: commentedBy } : {}),
        })
        const commentName = scalarText(comment.name)
        const failedAttachments = await this.erpnextWrites.attachToComment(
          identity,
          client,
          commentName,
          files,
        )
        const doc = await client.getDoc(HD_TICKET, input.id)
        const ticket = await this.fullTicket(client, input.id, doc)
        return { ticket, failedAttachments }
      },
    )
  }

  // One ticket's comments as plain text, oldest first: what the deployment claim
  // (`workflow/adapter/ticket-claims.ts`) decides ownership from. Its own read rather than the
  // activity aggregate behind a ticket's page, for one reason: that read degrades to an empty thread
  // on failure, and here an empty thread means "nobody claimed this ticket", so a failure must reach
  // the caller instead.
  readCommentTexts(
    identity: Identity,
    id: string,
  ): Promise<{ id: string; text: string; at: string }[]> {
    const owner = this.sourceFor(id)
    if (owner) return owner.readCommentTexts(identity, id)
    return this.gov.govern({ identity, action: 'relay.ticket.read', target: id }, async () => {
      const client = await this.frappe.forIdentity(identity)
      const rows = await client.listDocs(
        HD_COMMENT,
        { reference_ticket: id },
        ['name', 'content', 'creation'],
        { orderBy: 'creation asc' },
      )
      return rows.map((c) => ({
        id: str(c, 'name'),
        text: htmlToText(str(c, 'content')),
        at: str(c, 'creation'),
      }))
    })
  }

  // A comment and nothing else: the same governed, audited write as `postThread`, without its
  // attachments and its full ticket re-read (whose title translation is a model call on a cache miss).
  // For the unattended sweep, which only needs the comment to exist.
  // `async` so the language guard's refusal arrives as a rejection like every other failure here.
  async postPlainComment(identity: Identity, id: string, text: string): Promise<void> {
    const owner = this.sourceFor(id)
    if (owner) return owner.postPlainComment(identity, id, text)
    assertWritableProse({ comment: text })
    return this.governWrite(
      { identity, action: 'relay.thread.post', write: true, target: id },
      async () => {
        const client = await this.frappe.forIdentity(identity)
        // Who said it, best-effort, for the reason `postThread` gives.
        let commentedBy = ''
        try {
          commentedBy = await client.whoAmI()
        } catch (err) {
          this.logger.warn(`whoAmI failed while commenting on ${id}: ${errorMessage(err)}`)
        }
        await client.createDoc(HD_COMMENT, {
          reference_ticket: id,
          content: text,
          ...(commentedBy ? { commented_by: commentedBy } : {}),
        })
      },
    )
  }
}
