import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ElMessageBox } from 'element-plus'

function translate(k: string, params?: Record<string, unknown>): string {
  return params ? `${k} ${Object.values(params).join(' ')}` : k
}
vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: translate, locale: 'en' }) }))
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    ElMessage: { success: vi.fn(), error: vi.fn() },
    ElMessageBox: { confirm: vi.fn() },
  }
})

const { store, desk } = await vi.hoisted(async () => {
  const { reactive, ref } = await import('vue')
  return {
    store: reactive({
      tickets: [] as unknown[],
      statuses: [] as unknown[],
      statusesBySource: {
        erpnext: [
          { name: 'Open', category: 'Open' },
          { name: 'In Dev', category: 'Open' },
        ],
      } as Record<string, unknown[]>,
      ticketTypes: [] as unknown[],
      ticketTypesBySource: { erpnext: [{ name: 'Bug' }, { name: 'Feature' }] } as Record<
        string,
        unknown[]
      >,
      update: vi.fn(),
      setStatus: vi.fn(),
      setAssignees: vi.fn(),
      searchAgents: vi.fn(),
      searchRepos: vi.fn(),
      ticketProjects: [] as unknown[],
      // The sources whose tickets can carry a workbench project (`projectsFor`).
      projectSources: ['erpnext', 'jira', 'internal'] as string[],
      projectsFor(source: string) {
        return this.projectSources.includes(source) ? this.ticketProjects : []
      },
      loadTicketProjects: vi.fn(),
      downloadAttachment: vi.fn(),
      postThread: vi.fn(),
      refreshSelected: vi.fn(),
      retryDetail: vi.fn(),
      detailErrors: {} as Record<string, string>,
      translations: {} as Record<string, unknown>,
      translating: false,
      translate: vi.fn(),
      digests: {} as Record<string, unknown>,
      digesting: false,
      digest: vi.fn(),
    }),
    desk: {
      trackerUrl: ref<string | null>(null),
      runs: ref<unknown[]>([]),
      moreRuns: ref(0),
      lines: ref({}),
      loading: ref(false),
      error: ref<string | null>(null),
      reload: vi.fn(),
    },
  }
})
vi.mock('@/stores/relay', () => ({ useRelayStore: () => store }))
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ currentUser: { username: 'wang', side: 'CN' } }),
}))
vi.mock('@/pipeline/useTicketPipeline', () => ({ useTicketPipeline: () => desk }))

import type { AdvisorRun, AdvisorState, AdvisorSuggestion } from '@/advisors/contract'
import AdvisorPanel from '@/advisors/components/AdvisorPanel.vue'
import AdvisorReviewDialog from '@/advisors/components/AdvisorReviewDialog.vue'
import AdvisorRunningDialog from '@/advisors/components/AdvisorRunningDialog.vue'
import { ApiError } from '@/api'
import type { RelayTicket } from '@/relay/contract'
import type { RunListRow } from '@/workflow/contract'
import TicketDeskDetail from './TicketDeskDetail.vue'
import TicketInlineText from './TicketInlineText.vue'
import TicketRepoPicker from './TicketRepoPicker.vue'
import TicketStatusMenu from './TicketStatusMenu.vue'
import TicketTypeMenu from './TicketTypeMenu.vue'

function ticket(over: Partial<RelayTicket> = {}): RelayTicket {
  return {
    id: 'DECN-7',
    source: 'erpnext',
    title: { en: 'Export crashes', de: '', zh: '' },
    description: '<p>It crashes.</p>',
    direction: 'DE→CN',
    ticketType: 'Bug',
    status: 'Open',
    creator: '',
    requirementRef: '',
    repo: 'example/ai-workbench',
    attachedDiagram: '',
    attachments: [],
    assignees: ['alice@example.com'],
    thread: [],
    comments: [],
    activity: [],
    linkedMrs: [],
    modified: '2026-10-01 10:00:00',
    modifiedUtc: '',
    ...over,
  }
}

const RouterLink = {
  props: ['to'],
  template: '<a :data-to="JSON.stringify(to)"><slot /></a>',
}

