import { vi, beforeEach, describe, it, expect } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const { t } = vi.hoisted(() => ({
  t: (k: string, vals?: Record<string, unknown>) =>
    vals ? `${k} ${Object.values(vals).join(' ')}` : k,
}))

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
  useI18n: () => ({ t, locale: 'en' }),
  ElMessage: { success: vi.fn(), error: vi.fn() },
}))

const push = vi.fn()
vi.mock('vue-router', () => ({ useRouter: () => ({ push }) }))

import { mount, flushPromises } from '@vue/test-utils'
import MergeRequestsView from './MergeRequestsView.vue'
import { useMrStore } from '@/stores/mr'
import { useAuthStore } from '@/stores/auth'
import type { MrDetail } from '@/mr/contract'

const stubs = {
  AppPage: { template: '<div><slot name="header" /><slot /></div>' },
  WorkTable: { template: '<div class="list" />' },
  ElCard: { template: '<div><slot name="header-extra" /><slot /></div>' },
  ElEmpty: { template: '<div class="empty"><slot /></div>' },
  ElTag: { template: '<span><slot /></span>' },
  ElLink: { template: '<a><slot /></a>' },
  ElFormItem: { template: '<div><slot /></div>' },
  ElInput: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
  ElButton: { template: '<button v-bind="$attrs"><slot /></button>' },
  LoadErrorAlert: {
    props: ['title', 'detail'],
    emits: ['retry'],
    template: '<div @click="$emit(\'retry\')">{{ detail }}</div>',
  },
}

const detail = {
  iid: '7',
  project: 'p',
  title: 'T',
  author: 'a',
  state: 'open',
  ci: 'passed',
  aiReview: 'human',
  sensitive: false,
  webUrl: 'https://gitlab.example/p/-/merge_requests/7',
  description: '',
  sourceBranch: 'a',
  targetBranch: 'b',
  changedFiles: [],
  comments: [],
} as MrDetail

function mountView() {
  const store = useMrStore()
  store.load = vi.fn().mockResolvedValue(undefined)
  const w = mount(MergeRequestsView, { global: { stubs, mocks: { $t: t } } })
  return { w, store }
}

describe('MergeRequestsView', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    push.mockReset()
    useAuthStore().currentUser = { username: 'lorin' } as never
  })

  it('shows one empty state with a Settings button when no token is configured', async () => {
    useMrStore().configured = false
    const { w } = mountView()
    await flushPromises()
    expect(w.find('[data-test="mr-unconfigured"]').exists()).toBe(true)
    expect(w.find('.list').exists()).toBe(false)
    await w.get('[data-test="mr-configure"]').trigger('click')
    expect(push).toHaveBeenCalledWith('/settings')
  })

  it('shows a load error with retry that reloads', async () => {
    const store = useMrStore()
    store.error = 'boom'
    const { w } = mountView()
    await flushPromises()
    expect(w.get('[data-test="mr-error"]').text()).toBe('boom')
    await w.get('[data-test="mr-error"]').trigger('click')
    expect(store.load).toHaveBeenCalledTimes(2)
  })

  it('posts a comment once, and ignores a second send while busy', async () => {
    const store = useMrStore()
    store.detail = detail
    const { w } = mountView()
    store.comment = vi.fn().mockResolvedValue(undefined)
    const input = w.get('textarea')
    await input.setValue('hi')
    await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
    await flushPromises()
    expect(store.comment).toHaveBeenCalledTimes(1)

    store.busy = true
    await input.setValue('again')
    await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
    expect(store.comment).toHaveBeenCalledTimes(1)
  })

  it('links approve and merge out to GitLab', () => {
    useMrStore().detail = detail
    const { w } = mountView()
    expect(w.find('[data-test="mr-gitlab-link"]').exists()).toBe(true)
  })

  // `iid` is only unique within a project, so two projects' !7 must not share a row key.
  it('keys list rows by project and iid', () => {
    const store = useMrStore()
    store.mrs = [
      { ...detail, project: 'alpha', iid: '7' },
      { ...detail, project: 'beta', iid: '7' },
    ]
    store.load = vi.fn().mockResolvedValue(undefined)
    const w = mount(MergeRequestsView, {
      global: {
        mocks: { $t: t },
        stubs: {
          ...stubs,
          WorkTable: {
            name: 'ElTable',
            props: ['data', 'rowKey'],
            template: '<div class="list" />',
          },
        },
      },
    })
    const list = w.findComponent({ name: 'ElTable' })
    expect(list.props('rowKey')).toBe('mrKey')
    const keys = (list.props('data') as { mrKey: string }[]).map((r) => r.mrKey)
    expect(keys).toEqual(['alpha:7', 'beta:7'])
  })

  // `webUrl` is provider data. `noopener` is about the opened page reaching back into this one; it
  // does nothing about a `javascript:` URL, which runs in THIS origin, with this session.
  it.each(['javascript:fetch("/api/users")', 'data:text/html,<script>1</script>', '', 'ftp://x/y'])(
    'draws no GitLab link for %s',
    (webUrl) => {
      useMrStore().detail = { ...detail, webUrl }
      const { w } = mountView()
      expect(w.find('[data-test="mr-gitlab-link"]').exists()).toBe(false)
    },
  )
})
