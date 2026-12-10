import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { TICKET_PROJECTS_TTL_MS, useRelayStore } from '@/stores/relay'
import { MockRelayService } from '@/relay/mockProvider'
import type { RelayTicket } from '@/relay/contract'
import { ApiError } from '@/api'
import {
  ERPNEXT_CREDENTIAL_MISSING_CODE,
  ERPNEXT_CREDENTIAL_REJECTED_CODE,
  JIRA_CREDENTIAL_MISSING_CODE,
} from '@/relay/credential'

async function loadAll(store: ReturnType<typeof useRelayStore>) {
  await Promise.all([store.load(), store.loadVocab()])
}

// Over the mock provider (VITE_PROVIDER_MODE=mock in .env.test). The real /api/relay list returns
// lean rows (no thread); the detail read is what carries the clarification thread. Selecting a
// ticket must therefore refresh the row through the provider's get().
describe('relay store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    const auth = useAuthStore()
    auth.currentUser = { username: 'alice', name: 'A. Example', side: 'CN', role: 'CN Developer' }
  })

  it('select(id) refreshes the selected ticket from the provider detail read', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const seeded = store.tickets.find((t) => t.thread.length > 0)
    expect(seeded).toBeDefined()

    // Simulate the lean list row the real BFF returns: same ticket, thread not loaded yet.
    const i = store.tickets.findIndex((t) => t.id === seeded!.id)
    store.tickets[i] = { ...seeded!, thread: [] }

    await store.select(seeded!.id)

    expect(store.selectedId).toBe(seeded!.id)
    expect(store.selected?.thread.length).toBeGreaterThan(0)
  })

  // The dropdown's options come from ERPNext, not from a union type in the client, so load() has to
  // bring them in with everything else — a view that renders a picker must never have to fetch first.
  it('load() brings in the ERPNext status vocabulary alongside the tickets', async () => {
    const store = useRelayStore()
    await loadAll(store)
    expect(store.statuses.length).toBeGreaterThan(0)
    expect(store.statuses.map((s) => s.name)).toContain('In Review')
    expect(store.statuses.every((s) => typeof s.category === 'string')).toBe(true)
  })

  // Same reason as the statuses: `ticket_type` is a Link to ERPNext's `HD Ticket Type`, so the list
  // of them is fetched rather than declared here.
  it('load() brings in the ERPNext ticket-type vocabulary too', async () => {
    const store = useRelayStore()
    await loadAll(store)
    expect(store.ticketTypes.map((t) => t.name)).toContain('Feature')
  })

  // Held per ticket, so going back to one already read in another language costs nothing. Display
  // only — an edit still goes to the text the ticket holds.
  it('translate(id, lang) keeps the ticket’s prose under its own id', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const t = store.tickets[0]

    await store.translate(t.id, 'zh')

    expect(store.translations[t.id].lang).toBe('zh')
    expect(store.translations[t.id].title).toBe(t.title.zh)
    // The ticket itself is untouched: the translation never becomes the record.
    expect(store.tickets[0].title.en).toBe(t.title.en)
  })

  // The reader picked German, then Chinese before the German answer arrived. The German answer
  // landing last must not replace the Chinese one, nor clear the spinner the Chinese read owns.
  it('translate keeps the language asked for last, and the spinner up until every read settles', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const t = store.tickets[0]
    const real = MockRelayService.prototype.translateTicket
    let answerDe: () => void = () => {}
    const spy = vi
      .spyOn(MockRelayService.prototype, 'translateTicket')
      .mockImplementationOnce(function (this: MockRelayService, id, lang) {
        return new Promise((r) => (answerDe = () => r(real.call(this, id, lang))))
      })
    let answerZh: () => void = () => {}
    spy.mockImplementationOnce(function (this: MockRelayService, id, lang) {
      return new Promise((r) => (answerZh = () => r(real.call(this, id, lang))))
    })
    const de = store.translate(t.id, 'de')
    const zh = store.translate(t.id, 'zh')
    answerZh()
    await zh
    expect(store.translations[t.id].lang).toBe('zh')
    expect(store.translating).toBe(true)
    answerDe()
    await de
    spy.mockRestore()
    expect(store.translations[t.id].lang).toBe('zh')
    expect(store.translating).toBe(false)
  })

  // Two writes out at once: the first to finish must not re-enable the controls bound to `busy`.
  it('keeps busy up until the last of two overlapping writes settles', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const t = store.tickets[0]
    const real = MockRelayService.prototype.setStatus
    let answerFirst: () => void = () => {}
    const spy = vi.spyOn(MockRelayService.prototype, 'setStatus').mockImplementationOnce(function (
      this: MockRelayService,
      input,
    ) {
      return new Promise((r) => (answerFirst = () => r(real.call(this, input))))
    })
    const first = store.setStatus({ id: t.id, status: 'In Review' })
    await store.setAssignees({ id: t.id, assignees: ['carol@example.com'] })
    expect(store.busy).toBe(true)
    answerFirst()
    await first
    spy.mockRestore()
    expect(store.busy).toBe(false)
  })

  it('setStatus moves the ticket to the named status and refreshes the row', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const t = store.tickets[0]

    await store.setStatus({ id: t.id, status: 'In Review' })

    expect(store.tickets.find((x) => x.id === t.id)?.status).toBe('In Review')
  })

  it('setStatus accepts any status, including one no lifecycle rule would have allowed', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const t = store.tickets[0]

    await store.setStatus({ id: t.id, status: 'Done' })
    await store.setStatus({ id: t.id, status: 'Open' })

    expect(store.tickets.find((x) => x.id === t.id)?.status).toBe('Open')
  })

  it('setAssignees replaces the roster on the ticket', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const t = store.tickets[0]

    await store.setAssignees({ id: t.id, assignees: ['carol@example.com', 'alice@example.com'] })

    expect(store.tickets.find((x) => x.id === t.id)?.assignees).toEqual([
      'carol@example.com',
      'alice@example.com',
    ])
  })

  // Unassigning everybody has to be expressible; an empty list is the instruction, not a no-op.
  it('setAssignees with an empty roster leaves the ticket assigned to nobody', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const t = store.tickets[0]
    await store.setAssignees({ id: t.id, assignees: ['carol@example.com'] })

    await store.setAssignees({ id: t.id, assignees: [] })

    expect(store.tickets.find((x) => x.id === t.id)?.assignees).toEqual([])
  })

  it('select(null) clears the selection without a provider read', async () => {
    const store = useRelayStore()
    await store.select(null)
    expect(store.selectedId).toBeNull()
  })

  it('re-selecting the same id does not refetch (no current-change feedback loop)', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const seeded = store.tickets.find((t) => t.thread.length > 0)!
    await store.select(seeded.id)
    expect(store.selected?.thread.length).toBeGreaterThan(0)

    // Strip the thread again; a second select of the same id must NOT hit the provider again
    // (el-table re-emits current-change after the upsert replaces the row object).
    const i = store.tickets.findIndex((t) => t.id === seeded.id)
    store.tickets[i] = { ...seeded, thread: [] }
    await store.select(seeded.id)
    expect(store.selected?.thread.length).toBe(0)
  })

  it('refreshSelected re-reads the selected ticket even though select(id) would be a no-op', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const seeded = store.tickets.find((t) => t.thread.length > 0)!
    await store.select(seeded.id)
    const i = store.tickets.findIndex((t) => t.id === seeded.id)
    store.tickets[i] = { ...seeded, status: 'Accepted', thread: [] }
    await store.refreshSelected()
    expect(store.selected?.thread.length).toBeGreaterThan(0)
    expect(store.selected?.status).toBe(seeded.status)
  })

  // The picker fires refreshSelected() as it opens, so its read is in flight while the pick's write
  // runs. A read issued before the write but answered after it must not paint the old status back.
  it('a read that started before a write does not overwrite the written row', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const t = store.tickets.find((x) => x.status === 'Open')!
    await store.select(t.id)
    const stale = { ...t }
    let answer!: (v: RelayTicket) => void
    const get = vi
      .spyOn(MockRelayService.prototype, 'get')
      .mockImplementationOnce(() => new Promise((r) => (answer = r)))
    const refresh = store.refreshSelected()
    await store.setStatus({ id: t.id, status: 'Accepted' })
    answer(stale)
    await refresh
    get.mockRestore()
    expect(store.selected?.status).toBe('Accepted')
  })

  it('select keeps the list row when the detail read fails', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const first = store.tickets[0]
    // An id the provider does not know — get() rejects; the selection must still stick to the row.
    store.tickets[0] = { ...first, id: 'GONE-1' }
    await store.select('GONE-1')
    expect(store.selectedId).toBe('GONE-1')
    expect(store.selected?.id).toBe('GONE-1')
  })

  it('records a failed detail read per ticket, and retryDetail clears it once the read works', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const t = store.tickets[0]
    const get = vi
      .spyOn(MockRelayService.prototype, 'get')
      .mockRejectedValueOnce(new Error('ERPNext is down'))
    await store.select(t.id)
    expect(store.detailErrors[t.id]).toBe('ERPNext is down')
    await store.retryDetail(t.id)
    get.mockRestore()
    expect(store.detailErrors[t.id]).toBeUndefined()
    expect(store.detailLoadingId).toBeNull()
  })

  it('re-reads the ticket when an update is refused with 409, and rethrows', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const t = store.tickets[0]
    const update = vi
      .spyOn(MockRelayService.prototype, 'update')
      .mockRejectedValueOnce(new ApiError({ kind: 'http', status: 409, message: 'Conflict' }))
    const get = vi.spyOn(MockRelayService.prototype, 'get')
    await expect(store.update({ id: t.id, modified: 'old', patch: { repo: 'x' } })).rejects.toThrow(
      'Conflict',
    )
    expect(get).toHaveBeenCalledWith(t.id)
    update.mockRestore()
    get.mockRestore()
  })

  // A create-with-files is still a create: the new ticket must land in the list and become the
  // selection exactly like create() does, so the user sees what they just made. The `failedAttachments`
  // half of the result is handed back rather than kept in state — it is a one-shot report about that
  // submit, not a property of the ticket.
  // Assignment travels with the create because ERPNext can only assign a document that exists — the
  // store's job is just to keep the ticket it gets back, assignees included.
  it('createWithAttachments keeps the assignees the provider reports back', async () => {
    const store = useRelayStore()
    await loadAll(store)

    const { ticket } = await store.createWithAttachments(
      {
        title: { en: 'Assign path', de: '', zh: '' },
        direction: 'DE→CN',
        ticketType: 'Bug',
      },
      [],
      ['alice@example.com', 'carol@example.com'],
    )

    expect(ticket.assignees).toEqual(['alice@example.com', 'carol@example.com'])
    expect(store.tickets.find((t) => t.id === ticket.id)?.assignees).toEqual([
      'alice@example.com',
      'carol@example.com',
    ])
  })

  // Deliberately not stored and deliberately not touching `busy`: this fires per keystroke, so a
  // page-wide loading flag would make the open dialog flicker.
  it('searchAgents passes through to the provider without storing anything', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const before = store.busy

    const agents = await store.searchAgents('alice')

    expect(agents.map((a) => a.value)).toEqual(['alice@example.com'])
    expect(store.busy).toBe(before)
  })

  // Same shape and the same reason as searchAgents above: per keystroke, so it neither stores nor
  // touches `busy`.
  it('searchRepos passes through to the provider without storing anything', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const before = store.busy

    const result = await store.searchRepos('work')

    expect(result.configured).toBe(true)
    expect(result.projects.map((p) => p.path)).toContain('example/ai-workbench')
    expect(store.busy).toBe(before)
  })

  // Review round 3: projects are offered only for a source whose tickets can carry one, and a form
  // opened after the time-to-live reads them again (a project's intake may have changed).
  it('offers the projects only for the sources that can carry one, and rereads them later', async () => {
    vi.useFakeTimers()
    try {
      const store = useRelayStore()
      const read = vi
        .spyOn(MockRelayService.prototype, 'listProjects')
        .mockResolvedValue([{ key: 'WEB', name: 'Web', intake: true, lines: [] }])
      vi.spyOn(MockRelayService.prototype, 'listProjectSources').mockResolvedValue(['erpnext'])
      await store.loadTicketProjects()
      expect(store.projectsFor('erpnext').map((p) => p.key)).toEqual(['WEB'])
      expect(store.projectsFor('jira')).toEqual([])
      await store.loadTicketProjects()
      expect(read).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(TICKET_PROJECTS_TTL_MS + 1)
      await store.loadTicketProjects()
      expect(read).toHaveBeenCalledTimes(2)
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
  })

  // Design record 2026-11-04, §5.1: the workbench projects the ticket form offers, read once.
  it('reads the workbench projects once, and reads again after a failure', async () => {
    const store = useRelayStore()
    const read = vi.spyOn(MockRelayService.prototype, 'listProjects')
    read.mockRejectedValueOnce(new Error('down'))
    await store.loadTicketProjects()
    expect(store.ticketProjects).toEqual([])
    expect(store.ticketProjectsLoaded).toBe(false)
    read.mockResolvedValueOnce([{ key: 'WEB', name: 'Web', intake: true, lines: [] }])
    await store.loadTicketProjects()
    await store.loadTicketProjects()
    expect(read).toHaveBeenCalledTimes(2)
    expect(store.ticketProjects.map((p) => p.key)).toEqual(['WEB'])
    read.mockRestore()
  })

  it('createWithAttachments records the created ticket with its files and returns the failures', async () => {
    const store = useRelayStore()
    await loadAll(store)
    const before = store.tickets.length

    const result = await store.createWithAttachments(
      {
        title: { en: 'Upload path', de: '', zh: '' },
        direction: 'DE→CN',
        ticketType: 'Bug',
      },
      [new File(['hello'], 'notes.txt', { type: 'text/plain' })],
      [],
    )

    expect(store.tickets).toHaveLength(before + 1)
    expect(store.selectedId).toBe(result.ticket.id)
    expect(store.selected?.attachments.map((a) => a.fileName)).toEqual(['notes.txt'])
    expect(result.failedAttachments).toEqual([])
    expect(store.busy).toBe(false)
  })

  // A download is a pass-through with no store state — the view turns the blob into a save and forgets
  // it. Proving it reaches the provider is enough; the provider's own spec covers the scoping rule.
  it('downloadAttachment passes through to the provider and keeps no state', async () => {
    const store = useRelayStore()
    const { ticket } = await store.createWithAttachments(
      {
        title: { en: 'Upload path', de: '', zh: '' },
        direction: 'DE→CN',
        ticketType: 'Bug',
      },
      [new File(['hello'], 'notes.txt', { type: 'text/plain' })],
      [],
    )

    const blob = await store.downloadAttachment(ticket.id, ticket.attachments[0].name)

    expect(await blob.text()).toBe('hello')
  })

  it('whoAmI is a pass-through to the provider (no store state)', async () => {
    const store = useRelayStore()
    // Mock provider has no real ERPNext connection — it rejects, which is enough to prove the store
    // wires the call through rather than swallowing or short-circuiting it.
    await expect(store.whoAmI()).rejects.toThrow()
  })
})

