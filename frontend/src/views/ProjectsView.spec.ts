import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, inject, provide } from 'vue'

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
  useI18n: () => ({
    t: (k: string, p?: Record<string, unknown>) => (p ? `${k} ${JSON.stringify(p)}` : k),
    locale: 'en',
  }),
  ElMessage: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
  ElMessageBox: { confirm: vi.fn(async () => 'confirm') },
}))

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    currentUser: { username: 'admin', name: 'A', side: 'DE', role: 'Admin' },
    token: 'session-admin',
    isAdmin: true,
  }),
}))

import { ElMessage } from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import ProjectsView from './ProjectsView.vue'

const PROJECTS = [
  { id: 1, key: 'zeta', name: 'Zeta', description: '', status: 'active', createdBy: 'admin' },
  { id: 2, key: 'beta', name: 'Beta', description: 'Old', status: 'archived', createdBy: 'admin' },
  { id: 3, key: 'alpha', name: 'Alpha', description: '', status: 'active', createdBy: 'admin' },
]

const stubs = {
  ElOption: {
    props: ['label', 'value', 'disabled'],
    template: '<option :value="value" :disabled="disabled">{{ label ?? value }}</option>',
  },
  AppPage: { template: '<div><slot name="header" /><slot /></div>' },
  WorkTable: {
    props: ['data', 'columns'],
    template: `
      <div>
        <table>
          <tr v-for="r in data" :key="r.userId">
            <td v-for="col in columns" :key="col.prop">
              <slot v-if="col.template" :name="col.template" :row="r" />
              <template v-else>{{ r[col.prop] }}</template>
            </td>
          </tr>
        </table>
        <div v-if="!data.length" class="empty"><slot name="empty" /></div>
      </div>
    `,
  },
  ElButton: { template: '<button v-bind="$attrs" @click="$emit(\'click\')" />' },
  AppIcon: true,
  ElTag: { template: '<span><slot /></span>' },
  ElEmpty: { props: ['description'], template: '<p class="pe">{{ description }}</p>' },
  ElAlert: { props: ['title'], template: '<div class="alert">{{ title }}<slot /></div>' },
  ElInput: {
    props: ['modelValue'],
    template:
      '<input v-bind="$attrs" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
  // Element Plus takes its tab labels from el-tab-pane children, not the old Ui `tabs` prop.
  // The stand-in forwards a pane click as the tabs' update:modelValue so the query-driven tests
  // still exercise the view's setTab handler.
  ElTabs: defineComponent({
    props: { modelValue: String },
    emits: ['update:modelValue'],
    setup(_props, { slots, emit }) {
      provide('selectTab', (name: string) => emit('update:modelValue', name))
      return () => h('div', { 'data-test': 'project-tabs' }, slots.default?.())
    },
  }),
  ElTabPane: defineComponent({
    props: { label: String, name: String },
    setup(props) {
      const select = inject<(name: string) => void>('selectTab')
      return () =>
        h(
          'button',
          { 'data-tab': props.name, onClick: () => props.name && select?.(props.name) },
          props.label,
        )
    },
  }),
  ElDialog: {
    props: ['modelValue', 'formValue', 'onSubmit'],
    template:
      '<div v-if="modelValue" data-test="form-dialog"><slot /><button data-test="submit" @click="onSubmit(formValue)" /></div>',
  },
  ElFormItem: { template: '<div><slot /></div>' },
  ElSelect: true,
  // Mounted per project and only on its tab, as the page does; the role of the entry row is the
  // page's (v-model:entry-role), so it outlives the component.
  ProjectRepositorySet: {
    props: ['projectId', 'entryRole'],
    emits: ['update:entryRole'],
    template:
      '<div><span data-test="repo-set">set {{ projectId }}</span><span data-test="entry-role">{{ entryRole }}</span><button data-test="choose-read" @click="$emit(\'update:entryRole\', \'read\')" /></div>',
  },
}

function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const r = handler(url, init) as { ok: boolean; status?: number; body: unknown }
      return {
        ok: r.ok,
        status: r.status ?? 200,
        statusText: r.ok ? 'OK' : 'Error',
        text: async () => JSON.stringify(r.body),
      }
    }),
  )
}

const listOk = (url: string) =>
  url.endsWith('/members') || url.endsWith('/api/users')
    ? { ok: true, body: [] }
    : { ok: true, body: PROJECTS }

async function mountView(query: Record<string, string> = {}) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/projects', component: { template: '<div />' } }],
  })
  await router.push({ path: '/projects', query })
  const w = mount(ProjectsView, { global: { stubs, plugins: [router] } })
  await flushPromises()
  return { w, router }
}

