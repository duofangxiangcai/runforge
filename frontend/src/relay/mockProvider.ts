// The **mock provider** (DESIGN-0008 §`mock | real` seam) — the demo default. An in-session store
// realizing the `RelayService` contract: it seeds a few trilingual tickets + the DocType meta, and
// re-checks every guarded write through the *same* pure state machine the UI consults, so a bad write
// is impossible even in the demo (the connector + Frappe Workflow do this for real). No network, no
// model, no persistence across reloads (DESIGN-0008 §Demo discipline).

import type {
  AgentOption,
  RepoOption,
  RepoSearchResult,
  TicketProject,
  ClarifyRoundResult,
  ClarifyTurn,
  CreateTicketInput,
  CreateWithAttachmentsResult,
  Lang,
  PostThreadInput,
  PostThreadResult,
  RelayService,
  RelayStatus,
  RelayStatusOption,
  RelayTicketTypeOption,
  TicketDigest,
  TicketTranslation,
  RelayTicket,
  SetAssigneesInput,
  SetStatusInput,
  Suggestion,
  TicketSource,
  UpdateTicketInput,
  WriteLang,
} from './contract'
import { isPreviewableImage } from './attachments'
import { hasChinese, stripChinese } from './writeLanguage'
import { suggestFields } from './formFill'
import { isLifecycleLocked } from './lifecycle'

// A fixed clock keeps the demo deterministic (mirrors the backend's clock-injected mocks). Real
// providers stamp from the server's `modified`.
const SEED_AT = '2026-06-08T08:00:00Z'
const SEED_AT_UTC = new Date(SEED_AT).toISOString()

// The `HD Ticket Status` records as the real instance holds them. `category` is Helpdesk's SLA
// classification: `Open` runs the clock, `Resolved` stops it.
// Mirrors an instance whose `HD Ticket Type` records have been set up to match this build's four
// labels — which is the deployment step the real path assumes too (Bug and Question ship with
// Helpdesk; Feature and Spec are created there). Held as data, like the statuses, so the mock
// exercises the same "the vocabulary is fetched, not declared" path the real provider does.
const MOCK_TICKET_TYPES: RelayTicketTypeOption[] = [
  { name: 'Feature' },
  { name: 'Bug' },
  { name: 'Question' },
  { name: 'Spec' },
]

const MOCK_STATUSES: RelayStatusOption[] = [
  { name: 'Open', category: 'Open' },
  { name: 'Accepted', category: 'Open' },
  { name: 'In Dev', category: 'Open' },
  { name: 'In Review', category: 'Open' },
  { name: 'Done', category: 'Resolved' },
  { name: 'Cancelled', category: 'Resolved' },
]

// The demo's copy of the server's write-language rule (backend `write-language.ts`): a ticket is
// stored in English or German, never in Chinese. Mirrored here for the same reason the lifecycle lock
// is — a write the real path refuses must be impossible in the demo too, or the demo teaches the
// wrong thing. Answers a rejected promise rather than throwing, so it composes with the other guards.
function refuseChinese<T>(fields: Record<string, string | undefined>): Promise<T> | null {
  const offending = Object.entries(fields)
    .filter(([, text]) => hasChinese(text))
    .map(([name]) => name)
  if (offending.length === 0) return null
  return Promise.reject(
    new Error(
      `Tickets are stored in English or German — translate first (${offending.join(', ')}).`,
    ),
  )
}