describe('relay store digest', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })
  // A spy on the provider's prototype outlives its test otherwise, and the next `spyOn` of the same
  // method hands back that spy with the earlier test's calls still counted.
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // Held per ticket like the translation is, so switching away and back does not re-spend a model
  // call inside one visit to the page.
  it('digest(id, lang) keeps the result under the ticket id', async () => {
    const store = useRelayStore()
    await loadAll(store)
    // The list is newest-first, so row 0 is whatever an earlier test touched last; the digest needs
    // a ticket that has something to digest.
    const t = store.tickets.find((x) => x.description)!

    await store.digest(t.id, 'en')

    expect(store.digests[t.id].headline).not.toBe('')
  })

  // A failure must leave nothing behind and must not strand the spinner: a stale headline next to a
  // description it no longer describes is worse than no headline, because nothing on screen says so.
  it('leaves no digest behind, and no spinner running, when the call fails', async () => {
    const store = useRelayStore()
    await loadAll(store)

    await expect(store.digest('no-such-ticket', 'en')).rejects.toBeTruthy()

    expect(store.digests['no-such-ticket']).toBeUndefined()
    expect(store.digesting).toBe(false)
  })

  it('loadInbox() reads the open tickets once for concurrent callers and no vocabularies', async () => {
    const list = vi.spyOn(MockRelayService.prototype, 'list')
    const statuses = vi.spyOn(MockRelayService.prototype, 'listStatuses')
    const types = vi.spyOn(MockRelayService.prototype, 'listTicketTypes')
    const store = useRelayStore()
    await Promise.all([store.loadInbox(), store.loadInbox()])
    // One shared read, one request per source.
    expect(list).toHaveBeenCalledTimes(3)
    expect(list).toHaveBeenCalledWith({ open: true, source: 'erpnext' })
    expect(list).toHaveBeenCalledWith({ open: true, source: 'jira' })
    expect(list).toHaveBeenCalledWith({ open: true, source: 'internal' })
    expect(statuses).not.toHaveBeenCalled()
    expect(types).not.toHaveBeenCalled()
  })

  // Only the user can fix a missing ERPNext credential, in Settings, so the store names that cause
  // rather than leave a page with nothing to show but "400 Bad Request".
  it('says when the reads failed for want of an ERPNext credential', async () => {
    const missing = new ApiError({
      kind: 'http',
      status: 400,
      message: '400 Bad Request',
      code: ERPNEXT_CREDENTIAL_MISSING_CODE,
    })
    vi.spyOn(MockRelayService.prototype, 'list').mockRejectedValue(missing)
    vi.spyOn(MockRelayService.prototype, 'listStatuses').mockRejectedValue(missing)
    const store = useRelayStore()

    await expect(store.load()).rejects.toBe(missing)
    expect(store.credentialMissing.erpnext).toBe(true)
    await expect(store.loadVocab()).rejects.toBe(missing)
    expect(store.credentialMissing.erpnext).toBe(true)

    vi.restoreAllMocks()
    await loadAll(store)
    expect(store.credentialMissing).toEqual({ erpnext: false, jira: false, internal: false })
  })

  // A credential ERPNext no longer accepts leaves the source as unusable as a missing one, and the
  // fix is the same, in Settings; the store keeps which of the two it was, so a page can say it.
  it('says when ERPNext refused the stored credential', async () => {
    const rejected = new ApiError({
      kind: 'http',
      status: 400,
      message: '400 Bad Request',
      code: ERPNEXT_CREDENTIAL_REJECTED_CODE,
    })
    vi.spyOn(MockRelayService.prototype, 'list').mockRejectedValue(rejected)
    vi.spyOn(MockRelayService.prototype, 'listStatuses').mockRejectedValue(rejected)
    const store = useRelayStore()

    await expect(store.load()).rejects.toBe(rejected)
    expect(store.credentialMissing.erpnext).toBe(true)
    expect(store.credentialRejected.erpnext).toBe(true)
    expect(store.availableSources).not.toContain('erpnext')
    await expect(store.loadVocab()).rejects.toBe(rejected)
    expect(store.credentialRejected.erpnext).toBe(true)

    vi.restoreAllMocks()
    await loadAll(store)
    expect(store.credentialRejected).toEqual({ erpnext: false, jira: false, internal: false })
  })

  it('does not call a missing credential refused', async () => {
    vi.spyOn(MockRelayService.prototype, 'list').mockRejectedValue(
      new ApiError({
        kind: 'http',
        status: 400,
        message: 'x',
        code: ERPNEXT_CREDENTIAL_MISSING_CODE,
      }),
    )
    const store = useRelayStore()
    await expect(store.load()).rejects.toBeTruthy()
    expect(store.credentialMissing.erpnext).toBe(true)
    expect(store.credentialRejected.erpnext).toBe(false)
  })

  it('does not blame the credential for any other failure', async () => {
    vi.spyOn(MockRelayService.prototype, 'list').mockRejectedValueOnce(
      new ApiError({ kind: 'http', status: 400, message: '400 Bad Request' }),
    )
    const store = useRelayStore()

    vi.spyOn(MockRelayService.prototype, 'list').mockRejectedValue(
      new ApiError({ kind: 'http', status: 400, message: '400 Bad Request' }),
    )
    await expect(store.load()).rejects.toBeTruthy()
    expect(store.error).toBe('400 Bad Request')
    expect(store.credentialMissing).toEqual({ erpnext: false, jira: false, internal: false })
  })

  it('loadVocab() reads the vocabularies once and is a no-op afterwards', async () => {
    const statuses = vi.spyOn(MockRelayService.prototype, 'listStatuses')
    const types = vi.spyOn(MockRelayService.prototype, 'listTicketTypes')
    const store = useRelayStore()
    await Promise.all([store.loadVocab(), store.loadVocab()])
    await store.loadVocab()
    // Once per source, not once per caller.
    expect(statuses).toHaveBeenCalledTimes(3)
    expect(types).toHaveBeenCalledTimes(3)
  })
})