function mountDetail(tk = ticket()) {
  store.tickets = [tk]
  return mount(TicketDeskDetail, {
    props: { ticket: tk, detailLoading: false },
    global: {
      stubs: {
        RouterLink,
        DraftTranslate: true,
        AdvisorPanel: true,
        AdvisorReviewDialog: true,
        AdvisorRunningDialog: true,
      },
    },
  })
}

const select = (w: ReturnType<typeof mountDetail>, test: string) =>
  w
    .findAllComponents({ name: 'ElSelect' })
    .find((c) => c.attributes('data-test') === test || c.find(`[data-test="${test}"]`).exists())!

beforeEach(() => {
  vi.clearAllMocks()
  desk.trackerUrl.value = null
  desk.runs.value = []
  store.update.mockResolvedValue(undefined)
  store.setStatus.mockResolvedValue(undefined)
  store.refreshSelected.mockResolvedValue(undefined)
  store.setAssignees.mockResolvedValue(undefined)
  store.searchAgents.mockResolvedValue([])
  store.searchRepos.mockResolvedValue({ configured: true, projects: [] })
  store.translations = {}
  store.digests = {}
  store.detailErrors = {}
  store.translate.mockImplementation(async (id: string, lang: string) => {
    store.translations[id] = {
      lang,
      title: `Export ${lang}`,
      description: `Beschreibung ${lang}`,
      comments: {},
    }
  })
  store.digest.mockImplementation(async (id: string) => {
    store.digests[id] = { headline: 'Fix the export', todos: ['Reproduce', 'Patch'] }
  })
})

const button = (w: ReturnType<typeof mountDetail>, test: string) =>
  w
    .findAllComponents({ name: 'ElButton' })
    .find((c) => c.attributes('data-test') === test || c.find(`[data-test="${test}"]`).exists())!