function seedTickets(): RelayTicket[] {
  return [
    {
      id: 'DECN-0001',
      source: 'erpnext',
      title: {
        en: 'Add SEPA mandate export to the billing run',
        de: 'SEPA-Mandatsexport zum Abrechnungslauf hinzufügen',
        zh: '在计费批处理中加入 SEPA 授权导出',
      },
      description:
        'Export all active SEPA mandates as pain.008 alongside the nightly billing run; rejected mandates go to a retry list.',
      direction: 'DE→CN',
      ticketType: 'Feature',
      status: 'In Dev',
      creator: 'bob',
      requirementRef: 'REQ-0042',
      repo: 'example/ai-workbench',
      attachedDiagram: 'diagram://DECN-0001/sequence',
      attachments: [],
      assignees: [],
      thread: [
        {
          side: 'DE',
          author: 'bob',
          source: 'user',
          lang: 'en',
          text: 'Spec finalised; ready for CN implementation.',
          at: '2026-06-07T09:00:00Z',
        },
        {
          side: 'CN',
          author: 'alice',
          source: 'user',
          lang: 'zh',
          text: '已开始开发，预计两天内提交 MR。',
          at: '2026-06-07T11:30:00Z',
        },
      ],
      // Shaped like the real thing: ERPNext's naive 'YYYY-MM-DD HH:MM:SS' stamps, comment bodies
      // already flattened to text, one comment carrying a file, and one event written by our own
      // sweep — the demo has to exercise the attachment and the system badge, or those branches are
      // only ever seen against a live instance.
      comments: [
        {
          id: 'mock-c1',
          author: 'bob@example.com',
          authorName: 'Bob Example',
          text: 'Spec finalised; ready for CN implementation.',
          at: '2026-06-07 09:00:00',
          pinned: false,
          attachments: [
            {
              name: 'mock-cf1',
              fileName: 'sepa-mapping.png',
              size: 84_000,
              isImage: true,
              at: '2026-06-07 09:00:05',
            },
          ],
        },
        {
          id: 'mock-c2',
          author: 'alice@example.com',
          authorName: 'Alice Example',
          text: '已开始开发，预计两天内提交 MR。',
          at: '2026-06-07 11:30:00',
          pinned: false,
          attachments: [],
        },
      ],
      activity: [
        {
          id: 'mock-h1',
          actor: 'bob@example.com',
          actorName: 'Bob Example',
          action: 'set status to Accepted',
          at: '2026-06-07 10:15:00',
          bySystem: false,
        },
        {
          id: 'mock-h2',
          actor: 'workflow-sweep-bot@example.com',
          actorName: 'Workflow Sweep Bot',
          action: 'set status to In Dev',
          at: '2026-06-08 06:00:00',
          bySystem: true,
        },
      ],
      linkedMrs: [
        {
          url: 'https://gitlab.example.com/billing/-/merge_requests/42',
          iid: '42',
          merged: false,
          at: '2026-06-08T07:10:00Z',
        },
      ],
      modified: SEED_AT,
      modifiedUtc: SEED_AT_UTC,
    },
    {
      id: 'DECN-0002',
      source: 'erpnext',
      title: {
        en: 'Clarify rounding rule for multi-currency invoices',
        de: 'Rundungsregel für Mehrwährungsrechnungen klären',
        zh: '澄清多币种发票的舍入规则',
      },
      description: '',
      direction: 'CN→DE',
      ticketType: 'Question',
      status: 'Open',
      creator: 'alice',
      requirementRef: 'REQ-0051',
      repo: 'example/ai-workbench',
      attachedDiagram: '',
      attachments: [],
      assignees: [],
      thread: [],
      comments: [],
      activity: [],
      linkedMrs: [],
      modified: SEED_AT,
      modifiedUtc: SEED_AT_UTC,
    },
    {
      id: 'DECN-0003',
      source: 'erpnext',
      title: {
        en: 'Nightly job retry policy specification',
        de: 'Spezifikation der Wiederholungsstrategie für Nachtläufe',
        zh: '夜间任务重试策略规格',
      },
      description: '',
      direction: 'DE→CN',
      ticketType: 'Spec',
      status: 'Done',
      creator: 'bob',
      requirementRef: 'REQ-0033',
      repo: '',
      attachedDiagram: '',
      attachments: [],
      assignees: [],
      thread: [],
      comments: [],
      activity: [],
      linkedMrs: [
        {
          url: 'https://gitlab.example.com/jobs/-/merge_requests/19',
          iid: '19',
          merged: true,
          at: '2026-06-05T16:00:00Z',
        },
      ],
      modified: SEED_AT,
      modifiedUtc: SEED_AT_UTC,
    },
    // The one Jira ticket, so the demo's merged list shows both sources.
    {
      id: 'WB-1',
      source: 'jira',
      title: {
        en: 'Add a retry list for rejected SEPA mandates',
        de: 'Wiederholungsliste für abgelehnte SEPA-Mandate ergänzen',
        zh: '为被拒绝的 SEPA 授权添加重试列表',
      },
      description: '',
      direction: 'DE→CN',
      ticketType: 'Feature',
      status: 'Open',
      creator: 'bob',
      requirementRef: '',
      repo: '',
      attachedDiagram: '',
      attachments: [],
      assignees: [],
      thread: [],
      comments: [],
      activity: [],
      linkedMrs: [],
      modified: SEED_AT,
      modifiedUtc: SEED_AT_UTC,
    },
    // The one internal ticket, so the demo's merged list shows all three sources.
    {
      id: 'AIWB-1',
      source: 'internal',
      title: {
        en: 'Add a retry list for rejected SEPA mandates',
        de: 'Wiederholungsliste für abgelehnte SEPA-Mandate ergänzen',
        zh: '为被拒绝的 SEPA 授权添加重试列表',
      },
      description: '',
      direction: 'DE→CN',
      ticketType: 'Feature',
      status: 'Open',
      creator: 'bob',
      requirementRef: '',
      repo: '',
      attachedDiagram: '',
      attachments: [],
      assignees: [],
      thread: [],
      comments: [],
      activity: [],
      linkedMrs: [],
      modified: SEED_AT,
      modifiedUtc: SEED_AT_UTC,
    },
  ]
}