// Two trackers, one list: each source is read on its own so one failing never costs the other's rows.
describe('relay store sources', () => {
  const missing = (code: string) =>
    new ApiError({ kind: 'http', status: 400, message: '400 Bad Request', code })
  const row = (id: string, source: 'erpnext' | 'jira', modified: string, modifiedUtc = modified) =>
    ({ id, source, modified, modifiedUtc }) as RelayTicket

  function stubList(byte: Record<string, RelayTicket[] | Error>) {
    vi.spyOn(MockRelayService.prototype, 'list').mockImplementation(async (opts) => {
      const r = byte[opts?.source ?? 'erpnext']
      if (r instanceof Error) throw r
      return r
    })
  }

  // These cases are about two trackers; the third (internal) is covered by its own cases below.
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(MockRelayService.prototype, 'listSources').mockResolvedValue(['erpnext', 'jira'])
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps the working source when the other has no credential, and says which', async () => {
    stubList({
      erpnext: [row('DECN-0001', 'erpnext', '2026-01-01 00:00:00.000')],
      jira: missing(JIRA_CREDENTIAL_MISSING_CODE),
    })
    const store = useRelayStore()

    await store.load()

    expect(store.tickets.map((t) => t.id)).toEqual(['DECN-0001'])
    expect(store.credentialMissing).toEqual({ erpnext: false, jira: true, internal: false })
    expect(store.availableSources).toEqual(['erpnext'])
    expect(store.allCredentialsMissing).toBe(false)
    expect(store.error).toBeNull()
  })

  it('merges both sources, newest first', async () => {
    stubList({
      erpnext: [
        row('DECN-0001', 'erpnext', '2026-01-01 00:00:00.000'),
        row('DECN-0002', 'erpnext', '2026-03-01 00:00:00.000'),
      ],
      jira: [row('WB-1', 'jira', '2026-02-01 00:00:00.000')],
    })
    const store = useRelayStore()

    await store.load()

    expect(store.tickets.map((t) => t.id)).toEqual(['DECN-0002', 'WB-1', 'DECN-0001'])
    expect(store.sources).toEqual(['erpnext', 'jira'])
  })

  // L-0208: ERPNext's `modified` is site-local (Europe/Berlin), Jira's is UTC. 10:00 in Berlin summer
  // is 08:00 UTC, older than Jira's 09:00 UTC although it is the larger string.
  it('merges by the UTC time, not by the source-local strings', async () => {
    stubList({
      erpnext: [
        row('DECN-0001', 'erpnext', '2026-07-01 10:00:00', '2026-07-01T08:00:00.000Z'),
        row('DECN-0002', 'erpnext', '2026-07-01 09:00:00', '2026-07-01T07:00:00.000Z'),
      ],
      jira: [row('WB-1', 'jira', '2026-07-01 09:00:00.000', '2026-07-01T09:00:00.000Z')],
    })
    const store = useRelayStore()

    await store.load()

    expect(store.tickets.map((t) => t.id)).toEqual(['WB-1', 'DECN-0001', 'DECN-0002'])
  })

  it('keeps the other source rows and surfaces the error when one source fails', async () => {
    stubList({
      erpnext: [row('DECN-0001', 'erpnext', '2026-01-01 00:00:00.000')],
      jira: new ApiError({ kind: 'http', status: 500, message: '500 Server Error' }),
    })
    const store = useRelayStore()

    await store.load()

    expect(store.tickets.map((t) => t.id)).toEqual(['DECN-0001'])
    expect(store.error).toBe('500 Server Error')
    expect(store.credentialMissing.jira).toBe(false)
  })

  it('reports every source missing when none has a credential', async () => {
    stubList({
      erpnext: missing(ERPNEXT_CREDENTIAL_MISSING_CODE),
      jira: missing(JIRA_CREDENTIAL_MISSING_CODE),
    })
    const store = useRelayStore()

    await expect(store.load()).rejects.toBeTruthy()

    expect(store.allCredentialsMissing).toBe(true)
    expect(store.availableSources).toEqual([])
  })

  it('loadVocab fills the status and type vocabularies for every available source', async () => {
    const store = useRelayStore()

    await Promise.all([store.load(), store.loadVocab()])

    expect(Object.keys(store.statusesBySource).sort()).toEqual(['erpnext', 'jira'])
    expect(store.statusesBySource.jira?.map((s) => s.name)).toContain('In Dev')
    expect(store.ticketTypesBySource.jira?.map((t) => t.name)).toContain('Feature')
  })

  it('loads the Jira vocabulary when the ERPNext credential is missing', async () => {
    const missing = new ApiError({
      kind: 'http',
      status: 400,
      message: '400 Bad Request',
      code: ERPNEXT_CREDENTIAL_MISSING_CODE,
    })
    vi.spyOn(MockRelayService.prototype, 'listStatuses').mockImplementation(async (source) => {
      if (source === 'erpnext') throw missing
      return [{ name: 'Open', category: 'Open' }]
    })
    const store = useRelayStore()

    await store.loadVocab()

    expect(Object.keys(store.statusesBySource)).toEqual(['jira'])
    expect(Object.keys(store.ticketTypesBySource)).toEqual(['jira'])
    expect(store.credentialMissing).toEqual({ erpnext: true, jira: false, internal: false })
    expect(store.error).toBeNull()
  })
})

