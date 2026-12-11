import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

function translate(k: string, params?: Record<string, unknown>): string {
  return params ? `${k} ${Object.values(params).join(' ')}` : k
}
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    ElMessage: Object.assign(vi.fn(), {
      success: vi.fn(),
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }),
    ElMessageBox: { confirm: vi.fn(), alert: vi.fn(), prompt: vi.fn() },
  }
})
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t: translate, locale: 'en' }),
  ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  ElMessageBox: { prompt: vi.fn() },
}))

const { store } = await vi.hoisted(async () => {
  const { reactive } = await import('vue')
  return {
    store: reactive({
      availableSources: ['erpnext', 'jira'] as string[],
      ticketTypes: [] as unknown[],
      ticketTypesBySource: { erpnext: [{ name: 'Bug' }, { name: 'Feature' }] } as Record<
        string,
        unknown[]
      >,
      create: vi.fn(),
      createWithAttachments: vi.fn(),
      searchRepos: vi.fn(),
      ticketProjects: [] as unknown[],
      // The sources whose tickets can carry a workbench project (`projectsFor`).
      projectSources: ['erpnext', 'jira', 'internal'] as string[],
      projectsFor(source: string) {
        return this.projectSources.includes(source) ? this.ticketProjects : []
      },
      loadTicketProjects: vi.fn(),
      clarifyRound: vi.fn(),
      suggest: vi.fn(),
    }),
  }
})
vi.mock('@/stores/relay', () => ({ useRelayStore: () => store }))

import { ElMessage, ElMessageBox } from 'element-plus'
import TicketDeskCreate from './TicketDeskCreate.vue'
import TicketRepoPicker from './TicketRepoPicker.vue'
import TicketTypeMenu from './TicketTypeMenu.vue'

const mountCreate = () => mount(TicketDeskCreate, { global: { stubs: { DraftTranslate: true } } })
const field = (w: ReturnType<typeof mount>, test: string) =>
  w
    .findAllComponents({
      name: /title|brief|description/.test(test) ? 'ElInput' : 'ElSelect',
    })
    .find((c) => c.attributes('data-test') === test || c.find(`[data-test="${test}"]`).exists())!
const typeMenu = (w: ReturnType<typeof mount>) => w.findComponent(TicketTypeMenu)
const repoPicker = (w: ReturnType<typeof mount>) => w.findComponent(TicketRepoPicker)

beforeEach(() => {
  vi.clearAllMocks()
  store.ticketProjects = []
  store.searchRepos.mockResolvedValue({
    configured: true,
    projects: [{ path: 'example/ai-workbench', name: 'AI Workbench' }],
  })
  store.create.mockResolvedValue({ id: 'DECN-9' })
})