export class MockRelayService implements RelayService {
  private tickets: RelayTicket[]
  private seq = 3
  private fileSeq = 0
  private activitySeq = 0
  private clock = 0
  // Uploaded bytes, keyed by the docname the ticket's `Attachment` carries. Held in memory only, so a
  // reload loses them along with the rest of the demo store (DESIGN-0008 §Demo discipline) — the point
  // is that a demo file never leaves the session.
  private readonly fileBytes = new Map<string, Blob>()

  constructor() {
    this.tickets = seedTickets()
  }

  // A monotonic in-session `modified` stamp so optimistic-concurrency checks behave like Frappe's
  // (a save with a stale stamp is rejected) without depending on wall-clock time.
  private stamp(): string {
    this.clock += 1
    return `${SEED_AT}#${this.clock}`
  }

  // A write: a new `modified` stamp, and a `modifiedUtc` one second per tick past the seed time, so
  // the store's cross-source sort sees the change as the real UTC time would.
  private touch(t: RelayTicket): void {
    t.modified = this.stamp()
    t.modifiedUtc = new Date(Date.parse(SEED_AT) + this.clock * 1000).toISOString()
  }

  // Throws, so every public method that calls it is `async`: a missing ticket then reaches the caller
  // as a rejected promise, the way the fetch provider reports a 404, instead of a synchronous throw.
  private find(id: string): RelayTicket {
    const t = this.tickets.find((x) => x.id === id)
    if (!t) {
      throw new Error(`Relay ticket not found: ${id}`)
    }
    return t
  }

  listSources(): Promise<TicketSource[]> {
    return Promise.resolve(['erpnext', 'jira', 'internal'])
  }

  list(opts?: { source?: TicketSource }): Promise<RelayTicket[]> {
    const rows = opts?.source ? this.tickets.filter((t) => t.source === opts.source) : this.tickets
    return Promise.resolve(rows.map(clone))
  }

  async get(id: string): Promise<RelayTicket> {
    return clone(this.find(id))
  }

