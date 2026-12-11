import {
  BadRequestException,
  ConflictException,
  GatewayTimeoutException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import {
  FrappeStatusError,
  FrappeTimeoutError,
  type FrappeDoc,
  type FrappeRestClient,
} from '../core/connectors/frappe'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import { isJiraTicketId } from './jira/jira-config'
import { isInternalTicketId } from './internal/internal-config'
import { RelayService } from './relay.service'

// suggest() is governed pass-through; relay.service tests don't exercise the model path.
const fakeSuggest = { suggest: async () => ({}) } as never

const WANG: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }

// Fake translation service: marks titles so we can assert "translated for display".
const titles = {
  translate: async (subject: string) => ({ de: `D:${subject}`, en: subject, zh: `Z:${subject}` }),
  cached: async (subjects: string[]) =>
    new Map(subjects.map((s) => [s, { de: `D:${s}`, en: s, zh: `Z:${s}` }])),
} as never

const fakeClarify = {
  round: async (input: {
    domainContext: string
    transcript: unknown[]
    forceFinish?: boolean
  }) => ({
    phase: 'question' as const,
    question: `ctx:${input.domainContext}`,
  }),
} as never

const fakeTextgenAvailable = { available: () => true } as never
const fakeTextgenUnavailable = { available: () => false } as never

function fakeFrappe() {
  const tickets = new Map<string, FrappeDoc>()
  const comments: FrappeDoc[] = []
  // The HD Ticket Status records, as ERPNext holds them: a name plus the SLA category that says
  // whether the clock runs (`Open`), pauses (`Paused`) or stops (`Resolved`).
  const statuses: FrappeDoc[] = [
    { name: 'Open', category: 'Open' },
    { name: 'Done', category: 'Resolved' },
  ]
  // The HD Ticket Type records. One is disabled, which is how ERPNext retires a type without
  // rewriting the tickets that still point at it — the picker must not offer it.
  const ticketTypes: FrappeDoc[] = [
    { name: 'Bug', disabled: 0 },
    { name: 'Feature', disabled: 0 },
    { name: 'Retired', disabled: 1 },
  ]
  let seq = 0
  const client: FrappeRestClient = {
    async getDoc(_dt, name) {
      const d = tickets.get(String(name))
      // What the HTTP client throws for a document ERPNext does not have.
      if (!d) throw new FrappeStatusError(404, 'ERPNext 404: not found')
      return d
    },
    async listDocs(dt, filters, fields) {
      if (dt === 'HD Ticket Comment') return comments
      if (dt === 'HD Ticket Status') return statuses
      if (dt === 'HD Ticket Type') {
        // Applied rather than ignored: the whole point of the filter is that a disabled type never
        // reaches the client, and a double that hands back everything would assert nothing.
        return ticketTypes.filter((t) =>
          Object.entries(filters ?? {}).every(([k, v]) => t[k] === v),
        )
      }
      const rows = [...tickets.values()]
      // Projected, exactly as Frappe projects: a column the caller did not name does not come back.
      // A double that hands back whole documents makes every "does this read reach that column?"
      // test pass whether or not the column was ever requested — and `listStatuses` names its
      // columns precisely because an unpaged `fields=["*"]` over the whole table is a sizing cliff.
      if (!fields) return rows
      return rows.map((d) => Object.fromEntries(fields.filter((f) => f in d).map((f) => [f, d[f]])))
    },
    async createDoc(dt, doc) {
      if (dt === 'HD Ticket Comment') {
        // Stores exactly what the service sent. It used to stamp `commented_by` itself, which hid
        // the fact that the service never set it — and an unset one is what made our own comments
        // come back authorless from the real instance.
        comments.push({ ...doc, creation: '2026-06-10 07:00:00' })
        return doc
      }
      const name = ++seq
      const created = { ...doc, name, status: 'Open', modified: 'm0' }
      tickets.set(String(name), created)
      return created
    },
    async updateDoc(_dt, name, patch) {
      const cur = tickets.get(String(name)) ?? { name }
      const next = { ...cur, ...patch, modified: 'm1' }
      tickets.set(String(name), next)
      return next
    },
  }
  return {
    client: {
      ...client,
      whoAmI: async () => 'wang@de.example.com',
      // Helpdesk's aggregate, over the same in-memory comments createDoc writes. The double has to
      // answer it because the detail reads go through it now rather than through listDocs — a stub
      // that only knew listDocs would let the thread quietly come back empty.
      getTicketActivities: async () => ({ comments, history: [] }),
    },
    tickets,
  }
}

// Marks each piece with the language asked for, so a test can tell which text reached the translator
// and under which key — the keys are what keep a comment's words from landing under the title.
const fakeTranslations = {
  translate: async (items: { key: string; text: string }[], lang: string) =>
    Object.fromEntries(items.map((i) => [i.key, i.text ? `${lang}:${i.text}` : ''])),
} as never

// Records what it was handed so the tests can prove the service digests the STORED description
// (flattened out of ERPNext's HTML) rather than anything it rebuilt for display.
function fakeDigestService() {
  const calls: Array<{ source: { description: string; comments: string[] }; lang: string }> = []
  const svc = {
    available: () => true,
    digest: async (source: { description: string; comments: string[] }, lang: string) => {
      calls.push({ source, lang })
      return { headline: `${lang}:headline`, todos: [source.description] }
    },
  } as never
  return { svc, calls }
}

const fakeDigest = fakeDigestService().svc

function make(
  overrides: {
    digest?: unknown
    clarify?: unknown
    textgen?: unknown
    translations?: unknown
    titles?: unknown
  } = {},
) {
  const { client } = fakeFrappe()
  const gov = new GovernanceService(new AuditStore())
  gov.registerWrite(
    'relay.ticket.create',
    'relay.ticket.update',
    'relay.ticket.transition',
    'relay.ticket.status',
    'relay.thread.post',
  )
  const svc = new RelayService(
    { forIdentity: async () => client } as never,
    gov,
    (overrides.titles ?? titles) as never,
    fakeSuggest,
    (overrides.clarify ?? fakeClarify) as never,
    (overrides.textgen ?? fakeTextgenAvailable) as never,
    (overrides.translations ?? fakeTranslations) as never,
    (overrides.digest ?? fakeDigest) as never,
  )
  return { svc }
}

const CREATE = {
  title: { de: '', en: 'A', zh: '' },
  direction: 'DE→CN' as const,
  ticketType: 'Bug' as const,
}

