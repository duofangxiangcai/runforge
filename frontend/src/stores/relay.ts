import { defineStore } from 'pinia'
import { ApiError } from '@/api'
import { demoToken } from '@/agent/runStatus'
import type {
  ClarifyRoundResult,
  ClarifyTurn,
  CreateTicketInput,
  TicketProject,
  ListTicketsOptions,
  Lang,
  PostThreadInput,
  PostThreadResult,
  RelayService,
  RelayStatusOption,
  RelayTicket,
  RelayTicketTypeOption,
  TicketDigest,
  TicketTranslation,
  SetAssigneesInput,
  SetStatusInput,
  Suggestion,
  TicketSource,
  UpdateTicketInput,
  WriteLang,
} from '@/relay/contract'
import { createRelayService } from '@/relay/provider'
import { useAuthStore } from '@/stores/auth'
import { defaultProviderMode } from '@/providerMode'
import {
  createRequestSequence,
  detach,
  failureMessage,
  settle,
  settleLatest,
  surfaced,
  type SettledNow,
} from '@/utils/asyncGuard'
import {
  isErpnextCredentialMissing,
  isErpnextCredentialRejected,
  isJiraCredentialMissing,
} from '@/relay/credential'

// The relay store (DESIGN-0008 §State). Holds the ticket list + the DocType meta + the selected
// ticket; runs every read and write through the provider seam. The demo binds the in-session mock;
// the real path binds the governed `/api/relay` BFF — the store never knows the difference. Live
// updates (handoff, agent write-back) would poll here behind the same seam.
let service: RelayService | null = null
// The ticket form's workbench projects (`loadTicketProjects`): the newest read wins.
const ticketProjectRequests = createRequestSequence()
// How long a read of them is kept before a form that opens reads them again.
export const TICKET_PROJECTS_TTL_MS = 60_000
function relay(): RelayService {
  service ??= createRelayService(defaultProviderMode, () =>
    demoToken(useAuthStore().currentUser?.username),
  )
  return service
}

// Per ticket, how many times its row has been replaced. A detail read notes it before asking and
// drops its answer if a write replaced the row meanwhile: the picker re-reads as it opens, and that
// read, issued before the pick's write but answered after it, used to paint the old status back.
// Shared in-flight reads, so concurrent callers wait on one request instead of issuing their own.
let listInflight: Promise<void> | null = null
const vocabSequence = createRequestSequence()
// Bumped by forgetIdentity, so a whoAmI answer for a credential that has since changed is dropped.
const identitySequence = createRequestSequence()
let vocabInflight: Promise<void> | null = null
let identitiesInflight: Promise<void> | null = null

const noneMissing = (): Record<TicketSource, boolean> => ({
  erpnext: false,
  jira: false,
  internal: false,
})

// Newest first, id as the tie-break so the order is stable across reads. By `modifiedUtc`, not
// `modified`: ERPNext's `modified` is site-local and the other sources' UTC, so only the UTC time
// compares across them. A row without it (a backend from before the field) falls back to `modified`.
const recency = (t: RelayTicket) => t.modifiedUtc || t.modified
const byRecency = (a: RelayTicket, b: RelayTicket) => {
  if (recency(a) < recency(b)) return 1
  if (recency(a) > recency(b)) return -1
  return a.id.localeCompare(b.id)
}

// "Missing" here means no usable credential: none stored, or (ERPNext) one ERPNext refuses. Either
// way the source cannot be read and only the user can fix it, in Settings.
const credentialMissingFor = (source: TicketSource, error: unknown) => {
  // The built-in source holds no credential, so it can never be missing one.
  if (source === 'internal') return false
  if (source === 'jira') return isJiraCredentialMissing(error)
  return isErpnextCredentialMissing(error) || isErpnextCredentialRejected(error)
}

const credentialRejectedFor = (source: TicketSource, error: unknown) =>
  source === 'erpnext' && isErpnextCredentialRejected(error)

const rowVersion = new Map<string, number>()

// Per ticket, the newest translate request: the reader can pick another language before the first
// answer lands, and only the language asked for last may fill the slot.
const translateRequests = new Map<string, number>()
let translateCounter = 0

// Runs one write with `busy` raised for as long as ANY write is out: a boolean cleared by whichever
// write finished first re-enabled every control bound to it while another was still running.
async function whileBusy<T>(
  store: { busy: boolean; writesInFlight: number },
  write: () => Promise<T>,
): Promise<T> {
  store.writesInFlight += 1
  store.busy = true
  try {
    return await write()
  } finally {
    store.writesInFlight -= 1
    store.busy = store.writesInFlight > 0
  }
}