describe('TicketDeskDetail', () => {
  it('shows the ticket number, its title and its description as text', () => {
    const w = mountDetail()
    expect(w.get('[data-test="desk-detail-id"]').text()).toBe('DECN-7')
    expect(w.get('.desk-detail__h').text()).toBe('Export crashes')
    expect(w.get('[data-test="desk-description"]').text()).toContain('It crashes.')
    expect(w.html()).not.toContain('<p>It crashes.</p>')
  })

  it('opens the ticket in its tracker when the tracker has a page for it', async () => {
    const w = mountDetail()
    expect(w.find('[data-test="desk-open-tracker"]').exists()).toBe(false)
    desk.trackerUrl.value = 'https://erp.example.com/app/hd-ticket/DECN-7'
    await flushPromises()
    const link = w.get('[data-test="desk-open-tracker"]')
    expect(link.attributes('href')).toBe('https://erp.example.com/app/hd-ticket/DECN-7')
    expect(link.attributes('target')).toBe('_blank')
    expect(link.attributes('rel')).toContain('noopener')
  })

  it('jumps to the newest run in the pipeline, and says so when there is none', async () => {
    const w = mountDetail()
    expect(w.find('[data-test="desk-open-run-none"]').exists()).toBe(true)
    const run = (runId: string) => ({ runId, ticketRef: 'DECN-7' }) as RunListRow
    desk.runs.value = [run('43'), run('41')]
    await flushPromises()
    const link = w.get('[data-test="desk-open-run"]')
    expect(JSON.parse(link.attributes('data-to')!)).toEqual({
      name: 'pipeline-run',
      params: { id: '43' },
    })
  })

  it('writes a status picked at the head of the ticket by name', async () => {
    const w = mountDetail()
    await w.findComponent(TicketStatusMenu).vm.$emit('change', 'In Dev')
    expect(store.setStatus).toHaveBeenCalledWith({ id: 'DECN-7', status: 'In Dev' })
  })

  it('asks before a status that takes the ticket out of the inbox, and writes it on yes', async () => {
    vi.mocked(ElMessageBox.confirm).mockResolvedValueOnce('confirm' as never)
    const w = mountDetail()
    await w.findComponent(TicketStatusMenu).vm.$emit('change', 'Done')
    await flushPromises()
    expect(ElMessageBox.confirm).toHaveBeenCalled()
    expect(store.setStatus).toHaveBeenCalledWith({ id: 'DECN-7', status: 'Done' })
  })

  it('leaves the status alone when the question is declined', async () => {
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    const w = mountDetail()
    await w.findComponent(TicketStatusMenu).vm.$emit('change', 'Cancelled')
    await flushPromises()
    expect(store.setStatus).not.toHaveBeenCalled()
  })

  it('reads the ticket again as the status picker opens', async () => {
    const w = mountDetail()
    await w.findComponent(TicketStatusMenu).vm.$emit('open')
    expect(store.refreshSelected).toHaveBeenCalled()
  })

  it('offers the source status vocabulary and shows the status held', () => {
    const menu = mountDetail().findComponent(TicketStatusMenu)
    expect(menu.props('status')).toBe('Open')
    expect(menu.props('options').map((o: { name: string }) => o.name)).toEqual(['Open', 'In Dev'])
  })

  it('writes a type picked from the icon as a patch carrying the lock stamp', async () => {
    const w = mountDetail()
    const menu = w.findComponent(TicketTypeMenu)
    expect(menu.props('options')).toEqual(['Bug', 'Feature'])
    await menu.vm.$emit('change', 'Feature')
    expect(store.update).toHaveBeenCalledWith({
      id: 'DECN-7',
      modified: '2026-10-01 10:00:00',
      patch: { ticketType: 'Feature' },
    })
  })

  it('does not ask for the direction', () => {
    expect(mountDetail().find('[data-test="desk-direction"]').exists()).toBe(false)
  })

  it('says whose roster the people come from', () => {
    expect(mountDetail().get('[data-test="desk-assignees-from"]').text()).toBe(
      'pipelineTickets.assigneesFrom tickets.sourceErpnext',
    )
  })

  it('collects assignee picks and writes them once, when the picker closes', async () => {
    const w = mountDetail()
    const picker = select(w, 'desk-assignees')
    await picker.vm.$emit('update:modelValue', ['alice@example.com', 'bob@example.com'])
    expect(store.setAssignees).not.toHaveBeenCalled()
    await picker.vm.$emit('visible-change', false)
    expect(store.setAssignees).toHaveBeenCalledWith({
      id: 'DECN-7',
      assignees: ['alice@example.com', 'bob@example.com'],
    })
  })

  it('writes nothing when the picker closes on the roster the ticket already has', async () => {
    const w = mountDetail()
    const picker = select(w, 'desk-assignees')
    await picker.vm.$emit('update:modelValue', ['alice@example.com'])
    await picker.vm.$emit('visible-change', false)
    expect(store.setAssignees).not.toHaveBeenCalled()
  })

  it('writes a draft left open to the ticket it was made on when another ticket opens', async () => {
    const w = mountDetail()
    await select(w, 'desk-assignees').vm.$emit('update:modelValue', ['bob@example.com'])
    w.unmount()
    expect(store.setAssignees).toHaveBeenCalledWith({
      id: 'DECN-7',
      assignees: ['bob@example.com'],
    })
  })

  it('writes a removed person at once', async () => {
    const w = mountDetail()
    const picker = select(w, 'desk-assignees')
    await picker.vm.$emit('update:modelValue', [])
    await picker.vm.$emit('remove-tag', 'alice@example.com')
    expect(store.setAssignees).toHaveBeenCalledWith({ id: 'DECN-7', assignees: [] })
  })

  it('offers nobody for a Jira ticket, the way its one assignee is taken off', async () => {
    const w = mountDetail(ticket({ id: 'WB-1', source: 'jira', assignees: ['acc-1'] }))
    const options = select(w, 'desk-assignees')
      .findAllComponents({ name: 'ElOption' })
      .map((o) => o.props('value'))
    expect(options[0]).toBe('')
    await select(w, 'desk-assignees').vm.$emit('update:modelValue', '')
    expect(store.setAssignees).toHaveBeenCalledWith({ id: 'WB-1', assignees: [] })
  })

  it('writes a Jira assignee at once, Jira holding one person', async () => {
    const w = mountDetail(ticket({ id: 'WB-1', source: 'jira', assignees: [] }))
    await select(w, 'desk-assignees').vm.$emit('update:modelValue', 'acc-1')
    expect(store.setAssignees).toHaveBeenCalledWith({ id: 'WB-1', assignees: ['acc-1'] })
  })

  it('shows a fixed repository as text once the ticket is accepted', () => {
    const w = mountDetail(ticket({ status: 'Accepted' }))
    expect(w.findComponent(TicketRepoPicker).exists()).toBe(false)
    expect(w.get('[data-test="desk-repo-text"]').text()).toContain('example/ai-workbench')
  })

  // Design record 2026-11-04, §5.1: a project ticket shows its project and line, locked once
  // accepted, and a move between a repository and a project is one write.
  it('shows a fixed workbench project and its line as text once the ticket is accepted', () => {
    const w = mountDetail(ticket({ status: 'Accepted', repo: '', project: 'WEB', line: 'v5' }))
    expect(w.findComponent({ name: 'TicketTargetPicker' }).exists()).toBe(false)
    expect(w.find('[data-test="desk-repo-text"]').exists()).toBe(false)
    expect(w.get('[data-test="desk-project-text"]').text()).toContain('WEB')
  })

  it('writes a move from the repository to a project as one patch', async () => {
    const w = mountDetail()
    await w
      .findComponent({ name: 'TicketTargetPicker' })
      .vm.$emit('change', { repo: '', project: 'WEB', line: 'v5' })
    expect(store.update).toHaveBeenCalledWith({
      id: 'DECN-7',
      modified: '2026-10-01 10:00:00',
      patch: { repo: '', project: 'WEB', line: 'v5' },
    })
  })

  it('keeps the repository pickable while the ticket is open, and writes a pick', async () => {
    const w = mountDetail()
    const picker = w.findComponent(TicketRepoPicker)
    expect(picker.props('modelValue')).toBe('example/ai-workbench')
    await picker.vm.$emit('update:modelValue', 'bb/PPA/sampleapp')
    expect(store.update).toHaveBeenCalledWith({
      id: 'DECN-7',
      modified: '2026-10-01 10:00:00',
      patch: { repo: 'bb/PPA/sampleapp' },
    })
  })

  it('reads the ticket in another language, and still edits the stored text', async () => {
    const w = mountDetail()
    await button(w, 'desk-read-de').trigger('click')
    await flushPromises()
    expect(store.translate).toHaveBeenCalledWith('DECN-7', 'de')
    expect(w.get('.desk-detail__h').text()).toBe('Export de')
    const [titleText, , descText] = w.findAllComponents(TicketInlineText)
    expect(titleText.props('value')).toBe('Export crashes')
    expect(descText.props('shown')).toBe('Beschreibung de')
    expect(descText.props('value')).toBe('It crashes.')
    expect(w.get('[data-test="desk-reading-hint"]').text()).toBe('pipelineTickets.read.translated')
  })

  it('offers no edit of the prose while it is read in Chinese', async () => {
    const w = mountDetail()
    await button(w, 'desk-read-zh').trigger('click')
    await flushPromises()
    const [titleText, , descText] = w.findAllComponents(TicketInlineText)
    expect(titleText.props('readonly')).toBe(true)
    expect(descText.props('readonly')).toBe(true)
    expect(w.get('[data-test="desk-reading-hint"]').text()).toBe('pipelineTickets.read.readOnly')
  })

  it('summarises the ticket in the language being read, on request', async () => {
    const w = mountDetail()
    expect(w.find('[data-test="desk-digest-box"]').exists()).toBe(false)
    await button(w, 'desk-digest').trigger('click')
    await flushPromises()
    expect(store.digest).toHaveBeenCalledWith('DECN-7', 'en')
    const box = w.get('[data-test="desk-digest-box"]')
    expect(box.text()).toContain('Fix the export')
    expect(box.findAll('li').map((li) => li.text())).toEqual(['Reproduce', 'Patch'])
  })

  it('offers no summary of a ticket with nothing written on it', () => {
    const w = mountDetail(ticket({ description: '' }))
    expect(button(w, 'desk-digest').props('disabled')).toBe(true)
  })

  it('reports a refused write and keeps the ticket as it was', async () => {
    const { ElMessage } = await import('element-plus')
    store.setStatus.mockRejectedValueOnce(new Error('Not permitted'))
    const w = mountDetail()
    const menu = w.findComponent(TicketStatusMenu)
    await menu.vm.$emit('change', 'In Dev')
    expect(menu.props('saving')).toBe(true)
    await flushPromises()
    expect(ElMessage.error).toHaveBeenCalledWith('Not permitted')
    expect(ElMessage.success).not.toHaveBeenCalled()
    expect(menu.props('status')).toBe('Open')
    expect(menu.props('saving')).toBe(false)
  })
})

