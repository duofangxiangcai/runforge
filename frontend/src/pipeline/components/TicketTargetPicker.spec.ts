import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

function translate(k: string, params?: Record<string, unknown>): string {
  return params ? `${k} ${Object.values(params).join(' ')}` : k
}
vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: translate, locale: 'en' }) }))

const { store } = await vi.hoisted(async () => {
  const { reactive } = await import('vue')
  return {
    store: reactive({
      tickets: [] as { repo: string }[],
      ticketProjects: [] as unknown[],
      // The sources whose tickets can carry a workbench project (`projectsFor`).
      projectSources: ['erpnext'] as string[],
      projectsFor(source: string) {
        return this.projectSources.includes(source) ? this.ticketProjects : []
      },
      searchRepos: vi.fn(),
      loadTicketProjects: vi.fn(),
    }),
  }
})
vi.mock('@/stores/relay', () => ({ useRelayStore: () => store }))

import TicketRepoPicker from './TicketRepoPicker.vue'
import TicketTargetPicker from './TicketTargetPicker.vue'

const WEB = {
  key: 'WEB',
  name: 'SampleApp',
  intake: true,
  lines: [
    { line: 'default', label: 'Default' },
    { line: 'version/5.0', label: '5.0' },
  ],
}
const ONE = {
  key: 'ONE',
  name: 'One',
  intake: true,
  lines: [{ line: 'default', label: 'Default' }],
}
const NONE = { repo: '', project: '', line: '' }

function mountPicker(target = NONE, draft = false, source: 'erpnext' | 'jira' = 'erpnext') {
  return mount(TicketTargetPicker, {
    props: { target, source, label: 'Repository', placeholder: 'Search', draft, testId: 't' },
  })
}
const byTest = (w: ReturnType<typeof mountPicker>, name: string, test: string) =>
  w
    .findAllComponents({ name })
    .find((c) => c.attributes('data-test') === test || c.find(`[data-test="${test}"]`).exists())

beforeEach(() => {
  vi.clearAllMocks()
  store.ticketProjects = []
  store.projectSources = ['erpnext']
  store.searchRepos.mockResolvedValue({ configured: true, projects: [] })
})

// The ticket form's "where the work lands" (design record 2026-11-04, §5.1): a repository or a
// workbench project with its line, never both.
describe('TicketTargetPicker', () => {
  it('is the repository picker alone while no workbench project takes tickets', async () => {
    const w = mountPicker({ ...NONE, repo: 'example/a' })
    await flushPromises()
    expect(store.loadTicketProjects).toHaveBeenCalled()
    expect(w.findComponent({ name: 'ElRadioGroup' }).exists()).toBe(false)
    expect(w.findComponent(TicketRepoPicker).props('modelValue')).toBe('example/a')
  })

  // Review round 3: a Jira deployment without JIRA_FIELD_PROJECT cannot store a project on its
  // tickets, so the form offers none there and stays the repository picker.
  it('offers no workbench project for a source whose tickets cannot carry one', async () => {
    store.ticketProjects = [WEB, ONE]
    const w = mountPicker({ ...NONE, repo: 'example/a' }, false, 'jira')
    await flushPromises()
    expect(w.findComponent({ name: 'ElRadioGroup' }).exists()).toBe(false)
    expect(w.findComponent(TicketRepoPicker).props('modelValue')).toBe('example/a')
  })

  it('reports a repository pick with the project side cleared', async () => {
    const w = mountPicker({ ...NONE, project: 'ONE' })
    store.ticketProjects = [ONE]
    await flushPromises()
    await byTest(w, 'ElRadioGroup', 't-mode')!.vm.$emit('update:modelValue', 'repo')
    await w.findComponent(TicketRepoPicker).vm.$emit('update:modelValue', 'example/a')
    expect(w.emitted('change')).toEqual([[{ repo: 'example/a', project: '', line: '' }]])
  })

  it('offers the projects beside the repository once there are some', async () => {
    store.ticketProjects = [WEB, ONE]
    const w = mountPicker()
    await flushPromises()
    const mode = byTest(w, 'ElRadioGroup', 't-mode')!
    expect(mode.findAllComponents({ name: 'ElRadioButton' }).map((o) => o.props('value'))).toEqual([
      'repo',
      'project',
    ])
    await mode.vm.$emit('update:modelValue', 'project')
    expect(w.findComponent(TicketRepoPicker).exists()).toBe(false)
    const project = byTest(w, 'ElSelect', 't-project')!
    expect(project.findAllComponents({ name: 'ElOption' }).map((o) => o.props('value'))).toEqual([
      'WEB',
      'ONE',
    ])
  })

  it('holds a project with several lines until its line is picked, then writes both at once', async () => {
    store.ticketProjects = [WEB, ONE]
    const w = mountPicker({ ...NONE, repo: 'example/a' })
    await flushPromises()
    await byTest(w, 'ElRadioGroup', 't-mode')!.vm.$emit('update:modelValue', 'project')
    await byTest(w, 'ElSelect', 't-project')!.vm.$emit('update:modelValue', 'WEB')
    expect(w.emitted('change')).toBeUndefined()
    await byTest(w, 'ElSelect', 't-line')!.vm.$emit('update:modelValue', 'version/5.0')
    expect(w.emitted('change')).toEqual([[{ repo: '', project: 'WEB', line: 'version/5.0' }]])
  })

  it('asks no line of a one-line project', async () => {
    store.ticketProjects = [WEB, ONE]
    const w = mountPicker()
    await flushPromises()
    await byTest(w, 'ElRadioGroup', 't-mode')!.vm.$emit('update:modelValue', 'project')
    await byTest(w, 'ElSelect', 't-project')!.vm.$emit('update:modelValue', 'ONE')
    expect(byTest(w, 'ElSelect', 't-line')).toBeUndefined()
    expect(w.emitted('change')).toEqual([[{ repo: '', project: 'ONE', line: '' }]])
  })

  it('reports every change of a draft, the mode switch and an unfinished pick included', async () => {
    store.ticketProjects = [WEB]
    const w = mountPicker({ ...NONE, repo: 'example/a' }, true)
    await flushPromises()
    await byTest(w, 'ElRadioGroup', 't-mode')!.vm.$emit('update:modelValue', 'project')
    await byTest(w, 'ElSelect', 't-project')!.vm.$emit('update:modelValue', 'WEB')
    expect(w.emitted('change')).toEqual([[NONE], [{ repo: '', project: 'WEB', line: '' }]])
  })

  it('shows the held project in project mode even when it no longer takes tickets', async () => {
    const w = mountPicker({ ...NONE, project: 'OLD', line: 'v1' })
    await flushPromises()
    expect(byTest(w, 'ElRadioGroup', 't-mode')).toBeDefined()
    const project = byTest(w, 'ElSelect', 't-project')!
    expect(project.vm.$attrs['model-value'] ?? project.props('modelValue')).toBe('OLD')
  })
})
