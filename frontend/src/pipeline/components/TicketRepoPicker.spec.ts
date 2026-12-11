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
      searchRepos: vi.fn(),
    }),
  }
})
vi.mock('@/stores/relay', () => ({ useRelayStore: () => store }))

import TicketRepoPicker from './TicketRepoPicker.vue'

function mountPicker(modelValue = '') {
  return mount(TicketRepoPicker, {
    props: { modelValue, label: 'Repository', placeholder: 'Search a repository' },
  })
}

const select = (w: ReturnType<typeof mountPicker>, test: string) =>
  w
    .findAllComponents({ name: 'ElSelect' })
    .find((c) => c.attributes('data-test') === test || c.find(`[data-test="${test}"]`).exists())
const options = (w: ReturnType<typeof mountPicker>, test: string) =>
  select(w, test)!
    .findAllComponents({ name: 'ElOption' })
    .map((o) => o.props('value'))

beforeEach(() => {
  vi.clearAllMocks()
  store.tickets = [{ repo: 'bb/PPA/sampleapp' }, { repo: '' }, { repo: 'example/ai-workbench' }]
})

describe('TicketRepoPicker', () => {
  it('searches GitLab where one is configured, the held repository among the options', async () => {
    store.searchRepos.mockResolvedValue({
      configured: true,
      projects: [{ path: 'example/ai-workbench', name: 'AI Workbench' }],
    })
    const w = mountPicker('g/held')
    await flushPromises()
    expect(store.searchRepos).toHaveBeenCalledWith('')
    expect(options(w, 'desk-repo')).toEqual(['g/held', 'example/ai-workbench'])
  })

  it('offers the repositories the tickets name when no GitLab is configured', async () => {
    store.searchRepos.mockResolvedValue({ configured: false, projects: [] })
    const w = mountPicker()
    await flushPromises()
    expect(select(w, 'desk-repo')).toBeUndefined()
    expect(options(w, 'desk-repo-known')).toEqual(['bb/PPA/sampleapp', 'example/ai-workbench'])
    expect(select(w, 'desk-repo-known')!.props('allowCreate')).toBe(true)
  })

  it('takes a typed path that is not among them as it is', async () => {
    store.searchRepos.mockResolvedValue({ configured: false, projects: [] })
    const w = mountPicker()
    await flushPromises()
    await select(w, 'desk-repo-known')!.vm.$emit('update:modelValue', 'g/new')
    expect(w.emitted('update:modelValue')).toEqual([['g/new']])
  })

  it('reads a cleared pick as no repository', async () => {
    store.searchRepos.mockResolvedValue({ configured: true, projects: [] })
    const w = mountPicker('g/held')
    await flushPromises()
    await select(w, 'desk-repo')!.vm.$emit('update:modelValue', undefined)
    expect(w.emitted('update:modelValue')).toEqual([['']])
  })

  it('says GitLab is unreachable, offers the known ones meanwhile and searches again on ask', async () => {
    store.searchRepos.mockRejectedValueOnce(new Error('timeout'))
    const w = mountPicker()
    await flushPromises()
    expect(select(w, 'desk-repo-known')).toBeDefined()
    const note = w.get('[data-test="desk-repo-unreachable"]')
    store.searchRepos.mockResolvedValueOnce({ configured: true, projects: [] })
    await note.findComponent({ name: 'ElButton' }).trigger('click')
    await flushPromises()
    expect(select(w, 'desk-repo')).toBeDefined()
    expect(w.find('[data-test="desk-repo-unreachable"]').exists()).toBe(false)
  })
})