describe('TicketDeskCreate', () => {
  it('asks for the type with its icon, from the source types', () => {
    const w = mountCreate()
    expect(typeMenu(w).props('labelled')).toBe(true)
    expect(typeMenu(w).props('options')).toEqual(['Bug', 'Feature'])
  })

  it('falls back on this build types when the source vocabulary is unknown', async () => {
    const w = mountCreate()
    await w.findComponent({ name: 'ElRadioGroup' }).vm.$emit('update:modelValue', 'jira')
    await flushPromises()
    expect(typeMenu(w).props('options')).toEqual(['Feature', 'Bug', 'Question', 'Spec'])
  })

  it('creates nothing and says what is missing without a title and a type', async () => {
    const w = mountCreate()
    await w.get('form').trigger('submit')
    expect(store.create).not.toHaveBeenCalled()
    expect(w.text()).toContain('pipelineTickets.create.titleRequired')
    expect(w.text()).toContain('pipelineTickets.create.typeRequired')
  })

  it('creates the ticket with what was written, then hands its id up', async () => {
    const w = mountCreate()
    await flushPromises()
    await field(w, 'desk-create-title').vm.$emit('update:modelValue', '  Billing card  ')
    await typeMenu(w).vm.$emit('change', 'Feature')
    await repoPicker(w).vm.$emit('update:modelValue', 'example/ai-workbench')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(store.create).toHaveBeenCalledWith({
      source: 'erpnext',
      title: { en: 'Billing card', de: '', zh: '' },
      description: '',
      ticketType: 'Feature',
      requirementRef: '',
      repo: 'example/ai-workbench',
    })
    expect(w.emitted('created')).toEqual([['DECN-9']])
  })

  // Review round 3: the picker offers projects only for a source whose tickets can carry one, so it
  // is told the source the form writes to.
  it('hands the target picker the source the ticket is written to', async () => {
    const w = mountCreate()
    await flushPromises()
    const target = w.findComponent({ name: 'TicketTargetPicker' })
    expect(target.props('source')).toBe('erpnext')
    const source = w
      .findAllComponents({ name: 'ElRadioGroup' })
      .find(
        (c) =>
          c.attributes('data-test') === 'desk-create-source' ||
          c.find('[data-test="desk-create-source"]').exists(),
      )!
    await source.vm.$emit('update:modelValue', 'jira')
    expect(w.findComponent({ name: 'TicketTargetPicker' }).props('source')).toBe('jira')
  })

  // Design record 2026-11-04, §5.1: a ticket names a workbench project and its line instead of a
  // repository, and the form asks for the line where the project has more than one.
  it('creates a project ticket with its line, and no repository', async () => {
    store.ticketProjects = [
      {
        key: 'WEB',
        name: 'SampleApp',
        intake: true,
        lines: [
          { line: 'default', label: 'Default' },
          { line: 'v5', label: 'v5' },
        ],
      },
    ]
    const w = mountCreate()
    await flushPromises()
    await field(w, 'desk-create-title').vm.$emit('update:modelValue', 'Billing card')
    await typeMenu(w).vm.$emit('change', 'Feature')
    const target = w.findComponent({ name: 'TicketTargetPicker' })
    await target.vm.$emit('change', { repo: '', project: 'WEB', line: '' })
    await w.get('form').trigger('submit')
    expect(store.create).not.toHaveBeenCalled()
    expect(w.find('[data-test="desk-create-line-error"]').exists()).toBe(true)
    await target.vm.$emit('change', { repo: '', project: 'WEB', line: 'v5' })
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(store.create.mock.calls[0][0]).toMatchObject({ repo: '', project: 'WEB', line: 'v5' })
  })

  it('keeps the form and says why when the tracker refuses the ticket', async () => {
    const { ElMessage } = await import('element-plus')
    store.create.mockRejectedValueOnce(new Error('Chinese text cannot be stored'))
    const w = mountCreate()
    await field(w, 'desk-create-title').vm.$emit('update:modelValue', 'Billing card')
    await typeMenu(w).vm.$emit('change', 'Bug')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(ElMessage.error).toHaveBeenCalledWith('Chinese text cannot be stored')
    expect(w.emitted('created')).toBeUndefined()
  })

  it('asks for no direction and sends none, so the tracker applies its default', async () => {
    const w = mountCreate()
    await field(w, 'desk-create-title').vm.$emit('update:modelValue', 'Billing card')
    await typeMenu(w).vm.$emit('change', 'Bug')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.find('[data-test="desk-create-direction"]').exists()).toBe(false)
    expect(store.create.mock.calls[0][0].direction).toBeUndefined()
  })

  it('fills the fields from the brief once the AI has no more questions', async () => {
    store.clarifyRound
      .mockResolvedValueOnce({ phase: 'question', question: 'Which export?' })
      .mockResolvedValueOnce({ phase: 'done', clarifiedText: 'CSV export crashes' })
    vi.mocked(ElMessageBox.prompt).mockResolvedValueOnce({ value: 'CSV' } as never)
    store.suggest.mockResolvedValueOnce({
      title: { en: 'CSV export crashes', de: '', zh: '' },
      ticketType: 'Bug',
      description: 'It crashes on save.',
    })
    const w = mountCreate()
    await field(w, 'desk-create-brief').vm.$emit('update:modelValue', 'export broken')
    await w.get('[data-test="desk-create-fill"]').trigger('click')
    await flushPromises()
    expect(store.clarifyRound).toHaveBeenLastCalledWith([
      { role: 'draft', text: 'export broken' },
      { role: 'question', text: 'Which export?' },
      { role: 'answer', text: 'CSV' },
    ])
    expect(store.suggest).toHaveBeenCalledWith('CSV export crashes')
    expect(field(w, 'desk-create-title').props('modelValue')).toBe('CSV export crashes')
    expect(typeMenu(w).props('type')).toBe('Bug')
    expect(field(w, 'desk-create-description').props('modelValue')).toBe('It crashes on save.')
    expect(ElMessage.success).toHaveBeenCalledWith('pipelineTickets.create.ai.filled')
  })

  it('names where the AI read the brief differently', async () => {
    store.clarifyRound.mockResolvedValueOnce({
      phase: 'done',
      clarifiedText: 'x',
      consistencyCheck: { differences: ['You said CSV, the brief says PDF'] },
    })
    store.suggest.mockResolvedValueOnce({})
    const w = mountCreate()
    await field(w, 'desk-create-brief').vm.$emit('update:modelValue', 'export broken')
    await w.get('[data-test="desk-create-fill"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="desk-create-differences"]').text()).toContain(
      'You said CSV, the brief says PDF',
    )
  })

  it('fills by a simple rule, and says so, when the AI cannot be reached', async () => {
    store.clarifyRound.mockRejectedValueOnce(new Error('no model'))
    const w = mountCreate()
    await field(w, 'desk-create-brief').vm.$emit('update:modelValue', 'Login crashes on submit')
    await w.get('[data-test="desk-create-fill"]').trigger('click')
    await flushPromises()
    expect(ElMessage.warning).toHaveBeenCalledWith('pipelineTickets.create.ai.fallback')
  })

  it('asks for a brief before it asks the AI', async () => {
    const w = mountCreate()
    await w.get('[data-test="desk-create-fill"]').trigger('click')
    expect(store.clarifyRound).not.toHaveBeenCalled()
    expect(ElMessage.info).toHaveBeenCalledWith('pipelineTickets.create.ai.needBrief')
  })

  it('sends the picked files with the new ticket, without the one taken off', async () => {
    store.createWithAttachments.mockResolvedValueOnce({
      ticket: { id: 'DECN-9' },
      failedAttachments: [],
    })
    const w = mountCreate()
    const a = new File(['a'], 'a.png')
    const b = new File(['b'], 'b.log')
    const upload = w.findComponent({ name: 'ElUpload' })
    await upload.vm.$emit('change', { raw: a, uid: 1 })
    await upload.vm.$emit('change', { raw: b, uid: 2 })
    ;(w.vm as unknown as { unpick: (e: unknown, r: () => void) => void }).unpick(
      { raw: a, uid: 1 },
      () => {},
    )
    await field(w, 'desk-create-title').vm.$emit('update:modelValue', 'Billing card')
    await typeMenu(w).vm.$emit('change', 'Bug')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(store.create).not.toHaveBeenCalled()
    expect(store.createWithAttachments.mock.calls[0][1]).toEqual([b])
    expect(w.emitted('created')).toEqual([['DECN-9']])
  })

  it('names the files that did not make it onto the new ticket', async () => {
    store.createWithAttachments.mockResolvedValueOnce({
      ticket: { id: 'DECN-9' },
      failedAttachments: [{ fileName: 'big.zip' }],
    })
    const w = mountCreate()
    await w
      .findComponent({ name: 'ElUpload' })
      .vm.$emit('change', { raw: new File(['z'], 'big.zip') })
    await field(w, 'desk-create-title').vm.$emit('update:modelValue', 'Billing card')
    await typeMenu(w).vm.$emit('change', 'Bug')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(ElMessage.warning).toHaveBeenCalledWith(
      'pipelineTickets.create.filesFailed DECN-9 big.zip',
    )
  })

  it('goes back on Cancel', async () => {
    const w = mountCreate()
    await w.get('[data-test="desk-create-cancel"]').trigger('click')
    expect(w.emitted('cancel')).toHaveLength(1)
  })
})