// ---- The investigator at accept (design §6, "At accept") ---------------------------------------
const advisorRow = (over: Partial<AdvisorSuggestion> = {}): AdvisorSuggestion => ({
  id: 11,
  runId: 7,
  seq: 1,
  kind: 'title',
  effect: 'amend',
  proposed: 'Import fails',
  rationale: '',
  claimIds: [],
  evidenceIds: [],
  flags: [],
  decision: 'open',
  answer: null,
  decidedBy: null,
  decidedAt: null,
  reason: null,
  ...over,
})

const advisorRun = (over: Partial<AdvisorRun> = {}): AdvisorRun => ({
  id: 7,
  agent: 'ticket-investigator',
  subject: 'ticket:DECN-7',
  status: 'succeeded',
  errorClass: null,
  errorDetail: null,
  snapshot: { textHash: 'abc' },
  usage: {},
  result: null,
  startedBy: 'anna',
  createdAt: '2026-10-27T08:00:00.000Z',
  claimedAt: '2026-10-27T08:00:00.000Z',
  finishedAt: null,
  cancelRequestedAt: null,
  cancelRequestedBy: null,
  stoppedBy: null,
  suggestions: [advisorRow()],
  evidence: [],
  commits: [],
  ...over,
})

const advisorState = (over: Partial<AdvisorState> = {}): AdvisorState => ({
  agent: 'ticket-investigator',
  subject: 'ticket:DECN-7',
  run: advisorRun(),
  viewer: { canRead: true, reason: null },
  lock: null,
  switches: { masterOn: true, hardOff: false, on: {} },
  capabilities: [],
  slotHolders: [],
  capUsage: { used: 0, cap: 20, resetsAt: '2026-10-28T00:00:00.000Z' },
  unavailable: null,
  bridge: { lastAdvisorAnswerAt: null },
  newCommentsSinceRun: 0,
  currentTextHash: 'abc',
  budgetMs: 1_800_000,
  ...over,
})