  create(input: CreateTicketInput): Promise<RelayTicket> {
    const refused = refuseChinese<RelayTicket>({
      title: input.title.en,
      description: input.description,
    })
    if (refused) return refused
    this.seq += 1
    const source = input.source ?? 'erpnext'
    const ticket: RelayTicket = {
      id: mockTicketId(source, this.seq),
      source,
      title: { ...input.title },
      description: input.description ?? '',
      direction: input.direction ?? 'DE→CN',
      ticketType: input.ticketType,
      status: 'Open',
      // The demo's one author; the owner pair it used to be picked from is gone.
      creator: 'bob',
      requirementRef: input.requirementRef ?? '',
      repo: input.repo ?? '',
      project: input.project ?? '',
      line: input.line ?? '',
      attachedDiagram: input.attachedDiagram ?? '',
      attachments: [],
      assignees: [],
      thread: [],
      comments: [],
      activity: [],
      linkedMrs: [],
      modified: '',
      modifiedUtc: '',
    }
    this.touch(ticket)
    this.tickets = [...this.tickets, ticket]
    return Promise.resolve(clone(ticket))
  }

  // Create, then attach — the same order the real provider is forced into (a Frappe `File` row points
  // at an existing document, so there is no primary key to attach to until the ticket is inserted). The
  // demo keeps the bytes in a Map instead of uploading, which is why nothing can land in
  // `failedAttachments` here: the real failure mode being reported is a network/size rejection from
  // ERPNext, and there is no ERPNext in this path.
  async createWithAttachments(
    input: CreateTicketInput,
    files: File[],
    assignees: string[],
  ): Promise<CreateWithAttachmentsResult> {
    const created = await this.create(input)
    const t = this.find(created.id)
    // Assignment lands in one step here. The real provider has to call ERPNext after the insert for the
    // same reason it uploads after the insert (a ToDo points at a saved document), but nothing in demo
    // mode can refuse, which is why `failedAssignees` is always empty on this path.
    this.recordAssignment(t, assignees, [])
    t.assignees = [...assignees]
    for (const file of files) {
      this.fileSeq += 1
      const name = `mock-file-${this.fileSeq}`
      this.fileBytes.set(name, file)
      t.attachments = [
        ...t.attachments,
        {
          name,
          fileName: file.name,
          size: file.size,
          // Mirrors the server's call, including that an SVG lists as a plain file.
          isImage: isPreviewableImage(file.name),
          at: this.stamp(),
        },
      ]
    }
    this.touch(t)
    return { ticket: clone(t), failedAttachments: [], failedAssignees: [] }
  }

  // Scoped to the owning ticket, like the real download proxy: holding a file's docname is not by
  // itself authority to read it, so the file must actually be attached to the ticket being asked about.
  async downloadAttachment(ticketId: string, name: string): Promise<Blob> {
    const t = this.find(ticketId)
    if (!t.attachments.some((a) => a.name === name)) {
      throw new Error(`File ${name} is not attached to ${ticketId}`)
    }
    const bytes = this.fileBytes.get(name)
    if (!bytes) {
      throw new Error(`File ${name} has no stored bytes`)
    }
    return bytes
  }

  // The demo has no workbench project that takes tickets, so its form is the repository picker.
  listProjects(): Promise<TicketProject[]> {
    return Promise.resolve([])
  }

  listProjectSources(): Promise<TicketSource[]> {
    return Promise.resolve(['erpnext'])
  }

  // Demo stand-in for the GitLab project search. Filtered here rather than in the view for the same
  // reason as searchAgents below: the picker always asks the provider and renders what comes back, so
  // demo and real differ in the answer, never in the flow.
  searchRepos(q: string): Promise<RepoSearchResult> {
    const needle = q.trim().toLowerCase()
    return Promise.resolve({
      configured: true,
      projects: MOCK_REPOS.filter(
        (r) =>
          needle === '' ||
          r.path.toLowerCase().includes(needle) ||
          r.name.toLowerCase().includes(needle),
      ),
    })
  }

  // Demo stand-in for ERPNext's HD Agent roster. Filtered here rather than in the view so the picker
  // behaves the same against mock and real: it always asks the provider and renders what comes back,
  // and the search is a plain substring match over the same two fields the real search covers.
  searchAgents(q: string): Promise<AgentOption[]> {
    const needle = q.trim().toLowerCase()
    const hits = MOCK_AGENTS.filter(
      (a) =>
        needle === '' ||
        a.value.toLowerCase().includes(needle) ||
        (a.description ?? '').toLowerCase().includes(needle),
    )
    // The real search asks ERPNext for one page; matching that here keeps a demo from looking roomier
    // than production.
    return Promise.resolve(hits.slice(0, 10).map((a) => ({ ...a })))
  }