describe('RelayService (HD Ticket)', () => {
  it('creates an HD Ticket and returns a translated RelayTicket', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, { ...CREATE, title: { de: '', en: 'Bug X', zh: '' } })
    expect(t.id).toBe('1')
    expect(t.title).toEqual({ de: 'D:Bug X', en: 'Bug X', zh: 'Z:Bug X' })
    expect(t.status).toBe('Open')
    expect(t.ticketType).toBe('Bug')
  })

  it('lists tickets with translated titles', async () => {
    const { svc } = make()
    await svc.create(WANG, CREATE)
    const list = await svc.list(WANG)
    expect(list).toHaveLength(1)
    expect(list[0].title.de).toBe('D:A')
  })

  // The cause of a ~65 s ticket page: the list awaited one model translation per uncached title.
  // It now answers from the cache alone and shows the subject where there is no translation yet.
  it('lists without waiting on a title translation, showing the subject on a cache miss', async () => {
    // Writes still translate on the spot; only the list must not. Once the tickets exist, every model
    // call hangs forever — a list that still awaited one would time this test out.
    let modelHangs = false
    const translate = jest.fn(async (subject: string) =>
      modelHangs
        ? new Promise<never>(() => {})
        : { de: `D:${subject}`, en: subject, zh: `Z:${subject}` },
    )
    const { svc } = make({
      titles: {
        translate,
        cached: async (subjects: string[]) =>
          new Map(
            subjects
              .filter((s) => s === 'Cached')
              .map((s) => [s, { de: 'DC', en: 'EC', zh: 'ZC' }]),
          ),
      },
    })
    await svc.create(WANG, { ...CREATE, title: { de: '', en: 'Cached', zh: '' } })
    await svc.create(WANG, { ...CREATE, title: { de: '', en: 'Fresh', zh: '' } })
    modelHangs = true
    translate.mockClear()

    const list = await svc.list(WANG)

    expect(translate).not.toHaveBeenCalled()
    // The stored subject stays the English title, as on every other read.
    expect(list.find((t) => t.id === '1')?.title).toEqual({ de: 'DC', en: 'Cached', zh: 'ZC' })
    expect(list.find((t) => t.id === '2')?.title).toEqual({ de: 'Fresh', en: 'Fresh', zh: 'Fresh' })
  })

  // The text arrives plain and is stored as the HTML that field actually is — escaped, one paragraph
  // per line — so it comes back as HTML too. The reader flattens it; see textToDescriptionHtml.
  it('updates the description via PATCH; an empty patch degrades to a read', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, CREATE)
    const updated = await svc.update(WANG, { id: t.id, patch: { description: 'more detail' } })
    expect(updated.description).toBe('<p>more detail</p>')
    const read = await svc.update(WANG, { id: t.id, patch: {} })
    expect(read.description).toBe('<p>more detail</p>')
  })

  it('refuses an update based on a stale modified with 409 and writes nothing', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, CREATE)
    await svc.update(WANG, { id: t.id, modified: t.modified, patch: { description: 'first' } })
    const err = await svc
      .update(WANG, { id: t.id, modified: t.modified, patch: { description: 'second' } })
      .catch((e) => e)
    expect(err).toBeInstanceOf(ConflictException)
    expect((await svc.update(WANG, { id: t.id, patch: {} })).description).toBe('<p>first</p>')
  })

  it('writes an edited title to the subject and answers with it translated', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, CREATE)
    const updated = await svc.update(WANG, {
      id: t.id,
      modified: t.modified,
      patch: { title: 'Login returns 404' },
    })
    // The fake translator marks each language, which is what shows the write went through the same
    // display-only translation on the way back rather than answering with the raw subject.
    expect(updated.title).toEqual({
      de: 'D:Login returns 404',
      en: 'Login returns 404',
      zh: 'Z:Login returns 404',
    })
  })

  // `subject` is the English copy, so the model is asked only for the two renderings that do not
  // exist yet. Passing its English through instead was a quiet way to lose a title: the panel would
  // show a paraphrase, an edit would start from the paraphrase, and saving would write it back as the
  // real title. This title fake rewrites every language so a paraphrase leaking through is visible.
  it('keeps the stored subject as the English title rather than the model’s rendering', async () => {
    const { svc } = make({
      titles: {
        translate: async (subject: string) => ({
          de: `D:${subject}`,
          en: `E:${subject}`,
          zh: `Z:${subject}`,
        }),
      },
    })
    const t = await svc.create(WANG, {
      ...CREATE,
      title: { de: '', en: 'Login returns 404', zh: '' },
    })

    expect(t.title.en).toBe('Login returns 404')
    expect(t.title.de).toBe('D:Login returns 404')
    expect(t.title.zh).toBe('Z:Login returns 404')
  })

  it('transitions (Mark Done -> Done)', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, CREATE)
    const done = await svc.transition(WANG, { id: t.id, action: 'Mark Done' })
    expect(done.status).toBe('Done')
  })

  it('lists the ERPNext status vocabulary as {name, category}', async () => {
    const { svc } = make()
    expect(await svc.listStatusOptions(WANG)).toEqual([
      { name: 'Open', category: 'Open' },
      { name: 'Done', category: 'Resolved' },
    ])
  })

  it('lists the ERPNext ticket-type vocabulary, minus the disabled ones', async () => {
    const { svc } = make()
    expect(await svc.listTicketTypeOptions(WANG)).toEqual([{ name: 'Bug' }, { name: 'Feature' }])
  })

  it('writes a ticket type ERPNext holds but this build never listed', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, CREATE)
    const updated = await svc.update(WANG, {
      id: t.id,
      modified: t.modified,
      patch: { ticketType: 'Incident' },
    })
    expect(updated.ticketType).toBe('Incident')
  })

  // Title, explanation and comments in one call — a ticket is read as a whole, and a round trip per
  // paragraph would make opening a busy ticket cost a dozen of them.
  it('translates the ticket’s prose into one language, keyed so nothing is shuffled', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, CREATE)
    await svc.update(WANG, { id: t.id, patch: { description: 'the explanation' } })
    const out = await svc.translateTicket(WANG, t.id, 'zh')

    expect(out.lang).toBe('zh')
    expect(out.title).toBe('zh:A')
    // Flattened out of its HTML first: the model is asked for prose, and given markup it returns
    // markup with the tags moved around.
    expect(out.description).toBe('zh:the explanation')
  })

  // A ticket is stored in English or German and never in Chinese: Chinese is what the panel renders
  // for reading, and an author who thinks in it translates their draft before submitting. The write
  // is refused rather than translated on the way past — a sentence nobody has read is not something
  // to put in the field Helpdesk and its notifications show.
  it('refuses prose written in Chinese rather than translating it on the way in', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, CREATE)

    expect(() =>
      svc.update(WANG, { id: t.id, patch: { title: '\u767b\u5f55\u63a5\u53e3\u8fd4\u56de 404' } }),
    ).toThrow(BadRequestException)
  })

  it('refuses a Chinese explanation on the same terms as a Chinese title', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, CREATE)

    expect(() =>
      svc.update(WANG, {
        id: t.id,
        patch: { description: '\u8fd9\u91cc\u5199\u7684\u662f\u4e2d\u6587\u8bf4\u660e' },
      }),
    ).toThrow(BadRequestException)
  })

  it('refuses a comment written in Chinese', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, CREATE)

    expect(() =>
      svc.postThread(WANG, {
        id: t.id,
        side: 'CN',
        author: 'wang',
        source: 'user',
        lang: 'zh',
        text: '\u5df2\u5f00\u59cb\u5f00\u53d1',
      }),
    ).toThrow(BadRequestException)
  })

  it('refuses a new ticket whose title or explanation is in Chinese', async () => {
    const { svc } = make()

    expect(() =>
      svc.create(WANG, {
        ...CREATE,
        title: { ...CREATE.title, en: '\u767b\u5f55\u63a5\u53e3\u8fd4\u56de 404' },
      }),
    ).toThrow(BadRequestException)
    expect(() => svc.create(WANG, { ...CREATE, description: '\u4e2d\u6587\u8bf4\u660e' })).toThrow(
      BadRequestException,
    )
  })

  // The other half of the rule: an author who thinks in Chinese renders their drafts into a storable
  // language first, reads what came back, and submits that. Nothing about a ticket changes here, and
  // the fields go together so a title and its explanation come back worded alike.
  it('renders a whole set of drafts into a storable language in one call', async () => {
    const { svc } = make({
      translations: {
        translate: async (items: { key: string; text: string }[], lang: string) =>
          Object.fromEntries(items.map((i) => [i.key, `${lang}:${i.text}`])),
      },
    })

    expect(
      await svc.translateDraft(
        WANG,
        {
          title: '\u767b\u5f55\u63a5\u53e3\u8fd4\u56de 404',
          description: '\u5076\u5c14\u51fa\u73b0',
        },
        'de',
      ),
    ).toEqual({
      title: 'de:\u767b\u5f55\u63a5\u53e3\u8fd4\u56de 404',
      description: 'de:\u5076\u5c14\u51fa\u73b0',
    })
  })

  // Chinese is not a language a ticket can be stored in, so a draft rendered into it could never be
  // submitted — asking is a caller bug rather than a request worth spending a model call on.
  it('refuses to render a draft into a language a ticket cannot be stored in', async () => {
    const { svc } = make()

    expect(() => svc.translateDraft(WANG, { title: 'Login returns 404' }, 'zh')).toThrow(
      BadRequestException,
    )
    expect(() => svc.translateDraft(WANG, { title: '   ' }, 'en')).toThrow(BadRequestException)
  })

  it('stores prose as written, without a round trip through the translator', async () => {
    const { svc } = make({
      translations: {
        translate: async () => {
          throw new Error('nothing is translated on the way in')
        },
      },
    })
    const t = await svc.create(WANG, CREATE)
    const updated = await svc.update(WANG, {
      id: t.id,
      patch: { title: 'Login returns 404' },
    })

    expect(updated.title.en).toBe('Login returns 404')
  })

  // German is a storage language too, not only English — the DE side writes its own tickets and
  // nothing here renders their words into English before saving them.
  it('stores German prose as written', async () => {
    const { svc } = make({
      translations: {
        translate: async () => {
          throw new Error('nothing is translated on the way in')
        },
      },
    })
    const t = await svc.create(WANG, CREATE)
    const updated = await svc.update(WANG, {
      id: t.id,
      patch: { title: 'Anmeldung liefert 404' },
    })

    expect(updated.title.en).toBe('Anmeldung liefert 404')
  })

  // A translation is looked up by the exact text it was filed against, so what gets translated has to
  // be the ticket's stored subject — not the English a read hands back, which has been through the
  // display translator and may differ by a comma. This title fake rewrites the subject to make the two
  // visibly different; with the wrong source the lookup misses and the marker comes back instead.
  it('translates the stored subject, not the English a read renders', async () => {
    const { svc } = make({
      titles: {
        translate: async (subject: string) => ({
          de: `D:${subject}`,
          en: `E:${subject}`,
          zh: `Z:${subject}`,
        }),
      },
      translations: {
        translate: async (items: { key: string; text: string }[], lang: string) =>
          Object.fromEntries(items.map((i) => [i.key, i.text ? `${lang}:${i.text}` : ''])),
      },
    })
    const t = await svc.create(WANG, CREATE)
    await svc.update(WANG, { id: t.id, patch: { title: 'Login returns 404' } })

    expect((await svc.translateTicket(WANG, t.id, 'zh')).title).toBe('zh:Login returns 404')
  })

  // English goes through the translator like the other two. Prose written through this app is stored
  // in English and comes back unchanged, but a ticket raised in Helpdesk itself carries whatever its
  // author typed — and skipping English left exactly those with no English reading at all.
  it('translates the title and explanation for English too', async () => {
    const asked: string[][] = []
    const { svc } = make({
      translations: {
        translate: async (items: { key: string; text: string }[], lang: string) => {
          asked.push(items.map((i) => i.key))
          return Object.fromEntries(items.map((i) => [i.key, `${lang}:${i.text}`]))
        },
      },
    })
    const t = await svc.create(WANG, CREATE)
    await svc.update(WANG, { id: t.id, patch: { description: 'the explanation' } })

    const read = await svc.translateTicket(WANG, t.id, 'en')

    expect(asked.at(-1)).toContain('title')
    expect(asked.at(-1)).toContain('description')
    expect(read.title).toBe('en:A')
    expect(read.description).toBe('en:the explanation')
  })

  it('sets a status by name, with no action vocabulary in between', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, CREATE)
    const updated = await svc.setStatus(WANG, { id: t.id, status: 'In Review' })
    expect(updated.status).toBe('In Review')
  })

  it('posts a thread comment', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, CREATE)
    const updated = await svc.postThread(WANG, {
      id: t.id,
      side: 'CN',
      author: 'wang',
      source: 'user',
      lang: 'en',
      text: 'hi there',
    })
    expect(updated.ticket.thread.some((m) => m.text === 'hi there')).toBe(true)
  })

  // Frappe stamps `owner`, but Helpdesk's read API joins the display name off `commented_by`. Posting
  // without it produced comments that render with no author at all — beside Helpdesk's own, which
  // carry one.
  it('stamps the acting user on a posted comment', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, CREATE)
    const posted = await svc.postThread(WANG, {
      id: t.id,
      side: 'CN',
      author: 'wang',
      source: 'user',
      lang: 'en',
      text: 'who said this',
    })
    expect(posted.ticket.comments.at(-1)?.author).toBe('wang@de.example.com')
    expect(posted.ticket.comments.at(-1)?.authorName).toBe('wang@de.example.com')
  })

  it('repliesForDay: returns real replies on that working day, with the ticket subject', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, { ...CREATE, title: { de: '', en: 'Rounding rule', zh: '' } })
    await svc.postThread(WANG, {
      id: t.id,
      side: 'CN',
      author: 'wang',
      source: 'user',
      lang: 'en',
      text: 'Confirmed: round half-up',
    })
    const replies = await svc.repliesForDay(WANG, '2026-06-10') // fakeFrappe stamps comments this day
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({
      ticketId: t.id,
      subject: 'Rounding rule',
      text: 'Confirmed: round half-up',
      author: 'wang@de.example.com',
    })
    expect(replies[0].at.startsWith('2026-06-10')).toBe(true)
  })

  // L-0227: the plain-text fields are stored escaped so Frappe cannot strip tag-like text out of
  // them; every read a station or the panel makes has to hand back what was typed.
  it('reads angle-bracket text back as typed through every ERPNext read', async () => {
    const { svc } = make()
    const typed = 'VAT <rate>%: <amount> & a < b'
    const t = await svc.create(WANG, {
      ...CREATE,
      title: { de: '', en: typed, zh: '' },
      requirementRef: typed,
    })
    await svc.postThread(WANG, {
      id: t.id,
      side: 'CN',
      author: 'wang',
      source: 'user',
      lang: 'en',
      text: 'ok',
    })

    expect((await svc.readTicketParts(WANG, t.id)).requirements).toBe(typed)
    expect((await svc.readTicketParts(WANG, t.id)).title).toBe(typed)
    expect((await svc.readBody(WANG, t.id)).startsWith(typed)).toBe(true)
    expect((await svc.translateTicket(WANG, t.id, 'zh')).title).toBe(`zh:${typed}`)
    expect((await svc.repliesForDay(WANG, '2026-06-10'))[0].subject).toBe(typed)
    expect(await svc.readTicketFields(WANG, t.id, ['custom_requirement_ref', 'subject'])).toEqual({
      custom_requirement_ref: typed,
      subject: typed,
    })
  })

  it('repliesForDay: empty when no reply falls on the requested day', async () => {
    const { svc } = make()
    const t = await svc.create(WANG, CREATE)
    await svc.postThread(WANG, {
      id: t.id,
      side: 'CN',
      author: 'wang',
      source: 'user',
      lang: 'en',
      text: 'later',
    })
    expect(await svc.repliesForDay(WANG, '2026-06-11')).toEqual([])
  })

  it('still returns the ticket when Comment access is forbidden (empty thread)', async () => {
    const gov = new GovernanceService(new AuditStore())
    const client: FrappeRestClient = {
      async getDoc() {
        return { name: 9, subject: 'no perm', status: 'Open', modified: 'm' }
      },
      async listDocs(dt) {
        if (dt === 'HD Ticket Comment') throw new Error('ERPNext 403: Insufficient Permission')
        return []
      },
      async createDoc() {
        return {}
      },
      async updateDoc() {
        return {}
      },
    }
    const svc = new RelayService(
      { forIdentity: async () => client } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    const t = await svc.get(WANG, '9')
    expect(t.id).toBe('9')
    expect(t.thread).toEqual([])
  })
})

describe('RelayService.whoAmI', () => {
  it("resolves the ERPNext identity (email) tied to the acting user's configured credential", async () => {
    const { svc } = make()
    expect(await svc.whoAmI(WANG)).toBe('wang@de.example.com')
  })
})

// The debug terminal's admission check reads the ticket document and its ToDo assignment rows,
// concurrently — the same source `readAssignees` reads for a full ticket view, minus the title
// translation, comments and files a full read also pulls in. Assignees must come from ToDo, not from
// the ticket's `_assign` field: that field is a denormalized cache Frappe does not return on a
// single-document read (see the comment on `todosToAssignees` in hd-ticket-mapping.ts), so a fixture
// driving assignment through it would prove nothing about the real instance.
describe('RelayService.readParticipants', () => {
  function serviceWithTicketAndTodos(doc: FrappeDoc, todos: FrappeDoc[]) {
    const { client, tickets } = fakeFrappe()
    tickets.set('HD-0042', { name: 'HD-0042', ...doc })
    const listed: Array<{ doctype: string; filters?: Record<string, unknown> }> = []
    const todoClient = {
      ...client,
      listDocs: async (dt: string, filters?: Record<string, unknown>, fields?: string[]) => {
        listed.push({ doctype: dt, filters })
        void fields
        if (dt === 'ToDo') return todos
        return client.listDocs(dt, filters)
      },
    }
    const svc = new RelayService(
      { forIdentity: async () => todoClient } as never,
      new GovernanceService(new AuditStore()),
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc, listed }
  }

  const todo = (user: string, status = 'Open'): FrappeDoc => ({
    name: `TODO-${user}`,
    reference_type: 'HD Ticket',
    reference_name: 'HD-0042',
    allocated_to: user,
    status,
  })

  it('readParticipants reads assignees from ToDo (not _assign), without title translation or reading comments', async () => {
    const { svc, listed } = serviceWithTicketAndTodos({ raised_by: 'wang@example.example' }, [
      todo('becker@example.example'),
    ])
    await expect(svc.readParticipants(WANG, 'HD-0042')).resolves.toEqual({
      creator: 'wang@example.example',
      assignees: ['becker@example.example'],
    })
    // Scoped to this ticket's ToDo rows, the same filter readAssignees uses for a full ticket view.
    expect(listed).toContainEqual({
      doctype: 'ToDo',
      filters: { reference_type: 'HD Ticket', reference_name: 'HD-0042' },
    })
  })

  it('assignees is an empty array, not a thrown error, when there is no open ToDo', async () => {
    const { svc } = serviceWithTicketAndTodos({ raised_by: 'wang@example.example' }, [])
    await expect(svc.readParticipants(WANG, 'HD-0042')).resolves.toEqual({
      creator: 'wang@example.example',
      assignees: [],
    })
  })

  // todosToAssignees' own filter, exercised through readParticipants rather than re-implemented here:
  // withdrawing an assignment closes its ToDo rather than deleting it, so a Cancelled row must not
  // still read as an active assignee.
  it('a revoked (Cancelled) ToDo does not count toward assignees', async () => {
    const { svc } = serviceWithTicketAndTodos({ raised_by: 'wang@example.example' }, [
      todo('becker@example.example', 'Cancelled'),
    ])
    await expect(svc.readParticipants(WANG, 'HD-0042')).resolves.toEqual({
      creator: 'wang@example.example',
      assignees: [],
    })
  })
})