async function pickWithAdvisor(state: AdvisorState | null, status = 'Accepted') {
  const w = mountDetail()
  if (state) await w.findComponent(AdvisorPanel).vm.$emit('state-changed', state)
  await w.findComponent(TicketStatusMenu).vm.$emit('change', status)
  await flushPromises()
  return w
}

const noDialog = (w: ReturnType<typeof mountDetail>) =>
  !w.findComponent(AdvisorReviewDialog).exists() && !w.findComponent(AdvisorRunningDialog).exists()

describe('TicketDeskDetail: the investigator at accept', () => {
  it.each<[string, AdvisorState | null]>([
    ['no state read', null],
    ['agent off', advisorState({ switches: { masterOn: false, hardOff: false, on: {} } })],
    ['never ran', advisorState({ run: null })],
    ['failed', advisorState({ run: advisorRun({ status: 'failed' }) })],
    ['locked', advisorState({ lock: { reason: 'JobRun #4 is active', jobRunId: 4 } })],
    ['nothing left to decide', advisorState({ run: advisorRun({ suggestions: [] }) })],
  ])(
    '%s: writes the status once, with the same input as without it, and no dialog',
    async (_, s) => {
      const w = await pickWithAdvisor(s)
      expect(store.setStatus).toHaveBeenCalledTimes(1)
      expect(store.setStatus).toHaveBeenCalledWith({ id: 'DECN-7', status: 'Accepted' })
      expect(noDialog(w)).toBe(true)
    },
  )

  it.each(['Accepted', 'In Dev', 'In Review'])(
    'open amend rows: %s opens the review and writes nothing yet',
    async (status) => {
      const w = await pickWithAdvisor(advisorState(), status)
      expect(store.setStatus).not.toHaveBeenCalled()
      const dialog = w.findComponent(AdvisorReviewDialog)
      expect(dialog.props()).toMatchObject({ modelValue: true, stale: false })
      expect(dialog.props('rows')).toEqual([advisorRow()])
    },
  )

  it('the review accepting writes the status exactly as without the investigator', async () => {
    const w = await pickWithAdvisor(advisorState(), 'In Dev')
    await w.findComponent(AdvisorReviewDialog).vm.$emit('accept')
    await flushPromises()
    expect(store.setStatus).toHaveBeenCalledTimes(1)
    expect(store.setStatus).toHaveBeenCalledWith({ id: 'DECN-7', status: 'In Dev' })
  })

  it('open questions go to the review (C10 on), and alone also open it', async () => {
    const question = advisorRow({ id: 9, kind: 'question', effect: 'info', proposed: 'Which?' })
    const on = { masterOn: true, hardOff: false, on: { C10: true } }
    const w = await pickWithAdvisor(
      advisorState({ switches: on, run: advisorRun({ suggestions: [question] }) }),
    )
    expect(w.findComponent(AdvisorReviewDialog).props('questions')).toEqual([question])
    const off = await pickWithAdvisor(
      advisorState({
        switches: { ...on, on: { C10: false } },
        run: advisorRun({ suggestions: [question] }),
      }),
    )
    expect(off.findComponent(AdvisorReviewDialog).exists()).toBe(false)
  })

  it('a stale run opens the review marked stale', async () => {
    const w = await pickWithAdvisor(advisorState({ currentTextHash: 'changed' }))
    expect(w.findComponent(AdvisorReviewDialog).props('stale')).toBe(true)
  })

  it('a run queued or running opens the running dialog; its accept writes the status', async () => {
    const w = await pickWithAdvisor(
      advisorState({ run: advisorRun({ status: 'running', suggestions: [] }) }),
    )
    expect(store.setStatus).not.toHaveBeenCalled()
    expect(w.findComponent(AdvisorRunningDialog).props('budgetMs')).toBe(1_800_000)
    await w.findComponent(AdvisorRunningDialog).vm.$emit('accept')
    await flushPromises()
    expect(store.setStatus).toHaveBeenCalledWith({ id: 'DECN-7', status: 'Accepted' })
  })

  it('a status that starts no intake never asks', async () => {
    store.statusesBySource.erpnext.push({ name: 'Paused', category: 'Paused' })
    const w = await pickWithAdvisor(advisorState(), 'Paused')
    store.statusesBySource.erpnext.pop()
    expect(store.setStatus).toHaveBeenCalledWith({ id: 'DECN-7', status: 'Paused' })
    expect(noDialog(w)).toBe(true)
  })

  it('says the ticket changed meanwhile on a 409 from an edit', async () => {
    const { ElMessage } = await import('element-plus')
    store.update.mockRejectedValueOnce(
      new ApiError({ kind: 'http', status: 409, message: 'Conflict' }),
    )
    const w = mountDetail()
    w.findComponent(TicketRepoPicker).vm.$emit('update:modelValue', 'example/other')
    await flushPromises()
    expect(ElMessage.error).toHaveBeenCalledWith('pipelineTickets.changedMeanwhile')
  })

  it('shows a failed detail read with a retry, and nothing when there is none', async () => {
    const w = mountDetail()
    expect(w.find('[data-test="desk-detail-error"]').exists()).toBe(false)
    store.detailErrors = { 'DECN-7': 'ERPNext is down' }
    await flushPromises()
    expect(w.find('[data-test="desk-detail-error"]').text()).toContain('ERPNext is down')
    await w.find('[data-test="desk-detail-retry"]').trigger('click')
    expect(store.retryDetail).toHaveBeenCalledWith('DECN-7')
  })
})