const railKeys = (w: Awaited<ReturnType<typeof mountView>>['w']) =>
  w.findAll('.pj-item').map((b) => b.attributes('data-project'))

describe('ProjectsView', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    vi.mocked(ElMessage.error).mockClear()
  })

  it('lists active projects by name, folds the archived ones, and opens the first', async () => {
    stubFetch(listOk)
    const { w, router } = await mountView()
    expect(router.currentRoute.value.query).toEqual({ project: 'alpha' })
    expect(w.find('.pj-item[aria-current="page"]').attributes('data-project')).toBe('alpha')
    expect(railKeys(w)).toEqual(['alpha', 'zeta'])
    expect(w.find('[data-test="archived-toggle"]').attributes('aria-expanded')).toBe('false')
    expect(w.find('.pj-item.is-current').attributes('data-project')).toBe('alpha')
    expect(w.find('.pj-detail__name').text()).toBe('Alpha')
    expect(w.find('[data-test="repo-set"]').text()).toBe('set 3')
  })

  it('opens a picked project through the query, so a reload keeps it', async () => {
    stubFetch(listOk)
    const { w, router } = await mountView()
    await w.find('[data-project="zeta"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.query).toEqual({ project: 'zeta' })
    expect(w.find('.pj-detail__name').text()).toBe('Zeta')
    expect(w.find('[data-test="repo-set"]').text()).toBe('set 1')
  })

  it('opens an archived project from the query, unfolds its group and offers no archive', async () => {
    stubFetch(listOk)
    const { w } = await mountView({ project: 'beta' })
    expect(w.find('[data-test="archived-toggle"]').attributes('aria-expanded')).toBe('true')
    expect(w.find('.pj-item.is-current').attributes('data-project')).toBe('beta')
    expect(w.find('[data-test="archive-project"]').exists()).toBe(false)
    expect(w.find('[data-test="edit-project"]').exists()).toBe(true)
  })

  it('filters the rail by name or key and says so when nothing matches', async () => {
    stubFetch(listOk)
    const { w } = await mountView()
    await w.find('[data-test="project-search"]').setValue('bet')
    expect(railKeys(w)).toEqual(['beta'])
    await w.find('[data-test="project-search"]').setValue('nothing')
    expect(railKeys(w)).toEqual([])
    expect(w.find('[data-test="project-nomatch"]').exists()).toBe(true)
  })

  it('replaces an unknown key or tab in the query with what it opened', async () => {
    stubFetch(listOk)
    const { w, router } = await mountView({ project: 'gone', tab: 'nonsense' })
    expect(router.currentRoute.value.query).toEqual({ project: 'alpha' })
    expect(w.find('[data-test="repo-set"]').exists()).toBe(true)
  })

  it('unfolds the archived group on the toggle, and keeps it open while a search runs', async () => {
    stubFetch(listOk)
    const { w } = await mountView()
    const toggle = () => w.find('[data-test="archived-toggle"]')
    await toggle().trigger('click')
    expect(toggle().attributes('aria-expanded')).toBe('true')
    expect(railKeys(w)).toEqual(['alpha', 'zeta', 'beta'])
    await toggle().trigger('click')
    await w.find('[data-test="project-search"]').setValue('a')
    expect(toggle().attributes('aria-expanded')).toBe('true')
    expect(toggle().attributes('disabled')).toBeDefined()
  })

  it('opens a project right after creating it', async () => {
    const list = [...PROJECTS]
    stubFetch((url, init) => {
      if (init?.method === 'POST' && url.endsWith('/api/projects')) {
        list.push({
          id: 9,
          key: 'gamma',
          name: 'Gamma',
          description: '',
          status: 'active',
          createdBy: 'admin',
        })
        return { ok: true, body: {} }
      }
      return url.endsWith('/api/projects') ? { ok: true, body: list } : listOk(url)
    })
    const { w, router } = await mountView({ project: 'zeta' })
    await w.find('[data-test="add-project"]').trigger('click')
    const inputs = w.findAll('[data-test="form-dialog"] input')
    await inputs[0].setValue(' gamma ')
    await inputs[1].setValue('Gamma')
    await w.find('[data-test="submit"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.query).toEqual({ project: 'gamma' })
    expect(w.find('.pj-detail__name').text()).toBe('Gamma')
  })

  it('keeps an archived project open, in its unfolded group, without the archive button', async () => {
    let archived = false
    stubFetch((url, init) => {
      if (init?.method === 'DELETE') {
        archived = true
        return { ok: true, body: {} }
      }
      if (url.endsWith('/api/projects'))
        return {
          ok: true,
          body: PROJECTS.map((p) =>
            p.key === 'alpha' && archived ? { ...p, status: 'archived' } : p,
          ),
        }
      return listOk(url)
    })
    const { w, router } = await mountView()
    await w.find('[data-test="archive-project"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.query).toEqual({ project: 'alpha' })
    expect(w.find('.pj-detail__name').text()).toBe('Alpha')
    expect(w.find('[data-test="archive-project"]').exists()).toBe(false)
    expect(w.find('[data-test="archived-toggle"]').attributes('aria-expanded')).toBe('true')
  })

  it('switches to the members tab through the query', async () => {
    stubFetch(listOk)
    const { w, router } = await mountView({ project: 'zeta' })
    await w.find('[data-tab="members"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.query).toEqual({ project: 'zeta', tab: 'members' })
    expect(w.find('[data-test="repo-set"]').exists()).toBe(false)
    expect(w.find('[data-test="member-picker"]').exists()).toBe(true)
  })

  // Addendum 2026-11-05, E2: the entry row's role stays while the page shows the same project,
  // across its tabs, and starts as write for another project.
  it("keeps the entry row's role across the tabs, and starts with write for another project", async () => {
    stubFetch(listOk)
    const { w } = await mountView({ project: 'zeta' })
    expect(w.get('[data-test="entry-role"]').text()).toBe('write')
    await w.get('[data-test="choose-read"]').trigger('click')
    expect(w.get('[data-test="entry-role"]').text()).toBe('read')
    await w.find('[data-tab="members"]').trigger('click')
    await flushPromises()
    await w.find('[data-tab="repositories"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="entry-role"]').text()).toBe('read')
    await w.find('[data-project="alpha"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="repo-set"]').text()).toBe('set 3')
    expect(w.get('[data-test="entry-role"]').text()).toBe('write')
  })

  it('shows a member load error on the members tab', async () => {
    stubFetch((url) =>
      url.endsWith('/members')
        ? { ok: false, status: 500, body: { message: 'nope' } }
        : listOk(url),
    )
    const { w } = await mountView({ project: 'zeta', tab: 'members' })
    expect(w.find('[data-test="members-error"]').exists()).toBe(true)
  })

  it('shows the empty state with a create button when there is no project', async () => {
    stubFetch(() => ({ ok: true, body: [] }))
    const { w } = await mountView()
    expect(w.find('[data-test="projects-none"]').text()).toContain('projects.noProjects')
    expect(w.find('[data-test="projects-error"]').exists()).toBe(false)
    expect(w.find('.pj-split').exists()).toBe(false)
  })

  it('shows the load error instead of the empty state when the list read fails', async () => {
    stubFetch(() => ({ ok: false, status: 500, body: { message: 'boom' } }))
    const { w } = await mountView()
    expect(w.find('[data-test="projects-error"]').exists()).toBe(true)
    expect(w.text()).toContain('boom')
    expect(w.find('[data-test="projects-none"]').exists()).toBe(false)
  })

  // Addendum 2026-11-05 "entering many repositories", E7: "Copy" next to each active project.
  it('offers Copy for an active project only', async () => {
    stubFetch(listOk)
    const { w } = await mountView({ project: 'zeta' })
    expect(w.find('[data-test="copy-project"]').exists()).toBe(true)
    const { w: archived } = await mountView({ project: 'beta' })
    expect(archived.find('[data-test="copy-project"]').exists()).toBe(false)
  })

  it('opens the copy right after copying', async () => {
    const list = [...PROJECTS]
    const copy = {
      id: 9,
      key: 'zeta-2',
      name: 'Zeta two',
      description: '',
      status: 'active',
      createdBy: 'admin',
    }
    stubFetch((url, init) => {
      if (init?.method === 'POST' && url.endsWith('/api/projects/1/copy')) {
        list.push(copy)
        return { ok: true, body: copy }
      }
      return url.endsWith('/api/projects') ? { ok: true, body: list } : listOk(url)
    })
    const { w, router } = await mountView({ project: 'zeta' })
    await w.find('[data-test="copy-project"]').trigger('click')
    await w.find('[data-test="copy-key"]').setValue('zeta-2')
    await w.find('[data-test="copy-name"]').setValue('Zeta two')
    await w.find('[data-test="copy-dialog"] [data-test="submit"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.query).toEqual({ project: 'zeta-2' })
    expect(w.find('.pj-detail__name').text()).toBe('Zeta two')
  })

  it('toasts a specific message when archiving fails', async () => {
    stubFetch((url, init) =>
      init?.method === 'DELETE'
        ? { ok: false, status: 403, body: { message: 'forbidden' } }
        : listOk(url),
    )
    const { w } = await mountView({ project: 'zeta' })
    await w.find('[data-test="archive-project"]').trigger('click')
    await flushPromises()
    expect(ElMessage.error).toHaveBeenCalledWith('projects.archiveFailed: forbidden')
  })
})