describe('RelayService.clarifyRound', () => {
  it('passes the Relay ticket domain context to ClarifyService', async () => {
    const seen: Array<{ domainContext: string }> = []
    const clarify = {
      round: async (input: { domainContext: string }) => {
        seen.push(input)
        return { phase: 'done' as const, clarifiedText: 'x', consistencyCheck: null }
      },
    }
    const { svc } = make({ clarify })
    await svc.clarifyRound(WANG, [{ role: 'draft', text: 'brief' }])
    expect(seen[0].domainContext).toContain('DE<->CN collaboration ticket')
  })

  it('throws 503 when no model is available, without calling ClarifyService', async () => {
    let called = false
    const clarify = {
      round: async () => {
        called = true
        return { phase: 'done' as const, clarifiedText: '', consistencyCheck: null }
      },
    }
    const { svc } = make({ clarify, textgen: fakeTextgenUnavailable })
    await expect(svc.clarifyRound(WANG, [{ role: 'draft', text: 'brief' }])).rejects.toThrow(
      ServiceUnavailableException,
    )
    expect(called).toBe(false)
  })
})

describe('RelayService.get attachments', () => {
  it('reads the ticket back with the File docs attached to it', async () => {
    const { client, tickets } = fakeFrappe()
    tickets.set('HD-7', { name: 'HD-7', subject: 'Crash', status: 'Open' })
    const listed: Array<{ doctype: string; filters?: Record<string, unknown> }> = []
    const fileClient = {
      ...client,
      listDocs: async (doctype: string, filters?: Record<string, unknown>) => {
        listed.push({ doctype, filters })
        if (doctype === 'File') {
          return [
            { name: 'f1', file_name: 'crash.png', file_size: 12, creation: '2026-07-30 11:00:00' },
          ]
        }
        return client.listDocs(doctype, filters)
      },
    }
    const gov = new GovernanceService(new AuditStore())
    const svc = new RelayService(
      { forIdentity: async () => fileClient } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    const t = await svc.get(WANG, 'HD-7')
    expect(t.attachments).toEqual([
      { name: 'f1', fileName: 'crash.png', size: 12, isImage: true, at: '2026-07-30 11:00:00' },
    ])
    // Scoped to this ticket — never a full-table read of every file on the site.
    expect(listed).toContainEqual({
      doctype: 'File',
      filters: { attached_to_doctype: 'HD Ticket', attached_to_name: 'HD-7' },
    })
  })
})

describe('RelayService.createWithAttachments', () => {
  // The ordering that matters: a Frappe File row points at (doctype, docname), so the ticket must
  // exist before anything can attach to it.
  function makeWithUploads() {
    const { client, tickets } = fakeFrappe()
    const uploads: Array<{ doctype: string; docname: string; fileName: string }> = []
    const failOn = new Set<string>()
    const upClient = {
      ...client,
      uploadFile: async (input: { doctype: string; docname: string; fileName: string }) => {
        if (failOn.has(input.fileName)) {
          throw new Error('ERPNext 413: file too large for the site')
        }
        uploads.push(input)
        return {
          name: `F-${uploads.length}`,
          file_name: input.fileName,
          file_size: 3,
          creation: '2026-07-30 10:00:00',
        }
      },
    }
    const gov = new GovernanceService(new AuditStore())
    gov.registerWrite(
      'relay.ticket.create',
      'relay.ticket.update',
      'relay.ticket.transition',
      'relay.thread.post',
      'relay.ticket.attach',
    )
    const svc = new RelayService(
      { forIdentity: async () => upClient } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc, uploads, tickets, failOn }
  }

  it('creates the ticket first, then attaches each file to the new ticket', async () => {
    const { svc, uploads } = makeWithUploads()
    const res = await svc.createWithAttachments(WANG, CREATE, [
      { fileName: 'trace.log', size: 3, content: new Uint8Array([1, 2, 3]) },
      { fileName: 'shot.png', size: 3, content: new Uint8Array([1, 2, 3]) },
    ])
    expect(uploads.map((u) => u.fileName)).toEqual(['trace.log', 'shot.png'])
    // fakeFrappe names created tickets from a counter, so the first ticket is '1'.
    expect(uploads.every((u) => u.docname === '1' && u.doctype === 'HD Ticket')).toBe(true)
    expect(res.ticket.attachments.map((a) => a.fileName)).toEqual(['trace.log', 'shot.png'])
    expect(res.ticket.attachments[1].isImage).toBe(true)
    expect(res.failedAttachments).toEqual([])
  })

  // The ticket is already real by the time an upload can fail, so throwing would discard the user's
  // text. Keep the ticket, report the file.
  it('keeps the ticket and reports the file when one upload fails', async () => {
    const { svc, failOn } = makeWithUploads()
    failOn.add('shot.png')
    const res = await svc.createWithAttachments(WANG, CREATE, [
      { fileName: 'trace.log', size: 3, content: new Uint8Array([1]) },
      { fileName: 'shot.png', size: 3, content: new Uint8Array([1]) },
    ])
    expect(res.ticket.id).toBe('1')
    expect(res.ticket.attachments.map((a) => a.fileName)).toEqual(['trace.log'])
    expect(res.failedAttachments).toEqual([
      { fileName: 'shot.png', reason: 'ERPNext 413: file too large for the site' },
    ])
  })
})

// Assignment is ERPNext's own `_assign`/ToDo mechanism, applied through assign_to.add. Like an
// attachment it can only be applied to a ticket that already exists, so it happens after the create
// and is reported rather than thrown when it fails.
describe('RelayService assignment', () => {
  function makeWithAssign() {
    const { client, tickets } = fakeFrappe()
    const assigns: Array<{ doctype: string; docname: string; users: string[] }> = []
    const searches: Array<{ doctype: string; txt: string; filters?: Record<string, unknown> }> = []
    const activities: FrappeDoc[] = []
    let failAssign = false
    const assignClient = {
      ...client,
      createDoc: async (dt: string, doc: FrappeDoc) => {
        if (dt === 'HD Ticket Activity') {
          activities.push(doc)
          return { ...doc, name: `ACT-${activities.length}` }
        }
        return client.createDoc(dt, doc)
      },
      uploadFile: async (input: { fileName: string }) => ({
        name: 'F-1',
        file_name: input.fileName,
        file_size: 3,
        creation: '2026-07-30 10:00:00',
      }),
      assignTo: async (input: { doctype: string; docname: string; users: string[] }) => {
        if (failAssign) throw new Error('ERPNext 403: not permitted to assign')
        assigns.push(input)
        // Frappe maintains _assign itself; mirror that so the returned ticket reflects reality.
        const doc = tickets.get(input.docname)
        if (doc) tickets.set(input.docname, { ...doc, _assign: JSON.stringify(input.users) })
        return [{ name: 'TODO-1' }]
      },
      searchLink: async (input: {
        doctype: string
        txt: string
        filters?: Record<string, unknown>
      }) => {
        searches.push(input)
        return [
          { value: 'wang@cn.example.com', description: 'Wang Wei' },
          { value: 'becker@de.example.com', description: '' },
        ]
      },
    }
    const gov = new GovernanceService(new AuditStore())
    gov.registerWrite(
      'relay.ticket.create',
      'relay.ticket.update',
      'relay.ticket.transition',
      'relay.thread.post',
      'relay.ticket.attach',
      'relay.ticket.assign',
    )
    const svc = new RelayService(
      { forIdentity: async () => assignClient } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc, assigns, searches, activities, setFailAssign: () => (failAssign = true) }
  }

  it('assigns everyone in one call, after the ticket exists', async () => {
    const { svc, assigns } = makeWithAssign()

    const res = await svc.createWithAttachments(
      WANG,
      CREATE,
      [],
      ['wang@cn.example.com', 'becker@de.example.com'],
    )

    expect(assigns).toEqual([
      {
        doctype: 'HD Ticket',
        docname: '1',
        users: ['wang@cn.example.com', 'becker@de.example.com'],
      },
    ])
    expect(res.ticket.assignees).toEqual(['wang@cn.example.com', 'becker@de.example.com'])
    expect(res.failedAssignees).toEqual([])
  })

  // Assigning leaves no trace of its own. `assign_to.add` writes a ToDo and nothing else: HD Ticket
  // Activity is only written for status/priority/team/contact/type/SLA changes, and `_assign` is not
  // among them. Helpdesk's own agent UI papers over this by inserting the row itself right after the
  // assignment call succeeds (desk/src/components/ticket-agent/AssignTo.vue), which is why the trace
  // shows up there and not here. We write the same row, in the same wording, so a ticket assigned
  // from either UI reads the same in the feed.
  it('records the assignment as a ticket activity', async () => {
    const { svc, activities } = makeWithAssign()

    await svc.createWithAttachments(
      WANG,
      CREATE,
      [],
      ['wang@cn.example.com', 'becker@de.example.com'],
    )

    expect(activities).toEqual([
      { ticket: '1', action: 'assigned wang@cn.example.com, becker@de.example.com' },
    ])
  })

  // The row says the assignment happened, so writing it when the assignment did not is worse than
  // writing nothing — it would report people onto the ticket who were never assigned to it.
  it('records no activity when the assignment failed', async () => {
    const { svc, activities, setFailAssign } = makeWithAssign()
    setFailAssign()

    await svc.createWithAttachments(WANG, CREATE, [], ['wang@cn.example.com'])

    expect(activities).toEqual([])
  })

  it('does not call ERPNext at all when nobody was picked', async () => {
    const { svc, assigns, activities } = makeWithAssign()
    const res = await svc.createWithAttachments(WANG, CREATE, [], [])
    expect(assigns).toEqual([])
    expect(activities).toEqual([])
    expect(res.ticket.assignees).toEqual([])
  })

  // The ticket is already real by the time assignment can fail, so throwing would discard the user's
  // text — the same call the attachment path makes.
  it('keeps the ticket and names the people when assignment fails', async () => {
    const { svc, setFailAssign } = makeWithAssign()
    setFailAssign()

    const res = await svc.createWithAttachments(WANG, CREATE, [], ['wang@cn.example.com'])

    expect(res.ticket.id).toBe('1')
    expect(res.failedAssignees).toEqual([
      { user: 'wang@cn.example.com', reason: 'ERPNext 403: not permitted to assign' },
    ])
  })

  it('still attaches files when assignment is also requested', async () => {
    const { svc, assigns } = makeWithAssign()

    const res = await svc.createWithAttachments(
      WANG,
      CREATE,
      [{ fileName: 'trace.log', size: 3, content: new Uint8Array([1]) }],
      ['wang@cn.example.com'],
    )

    expect(res.ticket.attachments.map((a) => a.fileName)).toEqual(['trace.log'])
    expect(assigns[0].users).toEqual(['wang@cn.example.com'])
  })
})

// The list carries assignment too, so "assigned to me" can be answered without opening every ticket.
// One extra query for the whole page, not one per row: ToDo rows name their ticket, so they can be
// grouped in memory after a single read.
describe('RelayService.list assignment', () => {
  function makeWithTodos(todos: FrappeDoc[], failTodos = false) {
    const { client, tickets } = fakeFrappe()
    const reads: Array<{ doctype: string; filters?: Record<string, unknown> }> = []
    const listClient = {
      ...client,
      listDocs: async (dt: string, filters?: Record<string, unknown>, fields?: string[]) => {
        reads.push({ doctype: dt, filters })
        if (dt === 'ToDo') {
          if (failTodos) throw new Error('ERPNext 403: Insufficient Permission')
          return todos
        }
        void fields
        return dt === 'HD Ticket Comment' ? [] : [...tickets.values()]
      },
    }
    const gov = new GovernanceService(new AuditStore())
    gov.registerWrite('relay.ticket.create')
    const svc = new RelayService(
      { forIdentity: async () => listClient } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc, reads }
  }

  const todo = (ticketId: string, user: string, status = 'Open'): FrappeDoc => ({
    name: `TODO-${ticketId}-${user}`,
    reference_type: 'HD Ticket',
    reference_name: ticketId,
    allocated_to: user,
    status,
  })

  it('puts each ticket’s assignees on its own row', async () => {
    const { svc } = makeWithTodos([
      todo('1', 'wang@cn.example.com'),
      todo('2', 'becker@de.example.com'),
    ])
    await svc.create(WANG, CREATE)
    await svc.create(WANG, CREATE)

    const list = await svc.list(WANG)

    expect(list.find((t) => t.id === '1')?.assignees).toEqual(['wang@cn.example.com'])
    expect(list.find((t) => t.id === '2')?.assignees).toEqual(['becker@de.example.com'])
  })

  it('reads every ticket’s assignment in one query, not one per ticket', async () => {
    const { svc, reads } = makeWithTodos([todo('1', 'wang@cn.example.com')])
    await svc.create(WANG, CREATE)
    await svc.create(WANG, CREATE)
    await svc.create(WANG, CREATE)
    reads.length = 0

    await svc.list(WANG)

    const todoReads = reads.filter((r) => r.doctype === 'ToDo')
    expect(todoReads).toHaveLength(1)
    expect(todoReads[0].filters).toEqual({ reference_type: 'HD Ticket' })
  })

  it('leaves a ticket unassigned when it has no ToDo', async () => {
    const { svc } = makeWithTodos([])
    await svc.create(WANG, CREATE)
    expect((await svc.list(WANG))[0].assignees).toEqual([])
  })

  // Tolerated like the thread: the list is far more useful without assignment than not at all.
  it('still lists the tickets when the assignment read is refused', async () => {
    const { svc } = makeWithTodos([], true)
    await svc.create(WANG, CREATE)

    const list = await svc.list(WANG)

    expect(list).toHaveLength(1)
    expect(list[0].assignees).toEqual([])
  })
})

describe('RelayService.searchAgents', () => {
  function makeWithSearch() {
    const { client } = fakeFrappe()
    const searches: Array<{ doctype: string; txt: string; filters?: Record<string, unknown> }> = []
    const searchClient = {
      ...client,
      searchLink: async (input: {
        doctype: string
        txt: string
        filters?: Record<string, unknown>
      }) => {
        searches.push(input)
        // The exact envelope frappe.desk.search.search_link answers with: the docname, the search-field
        // text, and a label that for HD Agent repeats the docname.
        return [
          { value: 'wang@cn.example.com', description: 'Wang Wei', label: 'wang@cn.example.com' },
          { value: 'becker@de.example.com', description: '', label: 'becker@de.example.com' },
        ]
      },
    }
    const svc = new RelayService(
      { forIdentity: async () => searchClient } as never,
      new GovernanceService(new AuditStore()),
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc, searches }
  }

  // Assignable people are ERPNext's own agent list, not ours. Administrator is excluded because it is
  // a system account, and disabled agents because they have left.
  it('searches active HD Agents and excludes Administrator', async () => {
    const { svc, searches } = makeWithSearch()

    await svc.searchAgents(WANG, 'wa')

    expect(searches).toEqual([
      {
        doctype: 'HD Agent',
        txt: 'wa',
        filters: { is_active: true, name: ['not in', ['Administrator']] },
        pageLength: 10,
      },
    ])
  })

  // The roster is handed on in ERPNext's own field names — value/description/label — rather than
  // collapsed into a label of our choosing. Collapsing it here would decide for every consumer which
  // of the three is the display text, and it is the view that knows: it shows `description`.
  it('passes ERPNext’s value/description/label through untouched', async () => {
    const { svc } = makeWithSearch()
    expect(await svc.searchAgents(WANG, '')).toEqual([
      { value: 'wang@cn.example.com', description: 'Wang Wei', label: 'wang@cn.example.com' },
      { value: 'becker@de.example.com', description: '', label: 'becker@de.example.com' },
    ])
  })
})

// The detail panel's timeline. Helpdesk's own aggregate answers both halves — what people wrote and
// what happened to the ticket — so the service asks it once instead of listing two doctypes.
describe('RelayService comments + activity', () => {
  function makeWithActivities(activities?: { comments: FrappeDoc[]; history: FrappeDoc[] }) {
    const { client, tickets } = fakeFrappe()
    tickets.set('19', { name: '19', subject: 'Login 404', status: 'Open', modified: 'm0' })
    const activityClient = {
      ...client,
      getTicketActivities: async () => {
        if (!activities) throw new Error('ERPNext 403: Insufficient Permission')
        return activities
      },
    }
    const svc = new RelayService(
      { forIdentity: async () => activityClient } as never,
      new GovernanceService(new AuditStore()),
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc }
  }

  it('reads both lists through the activity aggregate', async () => {
    const { svc } = makeWithActivities({
      comments: [
        {
          name: 'c1',
          commented_by: 'Administrator',
          content: '<p>looking</p>',
          creation: '2026-07-30 10:07:56',
          user: { email: 'admin@example.com', name: 'Administrator' },
        },
      ],
      history: [
        {
          name: 'h1',
          action: 'set status to Accepted',
          owner: 'admin@example.com',
          creation: '2026-07-31 08:37:51',
          user: { email: 'admin@example.com', name: 'Administrator' },
        },
      ],
    })

    const t = await svc.get(WANG, '19')

    expect(t.comments).toEqual([
      {
        id: 'c1',
        author: 'admin@example.com',
        authorName: 'Administrator',
        // Flattened by the mapping on the way out — the BFF never hands ERPNext's markup to a browser.
        text: 'looking',
        at: '2026-07-30 10:07:56',
        pinned: false,
        attachments: [],
      },
    ])
    expect(t.activity).toEqual([
      {
        id: 'h1',
        actor: 'admin@example.com',
        actorName: 'Administrator',
        action: 'set status to Accepted',
        at: '2026-07-31 08:37:51',
        bySystem: false,
      },
    ])
  })

  // Tolerated like the thread, the files and the assignment before it: a ticket that cannot show its
  // history is still worth opening, so a refused activity read must not take the whole ticket down.
  it('still returns the ticket when the activity read is refused', async () => {
    const { svc } = makeWithActivities(undefined)

    const t = await svc.get(WANG, '19')

    expect(t.id).toBe('19')
    expect(t.comments).toEqual([])
    expect(t.activity).toEqual([])
  })
})

// Posting a comment with files. A Frappe `File` points at a saved document, so the comment has to
// exist before anything can hang off it — the same create-then-attach ordering the ticket's own
// attachments have, and the same refusal to roll back: the words the user wrote are worth keeping even
// when a file did not land.
describe('RelayService.postThread with files', () => {
  function makeWithUpload(failOn?: string) {
    const { client, tickets } = fakeFrappe()
    tickets.set('HD-7', { name: 'HD-7', subject: 'Crash', status: 'Open', modified: 'm0' })
    const uploads: Array<{ doctype: string; docname: string; fileName: string }> = []
    let created = 0
    const uploadClient = {
      ...client,
      createDoc: async (doctype: string, doc: FrappeDoc) => {
        if (doctype === 'HD Ticket Comment') {
          created += 1
          return { ...doc, name: `cmt-${created}` }
        }
        return client.createDoc(doctype, doc)
      },
      uploadFile: async (input: { doctype: string; docname: string; fileName: string }) => {
        if (input.fileName === failOn) throw new Error('ERPNext 413: too large')
        // Only the three fields the assertions are about — the bytes would drown the diff on a failure.
        uploads.push({
          doctype: input.doctype,
          docname: input.docname,
          fileName: input.fileName,
        })
        return { name: `f-${uploads.length}` }
      },
    }
    const gov = new GovernanceService(new AuditStore())
    gov.registerWrite('relay.thread.post', 'relay.thread.attach')
    const svc = new RelayService(
      { forIdentity: async () => uploadClient } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc, uploads }
  }

  const REPLY = {
    id: 'HD-7',
    side: 'CN' as const,
    author: 'wang',
    source: 'user' as const,
    lang: 'en' as const,
    text: 'trace attached',
  }

  const FILE = (fileName: string) => ({
    fileName,
    size: 2,
    content: new Uint8Array([1, 2]),
    contentType: 'text/plain',
  })

  // The files hang off the comment, not off the ticket: that is what keeps "this file came with that
  // message" true, and it is what the download check verifies later.
  it('attaches each file to the comment it was posted with', async () => {
    const { svc, uploads } = makeWithUpload()

    await svc.postThread(WANG, REPLY, [FILE('trace.log'), FILE('shot.png')])

    expect(uploads).toEqual([
      { doctype: 'HD Ticket Comment', docname: 'cmt-1', fileName: 'trace.log' },
      { doctype: 'HD Ticket Comment', docname: 'cmt-1', fileName: 'shot.png' },
    ])
  })

  // The comment is already posted by the time an upload can fail. Throwing would lose the text with it,
  // so every file that did not land is named back instead — the same bargain the ticket's attachments
  // strike.
  it('names the files that did not land, and keeps the comment', async () => {
    const { svc, uploads } = makeWithUpload('shot.png')

    const result = await svc.postThread(WANG, REPLY, [FILE('trace.log'), FILE('shot.png')])

    expect(result.failedAttachments).toEqual([
      { fileName: 'shot.png', reason: 'ERPNext 413: too large' },
    ])
    expect(uploads.map((u) => u.fileName)).toEqual(['trace.log'])
    expect(result.ticket.id).toBe('HD-7')
  })

  it('posts a comment with no files at all, uploading nothing', async () => {
    const { svc, uploads } = makeWithUpload()

    const result = await svc.postThread(WANG, REPLY)

    expect(uploads).toEqual([])
    expect(result.failedAttachments).toEqual([])
  })
})

describe('RelayService.readAttachment', () => {
  // A File doc is addressed by its own docname, so the ticket id in the request is the only thing
  // tying the download to a ticket the caller was looking at. If the service trusted it, any
  // authenticated user could read any file on the site by guessing docnames — so these tests pin that
  // the link is verified against the File doc itself, and that a mismatch never reaches a download.
  function makeWithFiles(
    files: Record<string, FrappeDoc>,
    comments: Record<string, FrappeDoc> = {},
  ) {
    const { client, tickets } = fakeFrappe()
    const downloaded: string[] = []
    const fileClient = {
      ...client,
      getDoc: async (doctype: string, name: string) => {
        if (doctype === 'File') {
          const doc = files[name]
          if (!doc) throw new Error('ERPNext 404: not found')
          return doc
        }
        if (doctype === 'HD Ticket Comment') {
          const doc = comments[name]
          if (!doc) throw new Error('ERPNext 404: not found')
          return doc
        }
        return client.getDoc(doctype, name)
      },
      downloadFile: async (fileUrl: string) => {
        downloaded.push(fileUrl)
        return { content: new Uint8Array([9, 9]), contentType: 'image/png' }
      },
    }
    const gov = new GovernanceService(new AuditStore())
    const svc = new RelayService(
      { forIdentity: async () => fileClient } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc, downloaded, tickets }
  }

  const ATTACHED = {
    f1: {
      name: 'f1',
      file_name: 'crash.png',
      file_url: '/private/files/crash.png',
      attached_to_doctype: 'HD Ticket',
      attached_to_name: 'HD-7',
    },
  }

  it('returns the bytes and the stored file name for a file attached to that ticket', async () => {
    const { svc, downloaded } = makeWithFiles(ATTACHED)

    const file = await svc.readAttachment(WANG, 'HD-7', 'f1')

    expect(file.fileName).toBe('crash.png')
    expect(Array.from(file.content)).toEqual([9, 9])
    expect(file.contentType).toBe('image/png')
    expect(downloaded).toEqual(['/private/files/crash.png'])
  })

  // A comment can carry files of its own, and they hang off the comment rather than the ticket. The
  // link still has to be proved: the comment is read back and its `reference_ticket` checked, so the
  // path widens by exactly one hop and not into "any comment's file will do".
  it('serves a file attached to a comment on that ticket', async () => {
    const { svc, downloaded } = makeWithFiles(
      {
        f3: {
          name: 'f3',
          file_name: 'trace.log',
          file_url: '/private/files/trace.log',
          attached_to_doctype: 'HD Ticket Comment',
          attached_to_name: 'cmt-1',
        },
      },
      { 'cmt-1': { name: 'cmt-1', reference_ticket: 'HD-7' } },
    )

    const file = await svc.readAttachment(WANG, 'HD-7', 'f3')

    expect(file.fileName).toBe('trace.log')
    expect(downloaded).toEqual(['/private/files/trace.log'])
  })

  // The hop is where a widened check goes wrong: trusting the doctype alone would let a caller read
  // any comment attachment on the site by naming their own ticket in the URL.
  it('refuses a comment attachment whose comment belongs to another ticket', async () => {
    const { svc, downloaded } = makeWithFiles(
      {
        f4: {
          name: 'f4',
          file_name: 'other.log',
          file_url: '/private/files/other.log',
          attached_to_doctype: 'HD Ticket Comment',
          attached_to_name: 'cmt-9',
        },
      },
      { 'cmt-9': { name: 'cmt-9', reference_ticket: 'HD-8' } },
    )

    await expect(svc.readAttachment(WANG, 'HD-7', 'f4')).rejects.toThrow(NotFoundException)
    expect(downloaded).toEqual([])
  })

  it('refuses a file attached to a different ticket, without downloading it', async () => {
    const { svc, downloaded } = makeWithFiles(ATTACHED)

    await expect(svc.readAttachment(WANG, 'HD-8', 'f1')).rejects.toThrow(NotFoundException)
    expect(downloaded).toEqual([])
  })

  it('refuses a file that is not attached to an HD Ticket at all, without downloading it', async () => {
    const { svc, downloaded } = makeWithFiles({
      f2: {
        name: 'f2',
        file_name: 'payroll.xlsx',
        file_url: '/private/files/payroll.xlsx',
        attached_to_doctype: 'Salary Slip',
        attached_to_name: 'HD-7',
      },
    })

    await expect(svc.readAttachment(WANG, 'HD-7', 'f2')).rejects.toThrow(NotFoundException)
    expect(downloaded).toEqual([])
  })

  it('refuses a File doc with no usable file_url, without downloading it', async () => {
    const { svc, downloaded } = makeWithFiles({
      f3: {
        name: 'f3',
        file_name: 'ghost.png',
        attached_to_doctype: 'HD Ticket',
        attached_to_name: 'HD-7',
      },
    })

    await expect(svc.readAttachment(WANG, 'HD-7', 'f3')).rejects.toThrow(NotFoundException)
    expect(downloaded).toEqual([])
  })
})

describe('RelayService.listStatuses', () => {
  it('returns id/status/ticketType/repo/modified without translating titles', async () => {
    const { client, tickets } = fakeFrappe()
    tickets.set('HD-0001', {
      name: 'HD-0001',
      subject: 'a',
      status: 'Open',
      ticket_type: 'Bug',
      custom_repo: 'workbench-demo/ai-workbench',
      modified: '2026-07-01 10:00:00',
    })
    tickets.set('HD-0002', {
      name: 'HD-0002',
      subject: 'b',
      status: 'Replied',
      ticket_type: 'Question',
      modified: '2026-07-02 11:00:00',
    })
    // A project ticket (design record 2026-11-04, §5.1): both custom fields are named in the read.
    tickets.set('HD-0003', {
      name: 'HD-0003',
      subject: 'c',
      status: 'Open',
      ticket_type: 'Bug',
      custom_project: 'WEB',
      custom_line: 'version/5.0',
      modified: '2026-07-03 11:00:00',
    })
    const gov = new GovernanceService(new AuditStore())
    gov.registerWrite(
      'relay.ticket.create',
      'relay.ticket.update',
      'relay.ticket.transition',
      'relay.thread.post',
    )
    const translate = jest.fn()
    const svc = new RelayService(
      { forIdentity: async () => client } as never,
      gov,
      { translate } as never,
      fakeSuggest,
      // listStatuses touches neither the clarify nor the textgen path; the constructor requires
      // both since the branch added them, so this test passes the same inert fakes make() uses.
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )

    const rows = await svc.listStatuses(WANG)

    expect(rows).toEqual([
      {
        id: 'HD-0001',
        status: 'Open',
        ticketType: 'Bug',
        // The column the sweep routes on. It has to be NAMED in the read: this projection is what
        // ERPNext does, so a `listStatuses` that forgets the column gets '' for every ticket and
        // silently stops creating JobRuns.
        repo: 'workbench-demo/ai-workbench',
        project: '',
        line: '',
        modified: '2026-07-01 10:00:00',
      },
      {
        // 'Replied' is the native HD status Stage-2A's Start Dev action actually sets — and the
        // single live entry into signal-derivation.ts's ACCEPTED_STATUSES, so this deserves to be
        // pinned literally rather than left to prose (REQ-0032 fix-c C2).
        id: 'HD-0002',
        status: 'In Dev',
        ticketType: 'Question',
        // No repo on this one: an ordinary ticket nobody routed.
        repo: '',
        project: '',
        line: '',
        modified: '2026-07-02 11:00:00',
      },
      {
        id: 'HD-0003',
        status: 'Open',
        ticketType: 'Bug',
        repo: '',
        project: 'WEB',
        line: 'version/5.0',
        modified: '2026-07-03 11:00:00',
      },
    ])
    expect(translate).not.toHaveBeenCalled()
  })
})

// Changing assignment on a ticket that already exists. The caller sends the whole intended roster and
// the service works out the difference, because Frappe has no "set" call: `assign_to.add` only adds and
// `assign_to.remove` only removes, one person at a time.
describe('RelayService.setAssignees', () => {
  function makeWithRoster(current: string[], failRemoving?: string) {
    const { client, tickets } = fakeFrappe()
    const added: string[][] = []
    const removed: string[] = []
    const activities: FrappeDoc[] = []
    let roster = [...current]
    const rosterClient = {
      ...client,
      createDoc: async (dt: string, doc: FrappeDoc) => {
        if (dt === 'HD Ticket Activity') {
          activities.push(doc)
          return { ...doc, name: `ACT-${activities.length}` }
        }
        return client.createDoc(dt, doc)
      },
      listDocs: async (dt: string, filters?: Record<string, unknown>, fields?: string[]) => {
        void filters
        void fields
        if (dt === 'ToDo') {
          return roster.map((u) => ({ name: `TODO-${u}`, allocated_to: u, status: 'Open' }))
        }
        return dt === 'HD Ticket Comment' ? [] : [...tickets.values()]
      },
      assignTo: async (input: { users: string[] }) => {
        added.push(input.users)
        roster = [...roster, ...input.users]
        return [{ name: 'TODO-x' }]
      },
      unassignFrom: async (input: { user: string }) => {
        if (input.user === failRemoving) throw new Error('ERPNext 502')
        removed.push(input.user)
        roster = roster.filter((u) => u !== input.user)
        return {}
      },
    }
    const gov = new GovernanceService(new AuditStore())
    gov.registerWrite('relay.ticket.create', 'relay.ticket.assign')
    const svc = new RelayService(
      { forIdentity: async () => rosterClient } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc, added, removed, activities }
  }

  it('adds only the newcomers and withdraws only the people dropped', async () => {
    const { svc, added, removed } = makeWithRoster(['wang@cn.example.com', 'becker@de.example.com'])
    const t = await svc.create(WANG, CREATE)

    await svc.setAssignees(WANG, {
      id: t.id,
      assignees: ['becker@de.example.com', 'li@cn.example.com'],
    })

    expect(added).toEqual([['li@cn.example.com']])
    expect(removed).toEqual(['wang@cn.example.com'])
  })

  it('touches ERPNext not at all when the roster is unchanged', async () => {
    const { svc, added, removed, activities } = makeWithRoster(['wang@cn.example.com'])
    const t = await svc.create(WANG, CREATE)

    await svc.setAssignees(WANG, { id: t.id, assignees: ['wang@cn.example.com'] })

    expect(added).toEqual([])
    expect(removed).toEqual([])
    expect(activities).toEqual([])
  })

  // One row for the whole change, not one per person — the same sentence Helpdesk builds, additions
  // before withdrawals, so the two UIs read alike in the feed.
  it('records the whole roster change as a single ticket activity', async () => {
    const { svc, activities } = makeWithRoster(['wang@cn.example.com', 'becker@de.example.com'])
    const t = await svc.create(WANG, CREATE)

    await svc.setAssignees(WANG, {
      id: t.id,
      assignees: ['becker@de.example.com', 'li@cn.example.com'],
    })

    expect(activities).toEqual([
      { ticket: t.id, action: 'assigned li@cn.example.com & unassigned wang@cn.example.com' },
    ])
  })

  it('names only the withdrawals when nobody was added', async () => {
    const { svc, activities } = makeWithRoster(['a@x.de', 'b@x.de'])
    const t = await svc.create(WANG, CREATE)

    await svc.setAssignees(WANG, { id: t.id, assignees: [] })

    expect(activities).toEqual([{ ticket: t.id, action: 'unassigned a@x.de, b@x.de' }])
  })

  // One call per person is not an optimisation choice: assign_to.remove matches a single ToDo owner.
  it('withdraws each dropped person in their own call', async () => {
    const { svc, removed } = makeWithRoster(['a@x.de', 'b@x.de', 'c@x.de'])
    const t = await svc.create(WANG, CREATE)

    await svc.setAssignees(WANG, { id: t.id, assignees: [] })

    expect(removed).toEqual(['a@x.de', 'b@x.de', 'c@x.de'])
  })

  it('records the part that landed when a removal fails, then reports the failure', async () => {
    const { svc, activities } = makeWithRoster(['a@x.de', 'b@x.de', 'c@x.de'], 'b@x.de')
    const t = await svc.create(WANG, CREATE)

    await expect(svc.setAssignees(WANG, { id: t.id, assignees: ['n@x.de'] })).rejects.toThrow(
      'ERPNext 502',
    )

    expect(activities).toEqual([{ ticket: t.id, action: 'assigned n@x.de & unassigned a@x.de' }])
  })

  it('answers with the ticket carrying the roster it now has', async () => {
    const { svc } = makeWithRoster(['wang@cn.example.com'])
    const t = await svc.create(WANG, CREATE)

    const updated = await svc.setAssignees(WANG, { id: t.id, assignees: ['li@cn.example.com'] })

    expect(updated.assignees).toEqual(['li@cn.example.com'])
  })
})

// Every write answers with the whole ticket — that is the contract the store relies on, because it
// replaces the row it holds with whatever came back rather than merging into it. A write that
// answers with a half-built ticket therefore does not just omit data, it *erases* what the panel was
// already showing: the files vanish from Files / Images, the roster from the assignee list. The
// ticket in ERPNext is untouched, which is what makes it confusing to look at.
//
// setAssignees() already re-reads all three collections after its write; these are the paths that
// did not.
describe('a write answers with the whole ticket, not a stripped one', () => {
  const FILE = {
    name: 'f1',
    file_name: 'crash.png',
    file_size: 12,
    creation: '2026-07-30 11:00:00',
  }
  const TODO = { name: 'todo-1', allocated_to: 'li@cn.example.com', status: 'Open' }

  // A ticket that has everything a detail panel shows: a file, an assignee and a comment.
  function makeFurnished() {
    const { client, tickets } = fakeFrappe()
    tickets.set('HD-7', { name: 'HD-7', subject: 'Crash', status: 'Open' })
    const comments: FrappeDoc[] = [
      {
        name: 'c1',
        content: 'looking into it',
        commented_by: 'becker@de.example.com',
        creation: '2026-07-30 12:00:00',
      },
    ]
    const furnished = {
      ...client,
      listDocs: async (doctype: string, filters?: Record<string, unknown>) => {
        if (doctype === 'File') return [FILE]
        if (doctype === 'ToDo') return [TODO]
        return client.listDocs(doctype, filters)
      },
      getTicketActivities: async () => ({ comments, history: [] }),
    }
    const gov = new GovernanceService(new AuditStore())
    gov.registerWrite(
      'relay.ticket.update',
      'relay.ticket.transition',
      'relay.ticket.status',
      'relay.thread.post',
    )
    const svc = new RelayService(
      { forIdentity: async () => furnished } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc }
  }

  it('keeps the files on the ticket after a comment is posted', async () => {
    const { svc } = makeFurnished()

    const res = await svc.postThread(WANG, {
      id: 'HD-7',
      side: 'CN',
      author: 'wang',
      source: 'user',
      lang: 'zh',
      text: 'on it',
    })

    expect(res.ticket.attachments.map((a) => a.fileName)).toEqual(['crash.png'])
  })

  it('keeps the assignees on the ticket after a comment is posted', async () => {
    const { svc } = makeFurnished()

    const res = await svc.postThread(WANG, {
      id: 'HD-7',
      side: 'CN',
      author: 'wang',
      source: 'user',
      lang: 'zh',
      text: 'on it',
    })

    expect(res.ticket.assignees).toEqual(['li@cn.example.com'])
  })

  it('keeps the files on the ticket after a PATCH', async () => {
    const { svc } = makeFurnished()

    const t = await svc.update(WANG, { id: 'HD-7', patch: { description: 'more detail' } })

    expect(t.attachments.map((a) => a.fileName)).toEqual(['crash.png'])
  })

  it('keeps the assignees on the ticket after a PATCH', async () => {
    const { svc } = makeFurnished()

    const t = await svc.update(WANG, { id: 'HD-7', patch: { description: 'more detail' } })

    expect(t.assignees).toEqual(['li@cn.example.com'])
  })

  it('keeps the files, comments and assignees on the ticket after a transition', async () => {
    const { svc } = makeFurnished()

    const t = await svc.transition(WANG, { id: 'HD-7', action: 'Accept' })

    expect(t.attachments.map((a) => a.fileName)).toEqual(['crash.png'])
    expect(t.assignees).toEqual(['li@cn.example.com'])
    expect(t.comments.map((c) => c.text)).toEqual(['looking into it'])
  })

  it('keeps the files, comments and assignees on the ticket after a status change', async () => {
    const { svc } = makeFurnished()

    const t = await svc.setStatus(WANG, { id: 'HD-7', status: 'Done' })

    expect(t.attachments.map((a) => a.fileName)).toEqual(['crash.png'])
    expect(t.assignees).toEqual(['li@cn.example.com'])
    expect(t.comments.map((c) => c.text)).toEqual(['looking into it'])
  })
})

// Pulling "what is this ticket asking for" out of a ticket's description. Derived on request and
// never stored, so the only thing that can go stale is the description itself.
describe('RelayService.digestTicket', () => {
  // Two comments with explicit, distinct creations — the ordering assertion below is about time, and
  // seeding them through the double's createDoc would stamp both with the same instant and leave the
  // test proving nothing but insertion order.
  const SEEDED_COMMENTS: FrappeDoc[] = [
    { name: 'c1', content: '<p>Spec finalised.</p>', creation: '2026-06-07 09:00:00' },
    { name: 'c2', content: '<p>Actually, drop the retries.</p>', creation: '2026-06-08 09:00:00' },
  ]

  function makeWithDigest(comments: FrappeDoc[] = SEEDED_COMMENTS) {
    const { client, tickets } = fakeFrappe()
    const { svc: digest, calls } = fakeDigestService()
    const gov = new GovernanceService(new AuditStore())
    const digestClient = {
      ...client,
      getTicketActivities: async () => ({ comments, history: [] }),
    }
    const svc = new RelayService(
      { forIdentity: async () => digestClient } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      digest as never,
    )
    return { svc, calls, tickets }
  }

  // The stored description, flattened — not the rendered one. ERPNext keeps it as HTML, and handing
  // the model markup would spend tokens on tags and invite them back out in the answer.
  it('digests the stored description, flattened out of its HTML', async () => {
    const { svc, calls, tickets } = makeWithDigest()
    tickets.set('9', {
      name: 9,
      subject: 'S',
      description: '<p>Export the mandates</p><p>Retry the rejected ones</p>',
    })

    await svc.digestTicket(WANG, '9', 'zh')

    expect(calls).toHaveLength(1)
    expect(calls[0].source.description).toBe('Export the mandates\nRetry the rejected ones')
    expect(calls[0].lang).toBe('zh')
  })

  // The thread is where a ticket's requirements move after it is raised, so the digest reads it too.
  // Flattened and in order, which is what makes "later supersedes earlier" mean anything.
  it('hands over the ticket’s comments, oldest first, alongside the description', async () => {
    const { svc, calls, tickets } = makeWithDigest()
    tickets.set('9', { name: 9, subject: 'S', description: '<p>Export the mandates</p>' })

    await svc.digestTicket(WANG, '9', 'en')

    expect(calls[0].source.comments).toEqual(['Spec finalised.', 'Actually, drop the retries.'])
  })

  it('answers with the headline and todos the model produced', async () => {
    const { svc, tickets } = makeWithDigest()
    tickets.set('9', { name: 9, subject: 'S', description: '<p>Do the thing</p>' })

    const d = await svc.digestTicket(WANG, '9', 'en')

    expect(d).toEqual({ headline: 'en:headline', todos: ['Do the thing'] })
  })

  // Reading a ticket that is not there is a 404, not an empty digest — the same answer every other
  // read on this service gives, so the frontend already knows what to do with it.
  it('refuses a ticket that does not exist', async () => {
    const { svc } = makeWithDigest()
    await expect(svc.digestTicket(WANG, 'nope', 'en')).rejects.toBeTruthy()
  })

  // Sending the user's description to the model is egress, and egress is the thing the envelope
  // exists to record. Read-only: nothing about a digest changes the ticket.
  it('records the call in the audit trail without registering a write', async () => {
    const { client } = fakeFrappe()
    const audit = new AuditStore()
    const gov = new GovernanceService(audit)
    gov.registerWrite('relay.ticket.create')
    const svc = new RelayService(
      { forIdentity: async () => client } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    await svc.create(WANG, CREATE)

    await svc.digestTicket(WANG, '1', 'en')

    const [entry] = audit.list({ action: 'relay.ticket.digest' })
    expect(entry).toBeDefined()
    expect(entry.outcome).toBe('ok')
    expect(gov.isWriteAllowed('relay.ticket.digest')).toBe(false)
  })
})
// REQ-0038: the live instance has our six labels as HD Ticket Status records and none of the native
// ones, so `Mark Done` -> 'Resolved' was rejected with a 417 that project() swallows.
describe('RelayService.transition against a 2B instance', () => {
  function makeWith(statusRecords: FrappeDoc[] | Error) {
    const { client, tickets } = fakeFrappe()
    tickets.set('HD-0001', { name: 'HD-0001', subject: 's', status: 'Open' })
    const listDocs = jest.spyOn(client, 'listDocs').mockImplementation(async (dt) => {
      if (dt !== 'HD Ticket Status') return []
      if (statusRecords instanceof Error) throw statusRecords
      return statusRecords
    })
    const updateDoc = jest.spyOn(client, 'updateDoc')
    const gov = new GovernanceService(new AuditStore())
    gov.registerWrite('relay.ticket.transition')
    const svc = new RelayService(
      { forIdentity: async () => client } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc, listDocs, updateDoc }
  }

  const LABELS = [{ name: 'Open' }, { name: 'In Dev' }, { name: 'Done' }, { name: 'Cancelled' }]

  it('writes the precise label the instance actually has', async () => {
    const { svc, updateDoc } = makeWith(LABELS)

    await svc.transition(WANG, { id: 'HD-0001', action: 'Mark Done' })

    expect(updateDoc).toHaveBeenCalledWith('HD Ticket', 'HD-0001', { status: 'Done' })
  })

  // Deployment shape, not per-request state — and a status list read per transition would put an
  // extra ERPNext round trip inside every reconcile that projects.
  it('reads the status vocabulary once, not per transition', async () => {
    const { svc, listDocs } = makeWith(LABELS)

    await svc.transition(WANG, { id: 'HD-0001', action: 'Start Dev' })
    await svc.transition(WANG, { id: 'HD-0001', action: 'Mark Done' })

    expect(listDocs.mock.calls.filter((c) => c[0] === 'HD Ticket Status')).toHaveLength(1)
  })

  it('keeps the native mapping when the status list cannot be read', async () => {
    const { svc, updateDoc } = makeWith(new Error('403 Insufficient Permission'))

    await svc.transition(WANG, { id: 'HD-0001', action: 'Mark Done' })

    expect(updateDoc).toHaveBeenCalledWith('HD Ticket', 'HD-0001', { status: 'Resolved' })
  })
})

describe('RelayService.readBody', () => {
  function makeWithTicket(doc: FrappeDoc) {
    const { client, tickets } = fakeFrappe()
    tickets.set(String(doc.name), doc)
    const gov = new GovernanceService(new AuditStore())
    const translate = jest.fn()
    const listDocs = jest.spyOn(client, 'listDocs')
    const svc = new RelayService(
      { forIdentity: async () => client } as never,
      gov,
      { translate } as never,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc, translate, listDocs }
  }

  it('returns the subject and the description as plain text', async () => {
    const { svc } = makeWithTicket({
      name: 'HD-0007',
      subject: 'Add a health endpoint',
      description: '<p>It should return <b>200</b>.</p>',
      status: 'Replied',
    })

    await expect(svc.readBody(WANG, 'HD-0007')).resolves.toBe(
      'Add a health endpoint\n\nIt should return 200.',
    )
  })

  // The whole point of a second read path next to get(): this one runs per agent dispatch and must
  // not cost a model call (withTitle) or a second round trip for comments the agent never sees.
  it('translates no title and reads no comments', async () => {
    const { svc, translate, listDocs } = makeWithTicket({
      name: 'HD-0007',
      subject: 's',
      description: '<p>d</p>',
    })

    await svc.readBody(WANG, 'HD-0007')

    expect(translate).not.toHaveBeenCalled()
    expect(listDocs).not.toHaveBeenCalled()
  })

  // A missing ticket must not degrade to an empty body: the caller dispatches a paid agent run on
  // the strength of this string, and an agent told nothing produces something plausible and wrong.
  it('propagates a failed read instead of returning an empty body', async () => {
    const { svc } = makeWithTicket({ name: 'HD-0007', subject: 's' })

    await expect(svc.readBody(WANG, 'HD-0404')).rejects.toThrow('not found')
  })
})

// The fields a repository's title convention needs (`config-model/repo-convention.ts`), read off the
// one HD Ticket document: each named field's value, `null` when the ticket carries none.
describe('RelayService.readTicketFields', () => {
  function makeWithTicket(doc: FrappeDoc) {
    const { client, tickets } = fakeFrappe()
    tickets.set(String(doc.name), doc)
    const listDocs = jest.spyOn(client, 'listDocs')
    const svc = new RelayService(
      { forIdentity: async () => client } as never,
      new GovernanceService(new AuditStore()),
      { translate: jest.fn() } as never,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc, listDocs }
  }

  it('maps each named field to its value, and a missing or empty one to null', async () => {
    const { svc, listDocs } = makeWithTicket({
      name: 'HD-0119',
      subject: 's',
      custom_jira_key: 'SAMPLEAPP-42',
      customer: '',
      priority_rank: 3,
    })

    await expect(
      svc.readTicketFields(WANG, 'HD-0119', [
        'custom_jira_key',
        'customer',
        'priority_rank',
        'custom_unknown',
      ]),
    ).resolves.toEqual({
      custom_jira_key: 'SAMPLEAPP-42',
      customer: null,
      priority_rank: '3',
      custom_unknown: null,
    })
    expect(listDocs).not.toHaveBeenCalled()
  })

  it('propagates a failed read instead of answering every field null', async () => {
    const { svc } = makeWithTicket({ name: 'HD-0119', subject: 's' })
    await expect(svc.readTicketFields(WANG, 'HD-0404', ['custom_jira_key'])).rejects.toThrow(
      'not found',
    )
  })
})

// A ticket deleted in ERPNext (design record 2026-10-15, 7.1): the single-ticket read answers 404,
// and the sweep's probe tells "gone" from "could not ask".
describe('RelayService: a ticket ERPNext does not have', () => {
  function withClient(getDoc: FrappeRestClient['getDoc']) {
    const client: FrappeRestClient = {
      getDoc,
      listDocs: async () => [],
      createDoc: async () => ({}),
      updateDoc: async () => ({}),
    }
    return new RelayService(
      { forIdentity: async () => client } as never,
      new GovernanceService(new AuditStore()),
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
  }

  it('answers the read of a missing ticket with a 404, not a 500', async () => {
    const { svc } = make()
    await expect(svc.get(WANG, '77')).rejects.toThrow(NotFoundException)
  })

  it('keeps every other failure of the read as it was', async () => {
    const outage = new FrappeStatusError(503, 'ERPNext 503: Service Unavailable')
    const svc = withClient(async () => {
      throw outage
    })
    await expect(svc.get(WANG, '77')).rejects.toBe(outage)
  })

  it('probes a ticket: gone only on a 404, present when it reads', async () => {
    const { svc } = make()
    const created = await svc.create(WANG, CREATE)
    expect(await svc.probeTicket(WANG, created.id)).toBe('present')
    expect(await svc.probeTicket(WANG, '77')).toBe('gone')
  })

  it('throws from the probe when ERPNext could not be asked, so nothing is concluded', async () => {
    const svc = withClient(async () => {
      throw new Error('ERPNext unreachable: timed out after 10000ms')
    })
    await expect(svc.probeTicket(WANG, '77')).rejects.toThrow(/unreachable/)
    const refused = withClient(async () => {
      throw new FrappeStatusError(403, 'ERPNext 403: PermissionError')
    })
    await expect(refused.probeTicket(WANG, '77')).rejects.toThrow(/403/)
  })
})

// Jira as a second source: a ticket id with a configured project key goes to JiraRelayService, every
// other id stays on ERPNext. Reads without an id pick the source by an explicit `source`.
describe('RelayService: the Jira source', () => {
  const JIRA_ROW = { id: 'WB-1', status: 'Open', ticketType: 'Task', repo: '', modified: 'j1' }

  function fakeJira(keys = ['WB']) {
    let onWrite: () => void = () => undefined
    const answer = (value: unknown) => jest.fn(async (..._args: unknown[]) => value)
    const jira = {
      owns: (id: string) => isJiraTicketId({ projectKeys: keys } as never, id),
      setOnWrite: (fn: () => void) => {
        onWrite = fn
      },
      fireWrite: () => onWrite(),
      whoAmI: answer('wang@jira'),
      list: answer([{ id: 'WB-1', source: 'jira' }]),
      listStatuses: answer([JIRA_ROW]),
      listStatusOptions: jest.fn(() => [{ name: 'Open', category: 'Open' }]),
      listTicketTypeOptions: answer([{ name: 'Task' }]),
      searchAgents: answer([{ value: 'a@jira' }]),
      create: answer({ id: 'WB-2', source: 'jira' }),
      createWithAttachments: answer({ ticket: { id: 'WB-2' }, failedAttachments: [] }),
      readProse: answer({
        subject: 'Jira subject',
        description: 'Jira body',
        comments: [{ id: '10', text: 'Jira comment' }],
      }),
      get: answer({ id: 'WB-1' }),
      readAttachment: answer({ fileName: 'a', content: new Uint8Array() }),
      readBody: answer('body'),
      readTicketFields: answer({}),
      readTicketParts: answer({}),
      readParticipants: answer({ creator: '', assignees: [] }),
      probeTicket: answer('present'),
      update: answer({ id: 'WB-1' }),
      transition: answer({ id: 'WB-1' }),
      setStatus: answer({ id: 'WB-1' }),
      setAssignees: answer({ id: 'WB-1' }),
      postThread: answer({ ticket: { id: 'WB-1' }, failedAttachments: [] }),
      readCommentTexts: answer([]),
      postPlainComment: answer(undefined),
      repliesForDay: answer([
        {
          ticketId: 'WB-1',
          subject: 'J',
          text: 'jira reply',
          author: 'a@x',
          at: '2026-06-10 09:00:00.000',
          atUtc: '2026-06-10T09:00:00.000Z',
        },
      ]),
    }
    return jira
  }

  function makeJira(
    opts: {
      jira?: ReturnType<typeof fakeJira> | null
      internal?: ReturnType<typeof fakeJira> | null
      erpnext?: boolean
      digest?: unknown
    } = {},
  ) {
    const { client, tickets } = fakeFrappe()
    const frappe = {
      configured: opts.erpnext ?? true,
      timeZone: 'Europe/Berlin',
      forIdentity: jest.fn(async () => client),
    }
    const gov = new GovernanceService(new AuditStore())
    gov.registerWrite('relay.ticket.create', 'relay.thread.post')
    const jira = opts.jira === undefined ? fakeJira() : opts.jira
    const svc = new RelayService(
      frappe as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      (opts.digest ?? fakeDigest) as never,
      jira as never,
      (opts.internal ?? null) as never,
    )
    return { svc, frappe, jira: jira!, tickets }
  }

  it('reads a ticket with a configured Jira key from Jira, never from ERPNext', async () => {
    const { svc, frappe, jira } = makeJira()
    expect(await svc.get(WANG, 'WB-1')).toEqual({ id: 'WB-1' })
    expect(jira.get).toHaveBeenCalledWith(WANG, 'WB-1')
    expect(frappe.forIdentity).not.toHaveBeenCalled()
  })

  // Review focus 1: a Jira-shaped id whose key nobody configured is an ERPNext id.
  it('keeps a Jira-shaped id with an unconfigured key on ERPNext', async () => {
    const { svc, frappe, jira } = makeJira()
    await expect(svc.get(WANG, 'ABC-1')).rejects.toThrow(NotFoundException)
    expect(frappe.forIdentity).toHaveBeenCalled()
    expect(jira.get).not.toHaveBeenCalled()
  })

  // Every RelayService method that takes a ticket id, paired with the source method it hands to.
  function idCalls(
    svc: RelayService,
    id: string,
  ): Array<[keyof ReturnType<typeof fakeJira>, () => Promise<unknown>]> {
    return [
      ['readAttachment', () => svc.readAttachment(WANG, id, 'f')],
      ['readBody', () => svc.readBody(WANG, id)],
      ['readTicketFields', () => svc.readTicketFields(WANG, id, ['x'])],
      ['readTicketParts', () => svc.readTicketParts(WANG, id)],
      ['readParticipants', () => svc.readParticipants(WANG, id)],
      ['probeTicket', () => svc.probeTicket(WANG, id)],
      ['update', () => svc.update(WANG, { id, patch: { description: 'x' } })],
      ['transition', () => svc.transition(WANG, { id, action: 'Accept' } as never)],
      ['setStatus', () => svc.setStatus(WANG, { id, status: 'Done' } as never)],
      ['setAssignees', () => svc.setAssignees(WANG, { id, assignees: [] })],
      ['postThread', () => svc.postThread(WANG, { id, text: 'hi' } as never)],
      ['readCommentTexts', () => svc.readCommentTexts(WANG, id)],
      ['postPlainComment', () => svc.postPlainComment(WANG, id, 'hi')],
    ]
  }

  it('routes every ticket-id method to Jira for a Jira id', async () => {
    const { svc, frappe, jira } = makeJira()
    const calls = idCalls(svc, 'WB-1')
    for (const [name, call] of calls) {
      await call()
      expect(jira[name]).toHaveBeenCalled()
    }
    expect(frappe.forIdentity).not.toHaveBeenCalled()
  })

  // The translation and the digest stay RelayService's: only the text comes from Jira.
  it('translates and digests a Jira ticket from Jira prose through the shared services', async () => {
    const { svc: digest, calls } = fakeDigestService()
    const { svc, frappe, jira } = makeJira({ digest })
    const tr = await svc.translateTicket(WANG, 'WB-1', 'de')
    expect(tr).toEqual({
      lang: 'de',
      title: 'de:Jira subject',
      description: 'de:Jira body',
      comments: { '10': 'de:Jira comment' },
    })
    await svc.digestTicket(WANG, 'WB-1', 'en')
    expect(calls[0].source).toEqual({ description: 'Jira body', comments: ['Jira comment'] })
    expect(jira.readProse).toHaveBeenCalledTimes(2)
    expect(frappe.forIdentity).not.toHaveBeenCalled()
  })

  it('lists, creates and reads vocabularies from Jira when source is jira', async () => {
    const { svc, frappe, jira } = makeJira()
    expect(await svc.list(WANG, { source: 'jira', open: true })).toEqual([
      { id: 'WB-1', source: 'jira' },
    ])
    expect(jira.list).toHaveBeenCalledWith(WANG, { open: true })
    await svc.create(WANG, { ...CREATE, source: 'jira' })
    expect(jira.create).toHaveBeenCalled()
    await svc.createWithAttachments(WANG, { ...CREATE, source: 'jira' }, [], ['a'])
    expect(jira.createWithAttachments).toHaveBeenCalledWith(
      WANG,
      { ...CREATE, source: 'jira' },
      [],
      ['a'],
    )
    expect(await svc.whoAmI(WANG, 'jira')).toBe('wang@jira')
    expect(await svc.searchAgents(WANG, 'a', 'jira')).toEqual([{ value: 'a@jira' }])
    expect(await svc.listStatusOptions(WANG, 'jira')).toEqual([{ name: 'Open', category: 'Open' }])
    expect(await svc.listTicketTypeOptions(WANG, 'jira')).toEqual([{ name: 'Task' }])
    expect(frappe.forIdentity).not.toHaveBeenCalled()
  })

  it('keeps ERPNext the default source', async () => {
    const { svc, frappe, jira } = makeJira()
    const created = await svc.create(WANG, CREATE)
    expect(created.id).toBe('1')
    expect(await svc.list(WANG)).toHaveLength(1)
    expect(await svc.whoAmI(WANG)).toBe('wang@de.example.com')
    expect(frappe.forIdentity).toHaveBeenCalled()
    expect(jira.create).not.toHaveBeenCalled()
    expect(jira.list).not.toHaveBeenCalled()
  })

  it('refuses source=jira with a 400 when Jira is not configured', async () => {
    const { svc } = makeJira({ jira: null })
    await expect(svc.list(WANG, { source: 'jira' })).rejects.toThrow('Jira is not configured')
    await expect(svc.list(WANG, { source: 'jira' })).rejects.toThrow(BadRequestException)
    await expect(svc.create(WANG, { ...CREATE, source: 'jira' })).rejects.toThrow(
      BadRequestException,
    )
    await expect(svc.whoAmI(WANG, 'jira')).rejects.toThrow(BadRequestException)
  })

  it('serves the sweep both sources in one list', async () => {
    const { svc } = makeJira()
    const created = await svc.create(WANG, CREATE)
    const rows = await svc.listStatuses(WANG)
    expect(rows.map((r) => r.id)).toEqual([created.id, 'WB-1'])
  })

  // A source that fails is left out of the pass, not the whole pass: the sweep concludes "gone"
  // only from a single probe read answering 404, never from a ticket missing from this list.
  it('serves the sweep the sources that answered when one fails', async () => {
    const jira = fakeJira()
    jira.listStatuses.mockRejectedValueOnce(new Error('Jira unreachable'))
    const { svc } = makeJira({ jira })
    const created = await svc.create(WANG, CREATE)
    const rows = await svc.listStatuses(WANG)
    expect(rows.map((r) => r.id)).toEqual([created.id])
  })

  it('rejects the sweep read when every configured source fails', async () => {
    const jira = fakeJira()
    jira.listStatuses.mockRejectedValueOnce(new Error('Jira unreachable'))
    const { svc, frappe } = makeJira({ jira })
    frappe.forIdentity.mockRejectedValueOnce(new Error('ERPNext unreachable'))
    await expect(svc.listStatuses(WANG)).rejects.toThrow('ERPNext unreachable')
  })

  it('reads only the configured sources for the sweep', async () => {
    const { svc, frappe } = makeJira({ erpnext: false })
    expect((await svc.listStatuses(WANG)).map((r) => r.id)).toEqual(['WB-1'])
    expect(frappe.forIdentity).not.toHaveBeenCalled()
  })

  it('names the source a ticket id belongs to', () => {
    const { svc } = makeJira()
    expect(svc.sourceOf('WB-1')).toBe('jira')
    expect(svc.sourceOf('AIWB-2')).toBe('internal')
    expect(svc.sourceOf('HD-1')).toBe('erpnext')
    expect(makeJira({ jira: null }).svc.sourceOf('WB-1')).toBe('erpnext')
  })

  // Review round 3: the ticket form offers workbench projects only for a source whose tickets can
  // carry one; a Jira deployment without JIRA_FIELD_PROJECT cannot.
  it('names the sources whose tickets can carry a workbench project', () => {
    const carrying = fakeJira()
    Object.assign(carrying, { carriesProjects: () => true })
    const bare = fakeJira()
    Object.assign(bare, { carriesProjects: () => false })
    expect(makeJira({ jira: carrying }).svc.projectSources()).toEqual(['erpnext', 'jira'])
    expect(makeJira({ jira: bare }).svc.projectSources()).toEqual(['erpnext'])
    expect(makeJira({ jira: null, internal: fakeJira() }).svc.projectSources()).toEqual([
      'erpnext',
      'internal',
    ])
  })

  it('names the configured sources', () => {
    expect(makeJira().svc.sources()).toEqual(['erpnext', 'jira'])
    expect(makeJira({ jira: null }).svc.sources()).toEqual(['erpnext'])
    expect(makeJira({ erpnext: false }).svc.sources()).toEqual(['jira'])
  })

  it('clears the cached lists when Jira reports a write', async () => {
    const { svc, frappe, jira } = makeJira()
    // ERPNext reads, not credential lookups: the credential is resolved on every list, since on the
    // shared key it decides whose cache entry applies.
    const reads = jest.spyOn(await frappe.forIdentity(), 'listDocs')
    await svc.list(WANG)
    await svc.list(WANG)
    const afterOne = reads.mock.calls.length
    expect(afterOne).toBeGreaterThan(0)
    await svc.list(WANG)
    expect(reads.mock.calls).toHaveLength(afterOne)
    jira.fireWrite()
    await svc.list(WANG)
    expect(reads.mock.calls.length).toBeGreaterThan(afterOne)
  })

  // The handoff digest's replies come from every configured source, tolerating one that fails.
  describe('repliesForDay across sources', () => {
    const internalWith = () => {
      const internal = { ...fakeJira(), owns: isInternalTicketId }
      internal.repliesForDay.mockResolvedValue([
        {
          ticketId: 'AIWB-1',
          subject: 'I',
          text: 'internal reply',
          author: 'alice',
          at: '2026-06-10 23:59:00.000',
          atUtc: '2026-06-10T23:59:00.000Z',
        },
      ])
      return internal
    }
    const post = async (svc: RelayService) => {
      const t = await svc.create(WANG, CREATE)
      await svc.postThread(WANG, {
        id: t.id,
        side: 'CN',
        author: 'wang',
        source: 'user',
        lang: 'en',
        text: 'erpnext reply',
      })
    }

    it('merges the replies of every configured source, newest first', async () => {
      const internal = internalWith()
      const { svc, jira } = makeJira({ internal })
      await post(svc)
      const replies = await svc.repliesForDay(WANG, '2026-06-10')
      expect(replies.map((r) => r.text)).toEqual(['internal reply', 'jira reply', 'erpnext reply'])
      expect(jira.repliesForDay).toHaveBeenCalledWith(WANG, '2026-06-10')
      expect(internal.repliesForDay).toHaveBeenCalledWith(WANG, '2026-06-10')
    })

    // L-0208: ERPNext's 07:00 is Europe/Berlin summer time (05:00 UTC), so a Jira reply at 06:00 UTC
    // is the newer one although it is the smaller string.
    it('orders the merged replies by UTC time, not by the source-local strings', async () => {
      const jira = fakeJira()
      jira.repliesForDay.mockResolvedValue([
        {
          ticketId: 'WB-1',
          subject: 'J',
          text: 'jira reply',
          author: 'a@x',
          at: '2026-06-10 06:00:00.000',
          atUtc: '2026-06-10T06:00:00.000Z',
        },
      ])
      const { svc } = makeJira({ jira })
      await post(svc)
      const replies = await svc.repliesForDay(WANG, '2026-06-10')
      expect(replies.map((r) => [r.text, r.at, r.atUtc])).toEqual([
        ['jira reply', '2026-06-10 06:00:00.000', '2026-06-10T06:00:00.000Z'],
        ['erpnext reply', '2026-06-10 07:00:00', '2026-06-10T05:00:00.000Z'],
      ])
    })

    it('leaves out a failing source and rejects only when every source fails', async () => {
      const jira = fakeJira()
      jira.repliesForDay.mockRejectedValue(new Error('Jira unreachable'))
      const { svc, frappe } = makeJira({ jira, internal: internalWith() })
      await post(svc)
      expect((await svc.repliesForDay(WANG, '2026-06-10')).map((r) => r.text)).toEqual([
        'internal reply',
        'erpnext reply',
      ])
      const internal = internalWith()
      internal.repliesForDay.mockRejectedValue(new Error('store down'))
      const down = makeJira({ jira, internal })
      down.frappe.forIdentity.mockRejectedValue(new Error('ERPNext unreachable'))
      await expect(down.svc.repliesForDay(WANG, '2026-06-10')).rejects.toThrow(
        'ERPNext unreachable',
      )
      expect(frappe.forIdentity).toHaveBeenCalled()
    })

    it('reads no ERPNext replies when only other sources are configured', async () => {
      const { svc, frappe } = makeJira({ erpnext: false })
      expect((await svc.repliesForDay(WANG, '2026-06-10')).map((r) => r.text)).toEqual([
        'jira reply',
      ])
      expect(frappe.forIdentity).not.toHaveBeenCalled()
    })
  })

  // The Jira list is a full JQL read per call, so it sits behind the same list cache as ERPNext's.
  it('caches the Jira list per query and reads it again after a write', async () => {
    const { svc, jira } = makeJira()
    await svc.list(WANG, { source: 'jira', open: true })
    await svc.list(WANG, { source: 'jira', open: true })
    expect(jira.list).toHaveBeenCalledTimes(1)
    await svc.list(WANG, { source: 'jira' })
    expect(jira.list).toHaveBeenCalledTimes(2)
    // An ERPNext list with the same query is its own entry.
    await svc.list(WANG, { open: true })
    expect(jira.list).toHaveBeenCalledTimes(2)
    jira.fireWrite()
    await svc.list(WANG, { source: 'jira', open: true })
    expect(jira.list).toHaveBeenCalledTimes(3)
  })

  // The built-in engine is the third source, owning `AIWB-<n>` ids; bound only when switched on.
  describe('the internal source', () => {
    const AIWB_ROW = { id: 'AIWB-1', status: 'Open', ticketType: 'Bug', repo: '', modified: 'i1' }

    function fakeInternal() {
      const internal = { ...fakeJira(), owns: isInternalTicketId }
      internal.get.mockResolvedValue({ id: 'AIWB-1' })
      internal.list.mockResolvedValue([{ id: 'AIWB-1', source: 'internal' }])
      internal.listStatuses.mockResolvedValue([AIWB_ROW])
      return internal
    }

    it('reads an AIWB id from the internal source, never from ERPNext or Jira', async () => {
      const internal = fakeInternal()
      const { svc, frappe, jira } = makeJira({ internal })
      expect(await svc.get(WANG, 'AIWB-1')).toEqual({ id: 'AIWB-1' })
      expect(internal.get).toHaveBeenCalledWith(WANG, 'AIWB-1')
      expect(jira.get).not.toHaveBeenCalled()
      expect(frappe.forIdentity).not.toHaveBeenCalled()
    })

    it('routes every ticket-id method to the internal source for an AIWB id', async () => {
      const internal = fakeInternal()
      const { svc, frappe } = makeJira({ internal })
      for (const [name, call] of idCalls(svc, 'AIWB-1')) {
        await call()
        expect(internal[name]).toHaveBeenCalled()
      }
      expect(frappe.forIdentity).not.toHaveBeenCalled()
    })

    it('lists, creates and reads vocabularies from the internal source when source is internal', async () => {
      const internal = fakeInternal()
      const { svc, frappe, jira } = makeJira({ internal })
      expect(await svc.list(WANG, { source: 'internal', open: true })).toEqual([
        { id: 'AIWB-1', source: 'internal' },
      ])
      expect(internal.list).toHaveBeenCalledWith(WANG, { open: true })
      await svc.create(WANG, { ...CREATE, source: 'internal' })
      await svc.createWithAttachments(WANG, { ...CREATE, source: 'internal' }, [], [])
      await svc.whoAmI(WANG, 'internal')
      await svc.searchAgents(WANG, 'a', 'internal')
      await svc.listStatusOptions(WANG, 'internal')
      await svc.listTicketTypeOptions(WANG, 'internal')
      for (const name of [
        'create',
        'createWithAttachments',
        'whoAmI',
        'searchAgents',
        'listStatusOptions',
        'listTicketTypeOptions',
      ] as const) {
        expect(internal[name]).toHaveBeenCalled()
        expect(jira[name]).not.toHaveBeenCalled()
      }
      expect(frappe.forIdentity).not.toHaveBeenCalled()
    })

    it('serves the sweep all three sources in one list', async () => {
      const { svc } = makeJira({ internal: fakeInternal() })
      const created = await svc.create(WANG, CREATE)
      expect((await svc.listStatuses(WANG)).map((r) => r.id)).toEqual([
        created.id,
        'WB-1',
        'AIWB-1',
      ])
    })

    it('names all three sources', () => {
      expect(makeJira({ internal: fakeInternal() }).svc.sources()).toEqual([
        'erpnext',
        'jira',
        'internal',
      ])
    })

    it('caches the internal list and reads it again after a write', async () => {
      const internal = fakeInternal()
      const { svc } = makeJira({ internal })
      await svc.list(WANG, { source: 'internal' })
      await svc.list(WANG, { source: 'internal' })
      expect(internal.list).toHaveBeenCalledTimes(1)
      internal.fireWrite()
      await svc.list(WANG, { source: 'internal' })
      expect(internal.list).toHaveBeenCalledTimes(2)
    })

    it('clears the cached lists when the internal source reports a write', async () => {
      const internal = fakeInternal()
      const { svc, frappe } = makeJira({ internal })
      await svc.list(WANG)
      internal.fireWrite()
      await svc.list(WANG)
      expect(frappe.forIdentity).toHaveBeenCalledTimes(2)
    })

    describe('switched off', () => {
      it('answers every ticket-id method for an AIWB id with a 404 naming the switch', async () => {
        const { svc, frappe } = makeJira({ internal: null })
        await expect(svc.get(WANG, 'AIWB-1')).rejects.toThrow('Internal tickets are switched off')
        for (const [, call] of idCalls(svc, 'AIWB-1')) {
          await expect(call()).rejects.toThrow(NotFoundException)
          await expect(call()).rejects.toThrow('Internal tickets are switched off')
        }
        await expect(svc.translateTicket(WANG, 'AIWB-1', 'de')).rejects.toThrow(
          'Internal tickets are switched off',
        )
        expect(frappe.forIdentity).not.toHaveBeenCalled()
      })

      // Review focus 1: a run on an AIWB ticket is left alone, so the probe rejects, never 'gone'.
      it('rejects the sweep probe rather than answering gone', async () => {
        const { svc } = makeJira({ internal: null })
        await expect(svc.probeTicket(WANG, 'AIWB-1')).rejects.toThrow(NotFoundException)
      })

      it('leaves internal rows out of the sweep read and the source list', async () => {
        const { svc } = makeJira({ internal: null })
        const created = await svc.create(WANG, CREATE)
        expect((await svc.listStatuses(WANG)).map((r) => r.id)).toEqual([created.id, 'WB-1'])
        expect(svc.sources()).toEqual(['erpnext', 'jira'])
      })

      it('refuses source=internal with a 400', async () => {
        const { svc } = makeJira({ internal: null })
        await expect(svc.list(WANG, { source: 'internal' })).rejects.toThrow(BadRequestException)
        await expect(svc.list(WANG, { source: 'internal' })).rejects.toThrow(
          'Internal tickets are switched off',
        )
        await expect(svc.create(WANG, { ...CREATE, source: 'internal' })).rejects.toThrow(
          BadRequestException,
        )
        await expect(svc.listStatusOptions(WANG, 'internal')).rejects.toThrow(BadRequestException)
      })
    })
  })
})

// Under the deployment's global ERPNext key every person reaches ERPNext as the same service
// account, so its `get_logged_user` says nothing about who is acting. The person's SSO email is
// their ERPNext identity instead; without one, who they are in ERPNext is undecidable.
describe('RelayService under the shared ERPNext key', () => {
  const PERSON: Identity = {
    username: 'wang',
    role: 'CN Developer',
    side: 'CN',
    email: 'wang@de.example.com',
  }
  const NO_EMAIL: Identity = { username: 'demo', role: 'CN Developer', side: 'CN' }

  function makeShared(shared = true) {
    const { client, tickets } = fakeFrappe()
    let asked = 0
    let listed = 0
    const sharedClient = {
      ...client,
      sharedCredential: shared,
      whoAmI: async () => (asked++, 'svc@erp.example'),
      listDocs: (...args: Parameters<FrappeRestClient['listDocs']>) => {
        if (args[0] === 'HD Ticket') listed++
        return client.listDocs(...args)
      },
    }
    const gov = new GovernanceService(new AuditStore())
    gov.registerWrite('relay.ticket.create', 'relay.thread.post')
    const svc = new RelayService(
      { forIdentity: async () => sharedClient, timeZone: 'UTC' } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify as never,
      fakeTextgenAvailable as never,
      fakeTranslations,
      fakeDigest,
    )
    return { svc, tickets, asked: () => asked, listed: () => listed }
  }

  it("answers whoAmI with the person's SSO email, without asking ERPNext", async () => {
    const { svc, asked } = makeShared()
    expect(await svc.whoAmI(PERSON)).toBe('wang@de.example.com')
    expect(asked()).toBe(0)
  })

  // An undecidable identity must never match: the debug terminal and the attempt claim compare it
  // with a ticket's creator and assignees, and the service account is creator of every shared ticket.
  it('refuses whoAmI for a person without an email', async () => {
    const { svc } = makeShared()
    const refusal = await svc.whoAmI(NO_EMAIL).catch((e: unknown) => e)
    expect(refusal).toBeInstanceOf(BadRequestException)
    expect((refusal as BadRequestException).getResponse()).toMatchObject({
      code: 'erpnext-identity-unknown',
    })
  })

  it('records the person as the ticket raiser', async () => {
    const { svc, tickets } = makeShared()
    const t = await svc.create(PERSON, CREATE)
    expect(tickets.get(t.id)?.raised_by).toBe('wang@de.example.com')
  })

  it('records nobody as raiser for a person without an email', async () => {
    const { svc, tickets } = makeShared()
    const t = await svc.create(NO_EMAIL, CREATE)
    expect(tickets.get(t.id)?.raised_by).toBeUndefined()
  })

  it('leaves the raiser to ERPNext under a personal credential', async () => {
    const { svc, tickets } = makeShared(false)
    const t = await svc.create(PERSON, CREATE)
    expect(tickets.get(t.id)?.raised_by).toBeUndefined()
  })

  // The author ERPNext shows is the service account, so the comment names the person itself.
  it('names the person in a posted comment', async () => {
    const { svc } = makeShared()
    const t = await svc.create(PERSON, CREATE)
    const posted = await svc.postThread(PERSON, {
      id: t.id,
      side: 'CN',
      author: 'wang',
      source: 'user',
      lang: 'en',
      text: 'who said this',
    })
    const last = posted.ticket.comments.at(-1)
    expect(last?.author).toBe('svc@erp.example')
    expect(last?.text).toBe('[wang@de.example.com via Workbench] who said this')
  })

  it('names a person without an email by their login', async () => {
    const { svc } = makeShared()
    const t = await svc.create(NO_EMAIL, CREATE)
    const posted = await svc.postThread(NO_EMAIL, {
      id: t.id,
      side: 'CN',
      author: 'demo',
      source: 'user',
      lang: 'en',
      text: 'hello',
    })
    expect(posted.ticket.comments.at(-1)?.text).toBe('[demo via Workbench] hello')
  })

  // The sweep's ticket claims are read back by their leading marker; a prefix would hide them.
  it('posts an unattended plain comment unchanged', async () => {
    const { svc } = makeShared()
    const t = await svc.create(PERSON, CREATE)
    await svc.postPlainComment(PERSON, t.id, '[aiwb-claim dep-1] claimed')
    const texts = await svc.readCommentTexts(PERSON, t.id)
    expect(texts.at(-1)?.text).toBe('[aiwb-claim dep-1] claimed')
  })

  // Every person reads the same data through the same key, so one cached list serves them all.
  it('shares the cached ticket list between people', async () => {
    const { svc, listed } = makeShared()
    await svc.list(PERSON)
    await svc.list(NO_EMAIL)
    expect(listed()).toBe(1)
  })

  it('keeps the cached list per person under personal credentials', async () => {
    const { svc, listed } = makeShared(false)
    await svc.list(PERSON)
    await svc.list(NO_EMAIL)
    expect(listed()).toBe(2)
  })
})

// Live 2026-11-16 (finding #1): under four concurrent creates ERPNext took over 10 s, the client gave
// up, and the workbench answered 500 although every ticket had landed; a retry would duplicate it.
describe('RelayService.create after ERPNext timed out', () => {
  function serviceWhoseCreateTimesOut(landed: boolean) {
    const { client, tickets } = fakeFrappe()
    const createDoc = jest.fn(async (_dt: string, doc: FrappeDoc) => {
      if (landed) {
        // ERPNext stamps `creation` in its own (here: UTC) wall clock.
        const creation = new Date().toISOString().replace('T', ' ').slice(0, 23)
        tickets.set('77', {
          ...doc,
          name: 77,
          status: 'Open',
          modified: 'm0',
          creation,
          owner: 'wang@de.example.com',
        })
      }
      throw new FrappeTimeoutError('ERPNext unreachable: timed out after 10000ms')
    })
    const listed: Array<Record<string, unknown> | undefined> = []
    const timingOut = {
      ...client,
      createDoc,
      listDocs: async (dt: string, filters?: Record<string, unknown>) => {
        listed.push(filters)
        return [...tickets.values()].filter((t) =>
          Object.entries(filters ?? {}).every(([k, v]) => t[k] === v),
        )
      },
    }
    const gov = new GovernanceService(new AuditStore())
    gov.registerWrite('relay.ticket.create')
    const svc = new RelayService(
      { forIdentity: async () => timingOut, timeZone: 'UTC' } as never,
      gov,
      titles,
      fakeSuggest,
      fakeClarify,
      fakeTextgenAvailable,
      fakeTranslations,
      fakeDigest,
    )
    return { svc, createDoc, listed }
  }

  it('returns the ticket the timed-out create made, without creating it again', async () => {
    const { svc, createDoc, listed } = serviceWhoseCreateTimesOut(true)
    const t = await svc.create(WANG, { ...CREATE, title: { de: '', en: 'Slow one', zh: '' } })
    expect(t.id).toBe('77')
    expect(createDoc).toHaveBeenCalledTimes(1)
    expect(listed).toContainEqual({ subject: 'Slow one', owner: 'wang@de.example.com' })
  })

  it('answers 504, not 500, when the ticket cannot be found after the timeout', async () => {
    const { svc, createDoc } = serviceWhoseCreateTimesOut(false)
    const pending = svc.create(WANG, { ...CREATE, title: { de: '', en: 'Lost one', zh: '' } })
    await expect(pending).rejects.toBeInstanceOf(GatewayTimeoutException)
    await expect(pending).rejects.toThrow(/may still have been created/)
    expect(createDoc).toHaveBeenCalledTimes(1)
  })
})