describe('relay store: internal source', () => {
  beforeEach(() => setActivePinia(createPinia()))
  afterEach(() => vi.restoreAllMocks())

  it('lists internal tickets and never flags it as credential-missing', async () => {
    const store = useRelayStore()
    await store.load()
    expect(store.sources).toContain('internal')
    expect(store.tickets.some((t) => t.source === 'internal')).toBe(true)
    expect(store.credentialMissing.internal).toBe(false)
    expect(store.availableSources).toContain('internal')
  })

  it('keeps the internal source when the other two have no credential', async () => {
    const missing = (code: string) =>
      new ApiError({ kind: 'http', status: 400, message: 'x', code })
    vi.spyOn(MockRelayService.prototype, 'list').mockImplementation(async (opts) => {
      if (opts?.source === 'internal') return [{ id: 'AIWB-1', source: 'internal' } as RelayTicket]
      throw missing(
        opts?.source === 'jira' ? JIRA_CREDENTIAL_MISSING_CODE : 'erpnext-credential-missing',
      )
    })
    const store = useRelayStore()
    await store.load()
    expect(store.credentialMissing).toEqual({ erpnext: true, jira: true, internal: false })
    expect(store.availableSources).toEqual(['internal'])
    expect(store.allCredentialsMissing).toBe(false)
  })
})