// One detail read, dropped if a write to the same ticket landed while it was in flight (the write's
// answer is newer). A module function rather than a store action: it deliberately lets the read's
// failure propagate to its two callers, which keep the row they have.
async function readRow(store: { upsert(ticket: RelayTicket): void }, id: string) {
  const before = rowVersion.get(id) ?? 0
  const ticket = await relay().get(id)
  if ((rowVersion.get(id) ?? 0) === before) store.upsert(ticket)
}

// Records a detail read's outcome under the ticket id instead of swallowing a failure: the list row
// stays (it is all there is), but the view can say the rest could not be read and offer a retry.
function recordDetail(
  store: { detailErrors: Record<string, string> },
  id: string,
  outcome: SettledNow<void>,
) {
  if (outcome.status === 'ok') delete store.detailErrors[id]
  else store.detailErrors[id] = outcome.message
}

const DETAIL_FAILED = 'Failed to read the ticket'

interface RelayState {
  tickets: RelayTicket[]
  // ERPNext's status vocabulary, loaded with everything else. Empty until load() — a view that offers
  // a status picker renders nothing to pick before then, which is the honest state.
  // Of the first available source; the per-source lists below are what a source-aware picker reads.
  statuses: RelayStatusOption[]
  // ERPNext's ticket-type vocabulary. Empty means "not known" rather than "there are none": the
  // create form then falls back to this build's types (RELAY_TYPES).
  ticketTypes: RelayTicketTypeOption[]
  // The trackers this deployment has configured, from the BFF. Empty until the first load().
  sources: TicketSource[]
  // The same two vocabularies per source, for every source whose credential works.
  statusesBySource: Partial<Record<TicketSource, RelayStatusOption[]>>
  ticketTypesBySource: Partial<Record<TicketSource, RelayTicketTypeOption[]>>
  // Ticket id -> its prose in one language, once somebody has asked for it. Display only: an edit
  // always goes to the text ERPNext holds, never to what is in here. Kept per ticket rather than for
  // the selected one alone so moving back to a ticket you already translated is instant.
  translations: Record<string, TicketTranslation>
  // Per ticket, like the translations. Not persisted: a reload starts empty, which is correct — the
  // digest is derived from the description, and nothing here can promise the description has not
  // moved since.
  digests: Record<string, TicketDigest>
  digesting: boolean
  translating: boolean
  // Whether a draft is being rendered into a storable language right now. Its own flag rather than
  // `translating`: that one drives the reading panel, and a spinner on the panel while somebody is
  // translating what they are typing would point at the wrong thing.
  translatingDraft: boolean
  selectedId: string | null
  loading: boolean
  busy: boolean
  // How many writes / translations are out; `busy` and `translating` are these counts above zero.
  writesInFlight: number
  translatesInFlight: number
  // The id whose detail read (comments, files) is in flight. Until it lands the list row is all there
  // is, and empty files or an empty thread on it are not facts yet.
  detailLoadingId: string | null
  // Ticket id -> why its detail read failed. While one is set, the comments and files on the row are
  // the list's empty ones, not facts; cleared by the next successful read.
  detailErrors: Record<string, string>
  // The list read used to have only a `try`/`finally`; a caller that did not catch could leave a
  // failed read as an unhandled rejection and an inbox that looked empty. Failures land here so
  // every page can show why the list is empty.
  error: string | null
  // Per source, whether a read failed because the user has stored no credential for it: a cause only
  // they can fix, in Settings, which a page then names instead of showing the bare status line.
  credentialMissing: Record<TicketSource, boolean>
  // Of those, the sources whose stored credential the tracker refused, as against none being stored.
  credentialRejected: Record<TicketSource, boolean>
  // Who the signed-in user is in each source (an ERPNext email, a Jira account id, a Workbench
  // login). A source that could not answer has no entry; loadIdentities asks it again.
  meBySource: Partial<Record<TicketSource, string>>
  // The workbench projects a ticket can name (`loadTicketProjects`), empty until read or when none.
  ticketProjects: TicketProject[]
  ticketProjectsLoaded: boolean
  // When they were last read (epoch ms), so a form opened after `TICKET_PROJECTS_TTL_MS` reads again.
  ticketProjectsReadAt: number
  // The sources whose tickets can carry a workbench project, read with the projects.
  projectSources: TicketSource[]
}

