import { beforeEach, describe, expect, it, vi } from 'vitest'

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
  useI18n: () => ({ t: (k: string) => k, locale: 'en' }),
  ElMessage: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
}))

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ token: 'session-admin', isAdmin: true }),
}))

import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ProjectMembers from './ProjectMembers.vue'
import { useProjectsStore } from '@/stores/projects'

const member = (projectId: number, userId: number) => ({
  projectId,
  userId,
  name: `u${userId}`,
  email: `u${userId}@x`,
  role: 'Admin',
  addedAt: '',
  addedBy: 'admin',
})
const USERS = [10, 11, 12].map((id) => ({ id, name: `u${id}`, email: `u${id}@x` }))

const stubs = {
  WorkTable: {
    props: ['data', 'columns'],
    template: `
      <div>
        <span class="cols">{{ columns.map((c) => c.prop).join(',') }}</span>
        <div v-for="r in data" :key="r.userId" class="row" :data-user="r.userId">
          <slot name="mactions" :row="r" />
        </div>
        <div v-if="!data.length" class="empty"><slot name="empty" /></div>
      </div>
    `,
  },
  ElSelect: {
    props: ['options'],
    template:
      '<ul data-test="member-picker"><li v-for="o in options" :key="o.value">{{ o.value }}</li><slot /></ul>',
  },
  ElOption: {
    props: ['label', 'value'],
    template: '<li>{{ value }}</li>',
  },
  ElButton: { template: '<button v-bind="$attrs" @click="$emit(\'click\')" />' },
  AppIcon: true,
  ElEmpty: { props: ['description'], template: '<p class="pe">{{ description }}</p>' },
  ElAlert: { props: ['title'], template: '<div class="alert">{{ title }}<slot /></div>' },
}

function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const body = handler(url, init)
    return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(body) }
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

const mountMembers = (projectId: number, isAdmin = true) =>
  mount(ProjectMembers, { props: { projectId, isAdmin }, global: { stubs } })

describe('ProjectMembers', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  it("offers only users who are not members yet and lists the project's members", async () => {
    stubFetch((url) => (url.endsWith('/api/users') ? USERS : [member(4, 10)]))
    const w = mountMembers(4)
    await flushPromises()
    expect(w.findAll('.row').map((r) => r.attributes('data-user'))).toEqual(['10'])
    expect(w.findAll('[data-test="member-picker"] li').map((li) => li.text())).toEqual(['11', '12'])
  })

  it("never shows another project's members while its own are not there", async () => {
    stubFetch((url) => (url.endsWith('/api/users') ? USERS : [member(4, 10)]))
    const w = mountMembers(4)
    await flushPromises()
    // A failed or still running read leaves the store on the previous project's list.
    useProjectsStore().members = [member(3, 11)]
    await flushPromises()
    expect(w.findAll('.row')).toHaveLength(0)
  })

  it('reads the users once, not again on every project switch', async () => {
    const fetch = stubFetch((url) => (url.endsWith('/api/users') ? USERS : []))
    const w = mountMembers(4)
    await flushPromises()
    await w.setProps({ projectId: 5 })
    await flushPromises()
    const userReads = fetch.mock.calls.filter(([url]) => String(url).endsWith('/api/users'))
    expect(userReads).toHaveLength(1)
  })

  it('has no action column and no picker for a member who is not an admin', async () => {
    const fetch = stubFetch(() => [member(4, 10)])
    const w = mountMembers(4, false)
    await flushPromises()
    expect(w.find('.cols').text()).toBe('name,email,role')
    expect(w.find('[data-test="member-picker"]').exists()).toBe(false)
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/api/users'))).toBe(false)
  })
})