describe('relay store: identities per source', () => {
  // The mock's whoAmI declares no parameter; the real providers take the source.
  const whoAmIOf = () =>
    MockRelayService.prototype as unknown as { whoAmI(source?: string): Promise<string> }
  const missing = (code: string) => new ApiError({ kind: 'http', status: 400, message: 'x', code })
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(MockRelayService.prototype, 'listSources').mockResolvedValue([
      'erpnext',
      'jira',
      'internal',
    ])
    vi.spyOn(MockRelayService.prototype, 'list').mockResolvedValue([])
  })
  afterEach(() => vi.restoreAllMocks())

  it('an ERPNext whoAmI failure keeps the other sources identities', async () => {
    vi.spyOn(whoAmIOf(), 'whoAmI').mockImplementation(async (source) => {
      if (source === 'erpnext') throw new Error('no ERPNext credential')
      return `me-${source}`
    })
    const store = useRelayStore()
    await store.load()
    await store.loadIdentities()
    expect(store.myIdentities).toEqual({ jira: 'me-jira', internal: 'me-internal' })
  })

  it('asks a failed source again at the next load, without a reload (F5)', async () => {
    const whoAmI = vi
      .spyOn(whoAmIOf(), 'whoAmI')
      .mockImplementation(async (source) => `me-${source}`)
    whoAmI.mockRejectedValueOnce(new Error('boom')) // erpnext, first call
    whoAmI.mockImplementationOnce(async () => {
      throw new Error('jira down')
    })
    const store = useRelayStore()
    await store.load()
    await flushPromises()
    expect(store.meBySource.jira).toBeUndefined()
    await store.load()
    await flushPromises()
    expect(store.meBySource.jira).toBe('me-jira')
  })

  it('forgets a source identity when its credential changes, and drops an answer in flight', async () => {
    let answer: (me: string) => void = () => {}
    const whoAmI = vi
      .spyOn(whoAmIOf(), 'whoAmI')
      .mockImplementation(async (source) => `me-${source}`)
    const store = useRelayStore()
    await store.load()
    await store.loadIdentities()
    expect(store.meBySource.jira).toBe('me-jira')
    whoAmI.mockImplementationOnce(() => new Promise<string>((r) => (answer = r)))
    store.forgetIdentity('jira')
    expect(store.meBySource.jira).toBeUndefined()
    const pending = store.loadIdentities()
    store.forgetIdentity('jira') // the credential changed again while that read was out
    answer('me-old-credential')
    await pending
    expect(store.meBySource.jira).toBeUndefined()
    await store.loadIdentities()
    expect(store.meBySource.jira).toBe('me-jira')
  })

  it('does not ask a source whose credential is missing', async () => {
    vi.spyOn(MockRelayService.prototype, 'list').mockImplementation(async (opts) => {
      if (opts?.source === 'jira') throw missing(JIRA_CREDENTIAL_MISSING_CODE)
      return []
    })
    const whoAmI = vi
      .spyOn(whoAmIOf(), 'whoAmI')
      .mockImplementation(async (source) => `me-${source}`)
    const store = useRelayStore()
    await store.load()
    await store.loadIdentities()
    expect(whoAmI.mock.calls.map((c) => c[0])).not.toContain('jira')
  })
})