export const useRelayStore = defineStore('relay', {
  state: (): RelayState => ({
    tickets: [],
    statuses: [],
    ticketTypes: [],
    sources: [],
    statusesBySource: {},
    ticketTypesBySource: {},
    translations: {},
    translating: false,
    digests: {} as Record<string, TicketDigest>,
    digesting: false,
    translatingDraft: false,
    selectedId: null,
    loading: false,
    error: null,
    credentialMissing: noneMissing(),
    credentialRejected: noneMissing(),
    meBySource: {},
    ticketProjects: [],
    ticketProjectsLoaded: false,
    ticketProjectsReadAt: 0,
    projectSources: [],
    busy: false,
    writesInFlight: 0,
    translatesInFlight: 0,
    detailLoadingId: null,
    detailErrors: {},
  }),

  getters: {
    selected: (s): RelayTicket | null => s.tickets.find((t) => t.id === s.selectedId) ?? null,
    availableSources: (s): TicketSource[] => s.sources.filter((src) => !s.credentialMissing[src]),
    // meBySource plus the ERPNext email the session may already hold on the auth store.
    myIdentities: (s): Partial<Record<TicketSource, string>> => {
      const me = { ...s.meBySource }
      const email = useAuthStore().currentUser?.email
      if (email) me.erpnext = email
      return me
    },
    allCredentialsMissing: (s): boolean =>
      s.sources.length > 0 && s.sources.every((src) => s.credentialMissing[src]),
  },

  actions: {
    recordFailure(message: string, error: unknown) {
      this.error = message
      // Flags only go up here: a read that failed for one source must not clear what another
      // source's read already flagged.
      if (isErpnextCredentialMissing(error)) this.credentialMissing.erpnext = true
      if (isErpnextCredentialRejected(error)) {
        this.credentialMissing.erpnext = true
        this.credentialRejected.erpnext = true
      }
      if (isJiraCredentialMissing(error)) this.credentialMissing.jira = true
    },

    // The ticket list alone. Concurrent callers share one request: a Home card mounts before Home's
    // own fan-out runs, and both used to read the list.
    load(opts?: ListTicketsOptions): Promise<void> {
      listInflight ??= this.readTickets(opts).finally(() => (listInflight = null))
      return listInflight
    },

    // What Home shows: the open tickets, uncapped. The side filter is client-side, so a limit
    // could silently drop the user's own tickets; open tickets are the working set.
    loadInbox(): Promise<void> {
      return this.load({ open: true })
    },

    // One list read per source, merged. A source without a credential is flagged and left out; any
    // other failure of one source is surfaced as the error but keeps the other source's rows. Only
    // when no source answered at all does the read reject, so callers that await it still see it.
    async readTickets(opts?: ListTicketsOptions) {
      this.loading = true
      this.error = null
      this.credentialMissing = noneMissing()
      this.credentialRejected = noneMissing()
      try {
        const sources = await surfaced(
          () => relay().listSources(),
          'Failed to load the relay tickets',
          (message, error) => this.recordFailure(message, error),
        )
        this.sources = sources
        const results = await Promise.allSettled(
          sources.map((source) => relay().list({ ...opts, source })),
        )
        const rows: RelayTicket[] = []
        const reasons: { source: TicketSource; reason: unknown }[] = []
        results.forEach((result, i) => {
          if (result.status === 'fulfilled') rows.push(...result.value)
          else reasons.push({ source: sources[i], reason: result.reason })
        })
        for (const { source, reason } of reasons) {
          if (credentialMissingFor(source, reason)) this.credentialMissing[source] = true
          if (credentialRejectedFor(source, reason)) this.credentialRejected[source] = true
        }
        // Retry any identity that failed before; sources without a credential are not available
        // and so not asked. Never rejects.
        detach(this.loadIdentities())
        const answered = reasons.length < sources.length
        if (answered) this.tickets = rows.toSorted(byRecency)
        const failure = reasons.find((r) => !credentialMissingFor(r.source, r.reason)) ?? reasons[0]
        // A missing credential alone is not an error while another source answered: the page says
        // which source needs setup from the flag, and the working source's rows are the content.
        if (failure && (!answered || !credentialMissingFor(failure.source, failure.reason))) {
          this.error = failureMessage(failure.reason, 'Failed to load the relay tickets')
          if (!answered) throw failure.reason
        }
      } finally {
        this.loading = false
      }
    },

    // The vocabularies the ticket page and its create form need (statuses, ticket types), read once
    // and kept. Home never calls it.
    loadVocab(): Promise<void> {
      if (this.statuses.length) return Promise.resolve()
      vocabInflight ??= this.readVocab().finally(() => (vocabInflight = null))
      return vocabInflight
    },

    async readVocab() {
      const token = vocabSequence.begin()
      this.error = null
      this.credentialMissing = noneMissing()
      this.credentialRejected = noneMissing()
      // The ticket types are the one tolerated read here. Reading `HD Ticket Type` is a permission
      // of its own in ERPNext, and losing it must not cost the user the page as well: the create
      // form still has this build's types to fall back on, and the detail panel still shows
      // each ticket's own type. The statuses stay intolerant on purpose: nothing stands in for them,
      // so an empty picker would be a lie about what the instance holds. The one exception is a
      // source whose credential is missing: it is flagged and skipped, so the other source's
      // vocabulary still loads.
      const [sources, vocab] = await surfaced(
        async () => {
          const sources = this.sources.length ? this.sources : await relay().listSources()
          return [
            sources,
            await Promise.all(
              sources.map(async (source) => {
                try {
                  const statuses = await relay().listStatuses(source)
                  const types = await relay()
                    .listTicketTypes(source)
                    .catch(() => [] as RelayTicketTypeOption[])
                  return { source, statuses, types }
                } catch (error) {
                  if (credentialMissingFor(source, error)) {
                    this.credentialMissing[source] = true
                    if (credentialRejectedFor(source, error)) this.credentialRejected[source] = true
                    return { source, error }
                  }
                  throw error
                }
              }),
            ),
          ] as const
        },
        'Failed to load the relay tickets',
        (message, error) => this.recordFailure(message, error),
      )
      if (!vocabSequence.isCurrent(token)) return
      const loaded = vocab.flatMap((v) => ('error' in v ? [] : [v]))
      if (loaded.length === 0 && vocab.length > 0) {
        const error = (vocab[0] as { error: unknown }).error
        this.error = failureMessage(error, 'Failed to load the relay tickets')
        throw error
      }
      this.sources = sources
      this.statusesBySource = Object.fromEntries(loaded.map((v) => [v.source, v.statuses]))
      this.ticketTypesBySource = Object.fromEntries(loaded.map((v) => [v.source, v.types]))
      this.statuses = loaded[0]?.statuses ?? []
      this.ticketTypes = loaded[0]?.types ?? []
    },

    // Selecting shows the (lean) list row immediately, then refreshes it from the provider's detail
    // read — the real BFF list omits the clarification thread; only get() carries it. A failed
    // detail read keeps the list row (the panel still renders what we have). Re-selecting the same
    // id is a no-op: the upsert below replaces the row object, which makes el-table re-emit
    // current-change — without this guard that feedback loops into endless detail reads.
    async select(id: string | null) {
      if (id === this.selectedId) return
      this.selectedId = id
      if (!id) return
      this.detailLoadingId = id
      try {
        recordDetail(this, id, await settle(() => readRow(this, id), DETAIL_FAILED))
      } finally {
        if (this.detailLoadingId === id) this.detailLoadingId = null
      }
    },

    // Re-read the selected ticket from the provider. `select` is a no-op for the id already shown, so
    // a row that changed in ERPNext since it was loaded (the status picker showed Accepted for an
    // Open ticket) stays stale until something forces a read; the picker calls this when it opens.
    async refreshSelected() {
      if (!this.selectedId) return
      const id = this.selectedId
      recordDetail(this, id, await settle(() => readRow(this, id), DETAIL_FAILED))
    },

    // The retry behind a recorded detail error.
    async retryDetail(id: string) {
      this.detailLoadingId = id
      try {
        recordDetail(this, id, await settle(() => readRow(this, id), DETAIL_FAILED))
      } finally {
        if (this.detailLoadingId === id) this.detailLoadingId = null
      }
    },

    // Fetch a ticket's prose in one language, for reading. Held under the ticket id, with the
    // language it is in (callers compare it with the one they show). Every call asks the server, whose
    // own cache makes a repeat cheap. A failure leaves nothing behind so the panel keeps showing the
    // text ERPNext holds rather than a half-translated mixture.
    async translate(id: string, lang: Lang): Promise<void> {
      const request = ++translateCounter
      translateRequests.set(id, request)
      this.translatesInFlight += 1
      this.translating = true
      try {
        const translation = await relay().translateTicket(id, lang)
        if (translateRequests.get(id) === request) this.translations[id] = translation
      } finally {
        // Down only when the last translation settles, for the same reason as `whileBusy`.
        this.translatesInFlight -= 1
        this.translating = this.translatesInFlight > 0
      }
    },

    // Turn the drafts still sitting in the author's text boxes into a language a ticket can be stored
    // in. Nothing is kept here: the answers belong in the boxes the author is looking at, so they can
    // read them and change them before submitting. Storing them would make them look decided.
    async translateDraft(
      texts: Record<string, string>,
      lang: WriteLang,
    ): Promise<Record<string, string>> {
      this.translatingDraft = true
      try {
        return await relay().translateDraft(texts, lang)
      } finally {
        this.translatingDraft = false
      }
    },

    // Pull "what is this ticket asking for" out of the description.
    //
    // Always calls: there is no cache check here on purpose. The answer is kept under the ticket id
    // so a caller that wants to re-show the last one can, but deciding whether the last one is still
    // about the right text belongs to whoever is watching the description — not to this action.
    //
    // A failure stores nothing and rethrows: the caller shows the error, and the panel keeps showing
    // the description itself rather than a headline that no longer matches it.
    async digest(id: string, lang: Lang): Promise<void> {
      this.digesting = true
      try {
        this.digests[id] = await relay().digestTicket(id, lang)
      } finally {
        this.digesting = false
      }
    },

    // Replace one ticket in place after a write (every write returns the updated ticket — no refetch).
    //
    // Any held translation of it is dropped at the same time. A translation is a snapshot of the
    // ticket as it read when it was taken, and every write here moves the ticket on: a posted comment
    // has no entry in it at all, an edited title has an entry for wording nobody can see any more.
    // Keeping it would leave the newest thing on the panel as the one thing still untranslated.
    //
    // Dropping rather than refreshing, because this store cannot know which language to refresh into
    // — that is the panel's state. The panel re-asks, and the server's own cache makes everything but
    // the changed piece free.
    upsert(ticket: RelayTicket) {
      rowVersion.set(ticket.id, (rowVersion.get(ticket.id) ?? 0) + 1)
      const i = this.tickets.findIndex((t) => t.id === ticket.id)
      if (i >= 0) this.tickets[i] = ticket
      else this.tickets.push(ticket)
      delete this.translations[ticket.id]
    },

    create(input: CreateTicketInput) {
      return whileBusy(this, async () => {
        const created = await relay().create(input)
        this.upsert(created)
        this.selectedId = created.id
        return created
      })
    },

    // Create plus files, in one call the provider keeps atomic-looking. The result's
    // `failedAttachments` is returned rather than stored: the ticket is real either way, and a partial
    // upload is something to tell the submitter once — not a lasting property of the ticket.
    createWithAttachments(input: CreateTicketInput, files: File[], assignees: string[] = []) {
      return whileBusy(this, async () => {
        const result = await relay().createWithAttachments(input, files, assignees)
        this.upsert(result.ticket)
        this.selectedId = result.ticket.id
        return result
      })
    },

    // Bytes for one attachment, fetched through the provider with the caller's credentials (attachments
    // are private in ERPNext). No store state: the view turns the blob into a save and forgets it.
    downloadAttachment(ticketId: string, name: string) {
      return relay().downloadAttachment(ticketId, name)
    },

    // The assignable people for the picker. No store state and no `busy`: this fires on every
    // keystroke while a dialog is open, and flipping a page-wide loading flag that often would make
    // the rest of the form flicker. The caller owns its own pending state.
    searchAgents(q: string, source?: TicketSource) {
      return relay().searchAgents(q, source)
    },

    // The repository picker's feed. Same reasoning as searchAgents above, keystroke for keystroke.
    searchRepos(q: string) {
      return relay().searchRepos(q)
    },

    // The workbench projects the ticket form offers (design record 2026-11-04, §5.1), with the
    // sources that can carry one. Kept for `TICKET_PROJECTS_TTL_MS`: they change on the project page,
    // so a form opened later reads them again, while two pickers opening together share one read. A
    // failed read leaves the list empty, which is the repository-only form, and the next call reads
    // again.
    async loadTicketProjects() {
      if (
        this.ticketProjectsLoaded &&
        Date.now() - this.ticketProjectsReadAt < TICKET_PROJECTS_TTL_MS
      )
        return
      // The create form and the detail panel may both ask at once: the newest read is the one kept.
      const settled = await settleLatest(
        ticketProjectRequests,
        async () => {
          const [projects, sources] = await Promise.all([
            relay().listProjects(),
            relay().listProjectSources(),
          ])
          return { projects, sources }
        },
        'The workbench projects could not be read',
      )
      if (settled.status === 'superseded') return
      if (settled.status === 'ok') {
        this.ticketProjects = settled.value.projects
        this.projectSources = settled.value.sources
        this.ticketProjectsLoaded = true
        this.ticketProjectsReadAt = Date.now()
      } else {
        this.ticketProjects = []
        this.projectSources = []
      }
    },

    // The workbench projects a ticket of `source` can name: none for a source that cannot carry one.
    projectsFor(source: TicketSource): TicketProject[] {
      return this.projectSources.includes(source) ? this.ticketProjects : []
    },

    // Where a ticket opens in its own tracker; null when it has no page there. No store state: the
    // pipeline's ticket page reads it per selected ticket and holds it itself.
    ticketLink(id: string) {
      return relay().ticketLink(id)
    },

    update(input: UpdateTicketInput): Promise<void> {
      return whileBusy(this, async () => {
        try {
          this.upsert(await relay().update(input))
        } catch (error) {
          // 409: the ticket changed since it was read. Show the current one before the caller says so.
          if (error instanceof ApiError && error.status === 409)
            recordDetail(this, input.id, await settle(() => readRow(this, input.id), DETAIL_FAILED))
          throw error
        }
      })
    },

    // Move a ticket to a named status. No legality check anywhere in the path: ERPNext has no state
    // machine, so the only thing that can reject a status is ERPNext not knowing the name.
    setStatus(input: SetStatusInput): Promise<void> {
      return whileBusy(this, async () => this.upsert(await relay().setStatus(input)))
    },

    // Replace a ticket's assignment with exactly these people. The provider sends the whole roster;
    // the diff against ERPNext happens server-side, where the current roster already is.
    setAssignees(input: SetAssigneesInput): Promise<void> {
      return whileBusy(this, async () => this.upsert(await relay().setAssignees(input)))
    },

    // Answers which files did not land so the view can name them. The ticket is upserted either way:
    // the comment is real even when an upload was not.
    postThread(input: PostThreadInput, files: File[] = []): Promise<PostThreadResult> {
      return whileBusy(this, async () => {
        const result = await relay().postThread(input, files)
        this.upsert(result.ticket)
        return result
      })
    },

    // AI form-fill: pass-through to the provider (real BFF or offline heuristic). No store state —
    // the dialog owns the proposal until the human submits.
    suggest(brief: string): Promise<Suggestion> {
      return relay().suggest(brief)
    },

    // AI form-fill's clarify round: pass-through to the provider, same reasoning as suggest() — no
    // store state, the dialog owns the transcript.
    clarifyRound(transcript: ClarifyTurn[], forceFinish = false): Promise<ClarifyRoundResult> {
      return relay().clarifyRound(transcript, forceFinish)
    },

    // Fill meBySource for every available source that has no answer yet. Called on each list read,
    // so a source whose whoAmI failed is asked again at the next trigger (mount, refresh, return
    // from Settings) without a timer; a source with a missing credential is not available and is
    // skipped until that state changes. Never rejects.
    loadIdentities(): Promise<void> {
      if (identitiesInflight) return identitiesInflight
      const token = identitySequence.begin()
      const run = Promise.all(
        this.availableSources
          .filter((source) => !this.meBySource[source])
          .map(async (source) => {
            try {
              const me = await this.whoAmI(source)
              if (!identitySequence.isCurrent(token)) return
              this.meBySource[source] = me
              if (source === 'erpnext') useAuthStore().setEmail(me)
            } catch {
              // Unknown stays unknown; the next list read asks again.
            }
          }),
      )
        .then(() => undefined)
        .finally(() => {
          if (identitiesInflight === run) identitiesInflight = null
        })
      identitiesInflight = run
      return run
    },

    // A source's credential was saved or cleared in Settings: its "me" may now be somebody else.
    // Forget it, and drop any answer still in flight; the next list read asks again.
    forgetIdentity(source: TicketSource): void {
      identitySequence.begin()
      identitiesInflight = null
      delete this.meBySource[source]
    },

    // The signed-in user's ERPNext identity: pass-through to the provider, same reasoning as
    // suggest()/clarifyRound() — no store state, the caller decides what to do with it (or the
    // rejection, if no ERPNext credential is configured).
    whoAmI(source?: TicketSource): Promise<string> {
      return relay().whoAmI(source)
    },
  },
})