  async update(input: UpdateTicketInput): Promise<RelayTicket> {
    const refused = refuseChinese<RelayTicket>({
      title: input.patch?.title,
      description: input.patch?.description,
    })
    if (refused) return refused
    const t = this.find(input.id)
    // Optimistic concurrency: a stale `modified` loses (DESIGN-0008 §concurrency — Frappe native).
    if (t.modified !== input.modified) {
      throw new Error(`Ticket ${input.id} changed since you loaded it — reload.`)
    }
    // Lifecycle lock: the requirement core is frozen once the status leaves Open (DESIGN-0008
    // §Lifecycle lock).
    if (isLifecycleLocked(t.status)) {
      throw new Error(`Ticket ${input.id} is locked (status ${t.status}).`)
    }
    // `title` is lifted out before the merge: the patch carries the one real title as a string, while
    // the ticket carries three languages. A blind `Object.assign` would drop a bare string where the
    // trilingual object belongs and every `title[lang]` read after it would come back undefined.
    //
    // All three languages take the new text because that is what the real path answers with when it
    // cannot translate — the mock has no translator, and inventing a German rendering here would be
    // pretending to a capability the demo does not have.
    //
    // A key present with `undefined` (legal in a `Partial`) is skipped rather than copied: assigned
    // as is, `{ description: undefined }` would leave the ticket breaking its own type.
    const { title, ...rest } = input.patch
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) Object.assign(t, { [key]: value })
    }
    this.touch(t)
    if (typeof title === 'string') {
      t.title = { de: title, en: title, zh: title }
    }
    return clone(t)
  }

  // Mirrors the `HD Ticket Status` records the real instance carries, categories included. Kept here
  // rather than derived from a status union so the mock exercises the same "vocabulary is data" path
  // the real provider does.
  listStatuses(_source?: TicketSource): Promise<RelayStatusOption[]> {
    return Promise.resolve(MOCK_STATUSES.map((s) => ({ ...s })))
  }

  // The demo's stand-in for the model. The seeded tickets carry real trilingual titles, so the title
  // is answered properly; the explanation and the comments are tagged with the language asked for
  // rather than rewritten, because inventing German prose offline would be pretending to a capability
  // the demo does not have — and a silent echo would make the button look broken.
  async translateTicket(id: string, lang: Lang): Promise<TicketTranslation> {
    const t = this.find(id)
    const tag = (text: string) => (text ? `[${lang}] ${text}` : '')
    return {
      lang,
      title: t.title[lang] || t.title.en,
      description: tag(t.description),
      comments: Object.fromEntries(t.comments.map((c) => [c.id, tag(c.text)])),
    }
  }

  // Demo's stand-in for the model. It cannot actually read the description, so it does the one honest
  // thing available offline: takes the first sentence as the headline and the remaining lines as the
  // todos. Derived from the live description rather than seeded, so editing the description here
  // changes the digest the way it does against a real model — a canned answer would keep reading the
  // same after an edit and make the feature look broken.
  async digestTicket(id: string, lang: Lang): Promise<TicketDigest> {
    const t = this.find(id)
    // Description first, then the thread — the same order and the same reason as the real path: what a
    // ticket asks for moves in its comments, so a digest that read only the description would answer a
    // different question here than it does against a real model.
    const lines = [...t.description.trim().split(/\n+/), ...t.comments.map((c) => c.text)]
      .map((l) => l.trim())
      .filter(Boolean)
    if (lines.length === 0) return { headline: '', todos: [] }
    const [first, ...rest] = lines
    // Up to the first terminator that is followed by whitespace. A lookahead rather than a
    // lookbehind: Safari before 16.4 rejects a lookbehind at parse time, which would break the bundle.
    const sentence = /^.*?[.!?。！？](?=\s)/.exec(first)?.[0] || first
    return {
      headline: `[${lang}] ${sentence}`,
      todos: rest,
    }
  }

  listTicketTypes(_source?: TicketSource): Promise<RelayTicketTypeOption[]> {
    return Promise.resolve(MOCK_TICKET_TYPES.map((t) => ({ ...t })))
  }

  // Tagged rather than rewritten, for the same reason `translateTicket` is: inventing German offline
  // would pretend to a capability the demo does not have. The tag is enough for the caller to see that
  // the draft came back changed, which is the behaviour being demonstrated. It also strips the Chinese
  // the author typed, so the demo's write guard lets the result through the way the real one does.
  translateDraft(texts: Record<string, string>, lang: WriteLang): Promise<Record<string, string>> {
    return Promise.resolve(
      Object.fromEntries(
        Object.entries(texts)
          .filter(([, text]) => text.trim())
          .map(([key, text]) => [key, `[${lang}] ${stripChinese(text)}`.trim()]),
      ),
    )
  }

  // Deliberately unguarded — the mock enforces no state machine because ERPNext enforces none. The
  // only rejection is a name ERPNext would not recognise either.
  async setStatus(input: SetStatusInput): Promise<RelayTicket> {
    const t = this.find(input.id)
    if (!MOCK_STATUSES.some((s) => s.name === input.status)) {
      throw new Error(`Unknown status: ${input.status}.`)
    }
    t.status = input.status as RelayStatus
    this.touch(t)
    return clone(t)
  }

  // Replaces the roster wholesale, the same contract the BFF honours. The real path diffs against
  // ERPNext because Frappe has no "set"; here the stored list simply becomes the requested one.
  async setAssignees(input: SetAssigneesInput): Promise<RelayTicket> {
    const t = this.find(input.id)
    const wanted = [...new Set(input.assignees)]
    this.recordAssignment(
      t,
      wanted.filter((u) => !t.assignees.includes(u)),
      t.assignees.filter((u) => !wanted.includes(u)),
    )
    t.assignees = wanted
    this.touch(t)
    return clone(t)
  }

  // Demo's stand-in for the row the BFF inserts once an assignment lands. Assigning writes no history
  // of its own in ERPNext, so without this the feed would be empty here and populated in production —
  // the one difference demo mode exists to avoid.
  private recordAssignment(t: RelayTicket, added: string[], dropped: string[]): void {
    const action = assignmentAction(added, dropped)
    if (action === '') return
    this.activitySeq += 1
    t.activity = [
      ...t.activity,
      {
        id: `mock-assign-${this.activitySeq}`,
        actor: 'alice@example.com',
        actorName: 'Alice Example',
        action,
        at: this.stamp(),
        bySystem: false,
      },
    ]
  }

  // Demo replies land in both places, the way a real one does: the legacy thread, and the comments
  // list the panel actually renders. Files are recorded as attachments on the comment — nothing is
  // stored, but the shape has to match production or the demo would hide the rendering entirely.
  async postThread(input: PostThreadInput, files: File[] = []): Promise<PostThreadResult> {
    const refused = refuseChinese<PostThreadResult>({ comment: input.text })
    if (refused) return refused
    const t = this.find(input.id)
    const at = this.stamp()
    t.thread = [
      ...t.thread,
      {
        side: input.side,
        author: input.author,
        source: input.source,
        lang: input.lang,
        text: input.text,
        at,
      },
    ]
    t.comments = [
      ...t.comments,
      {
        id: `mock-c-${t.comments.length + 1}`,
        author: input.author,
        authorName: input.author,
        text: input.text,
        at,
        pinned: false,
        attachments: files.map((f, i) => ({
          name: `mock-cf-${t.comments.length + 1}-${i}`,
          fileName: f.name,
          size: f.size,
          isImage: isPreviewableImage(f.name),
          at,
        })),
      },
    ]
    this.touch(t)
    // Nothing in demo mode can refuse an upload — the real failure is ERPNext saying no.
    return { ticket: clone(t), failedAttachments: [] }
  }

  // Offline AI form-fill: the deterministic heuristic stands in for the model.
  suggest(brief: string): Promise<Suggestion> {
    return Promise.resolve(suggestFields(brief))
  }

  // Offline clarify: demo mode has no real model, so it never asks a question — mirrors the offline
  // suggest() heuristic above (deterministic, no model call).
  clarifyRound(transcript: ClarifyTurn[]): Promise<ClarifyRoundResult> {
    return Promise.resolve({
      phase: 'done',
      clarifiedText: transcript[0]?.text ?? '',
      consistencyCheck: null,
    })
  }

  // Demo mode has no real ERPNext connection to resolve an identity against — the caller (the
  // Tickets view) treats a rejection as "skip caching an email", not an error to surface.
  whoAmI(): Promise<string> {
    return Promise.reject(new Error('No ERPNext connection in demo mode'))
  }

  // Example trackers rather than none, so the demo shows the link it would offer; decided by the
  // ticket's own source, an internal ticket (whose tracker is the Workbench) having none.
  ticketLink(id: string): Promise<string | null> {
    const source = this.tickets.find((t) => t.id === id)?.source
    const ref = encodeURIComponent(id)
    if (source === 'erpnext') return Promise.resolve(`https://erp.example.com/app/hd-ticket/${ref}`)
    if (source === 'jira') return Promise.resolve(`https://example.atlassian.net/browse/${ref}`)
    return Promise.resolve(null)
  }
}

// Stands in for ERPNext's `HD Agent` records. Emails, because that is what an HD Agent's docname is in
// Helpdesk and therefore what an assignment is keyed by — the demo uses the same identity space as
// production so nothing about the picker has to change when the provider swaps.
// Shaped exactly like search_link's hits: the name in `description`, and `label` repeating the
// docname the way HD Agent's does. Demo mode reading a different field than production would hide a
// display bug until it reached ERPNext.
// The id a new demo ticket gets, in the shape its source system numbers tickets.
function mockTicketId(source: TicketSource, seq: number): string {
  if (source === 'jira') return `WB-${seq}`
  if (source === 'internal') return `AIWB-${seq}`
  return `DECN-${String(seq).padStart(4, '0')}`
}

// The sentence the BFF writes into a ticket's history when its roster changes, rebuilt here so demo
// mode shows the same line. ERPNext writes nothing for an assignment on its own — see the BFF's
// `logAssignment` for why both this and the real path have to spell it out.
function assignmentAction(added: string[], dropped: string[]): string {
  const parts: string[] = []
  if (added.length > 0) parts.push(`assigned ${added.join(', ')}`)
  if (dropped.length > 0) parts.push(`unassigned ${dropped.join(', ')}`)
  return parts.join(' & ')
}

// The demo's GitLab projects. Paths in the shape the sweep accepts (`group/project`), because the
// demo is also where somebody first sees what a valid value looks like.
const MOCK_REPOS: RepoOption[] = [
  { path: 'example/ai-workbench', name: 'Example / AI Workbench' },
  { path: 'example/tools/cli', name: 'Example / Tools / CLI' },
  { path: 'example/order-mgr', name: 'Example / Order Manager' },
]

const MOCK_AGENTS: AgentOption[] = [
  { value: 'bob@example.com', description: 'Bob Example', label: 'bob@example.com' },
  { value: 'dave@example.com', description: 'Dave Example', label: 'dave@example.com' },
  { value: 'alice@example.com', description: 'Alice Example', label: 'alice@example.com' },
  { value: 'carol@example.com', description: 'Carol Example', label: 'carol@example.com' },
  { value: 'erin@example.com', description: 'Erin Example', label: 'erin@example.com' },
]

// Defensive deep copy so callers can never mutate the store's tickets in place.
function clone(t: RelayTicket): RelayTicket {
  return {
    ...t,
    title: { ...t.title },
    attachments: t.attachments.map((a) => ({ ...a })),
    assignees: [...t.assignees],
    thread: t.thread.map((m) => ({ ...m })),
    comments: t.comments.map((c) => ({ ...c, attachments: c.attachments.map((a) => ({ ...a })) })),
    activity: t.activity.map((a) => ({ ...a })),
    linkedMrs: t.linkedMrs.map((m) => ({ ...m })),
  }
}
