import { beforeEach, describe, expect, it, vi } from 'vitest'

const { t, message } = vi.hoisted(() => ({
  t: (k: string, vals?: Record<string, unknown>) =>
    vals ? `${k} ${Object.values(vals).join(' ')}` : k,
  message: { success: vi.fn(), error: vi.fn() },
}))
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, ElMessage: Object.assign(vi.fn(), message) }
})
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t, locale: 'en' }),
  ElMessage: message,
}))

import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { useProjectsStore, type ProjectRepositorySetView } from '@/stores/projects'
import ProjectResearchClones from './ProjectResearchClones.vue'

// The research clone section of the project page (design record 2026-11-04, §6.2 and §6.3).

function setView(over: Partial<ProjectRepositorySetView['set']['settings']> = {}) {
  const repositories = [
    {
      repo: 'example/api',
      role: 'write' as const,
      anchor: true,
      clone: null,
      note: '',
      addedBy: 'admin',
      addedAt: '',
    },
    {
      repo: 'legacy/monolith',
      role: 'read' as const,
      anchor: false,
      clone: { strategy: 'partial' as const, paths: ['src', 'db'], historyDays: 90 },
      note: 'the old core',
      addedBy: 'admin',
      addedAt: '',
    },
    {
      repo: 'example/lib',
      role: 'read' as const,
      anchor: false,
      clone: null,
      note: '',
      addedBy: 'admin',
      addedAt: '',
    },
  ]
  const view: ProjectRepositorySetView = {
    set: {
      projectId: 4,
      key: 'sampleapp',
      name: 'SampleApp',
      status: 'active',
      settings: {
        repoCap: 3,
        intake: false,
        repoTickets: true,
        cloneBudgetBytes: 512 * 1024 * 1024,
        ...over,
      },
      repositories,
      lines: [],
    },
    anchor: 'example/api',
    repositories: repositories.map((r) => ({ ...r, bound: r.role === 'write' })),
    anchorFreeze: { held: false, runs: [] },
    cloneSizes: [
      {
        repo: 'legacy/monolith',
        mode: 'partial:90:db,src',
        bytes: 30 * 1024 * 1024,
        measuredAt: '2026-11-04T09:00:00.000Z',
      },
    ],
    researchBytes: 30 * 1024 * 1024,
    limits: { scratchSizeLimit: '10Gi', ephemeralStorageLimit: '20Gi' },
  }
  return view
}

const stubs = {
  WorkTable: {
    props: ['data', 'columns'],
    template:
      '<div class="list"><div v-for="row in data" :key="row.repo" class="row" :data-repo="row.repo"><template v-for="c in columns" :key="c.prop"><slot v-if="c.template" :name="c.template" :row="row" /><span v-else>{{ row[c.prop] }}</span></template></div><slot v-if="data.length === 0" name="empty" /></div>',
  },
  ElDialog: {
    props: ['modelValue', 'onSubmit', 'title'],
    template:
      '<div v-if="modelValue" class="dialog"><slot /><button class="submit" @click="onSubmit()">ok</button></div>',
  },
  ElRadioGroup: {
    name: 'ElRadioGroup',
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<div class="radio" @click="$emit(\'update:modelValue\', $event.target.getAttribute(\'data-value\'))"><slot /></div>',
  },
  ElRadioButton: {
    props: ['value'],
    template: '<button :data-value="value"><slot /></button>',
  },
  ElInputNumber: {
    props: ['modelValue', 'disabled'],
    emits: ['update:modelValue'],
    template:
      '<input class="num" :value="modelValue ?? \'\'" :disabled="disabled" @input="$emit(\'update:modelValue\', $event.target.value === \'\' ? null : Number($event.target.value))" />',
  },
  ElInput: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<textarea class="text" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
  ElButton: {
    props: ['disabled'],
    emits: ['click'],
    template: '<button class="icon" :disabled="disabled" @click="$emit(\'click\')" />',
  },
}

const reply = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  text: async () => JSON.stringify(body),
})

async function mountClones(view: ProjectRepositorySetView, isAdmin = true) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => reply(view))
  globalThis.fetch = fetchMock as unknown as typeof fetch
  useProjectsStore().repositorySet = view
  const w = mount(ProjectResearchClones, {
    props: { projectId: 4, isAdmin },
    global: { stubs },
  })
  await flushPromises()
  return { w, fetchMock }
}

beforeEach(() => {
  setActivePinia(createPinia())
  const auth = useAuthStore()
  auth.currentUser = { username: 'admin', name: 'A. Example', side: 'DE', role: 'Admin' }
  auth.token = 'session-admin'
  message.success.mockReset()
  message.error.mockReset()
})

describe('ProjectResearchClones', () => {
  it('lists each read repository with its clone and its last measured size, never a write one', async () => {
    const { w } = await mountClones(setView())
    expect(w.findAll('.row').map((r) => r.attributes('data-repo'))).toEqual([
      'legacy/monolith',
      'example/lib',
    ])
    const legacy = w.find('[data-repo="legacy/monolith"]')
    expect(legacy.text()).toContain('projects.clones.strategyPartial')
    expect(legacy.text()).toContain('src, db')
    expect(legacy.find('[data-test="clone-measured"]').text()).toContain('30.0 MiB')
    expect(w.find('[data-repo="example/lib"]').text()).toContain('projects.clones.notMeasured')
  })

  it('shows the budget, what the research repositories took and the Pod storage limits', async () => {
    const { w } = await mountClones(setView())
    expect((w.find('[data-test="clone-budget"]').element as HTMLInputElement).value).toBe('512')
    expect(w.find('[data-test="clone-research-total"]').text()).toContain('30.0 MiB')
    expect(w.find('[data-test="clone-limits"]').text()).toContain('10Gi')
    expect(w.find('[data-test="clone-limits"]').text()).toContain('20Gi')
  })

  it('saves the budget in bytes, and an empty budget as none', async () => {
    const { w, fetchMock } = await mountClones(setView())
    await w.find('[data-test="clone-budget"]').setValue('1024')
    await w.find('[data-test="save-budget"]').trigger('click')
    await flushPromises()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/projects/4/repository-set/settings')
    expect(JSON.parse(String(init?.body))).toEqual({ cloneBudgetBytes: 1024 * 1024 * 1024 })
    await w.find('[data-test="clone-budget"]').setValue('')
    await w.find('[data-test="save-budget"]').trigger('click')
    await flushPromises()
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ cloneBudgetBytes: null })
  })

  it('edits a clone and sends the read repository with its note and the new clone', async () => {
    const { w, fetchMock } = await mountClones(setView())
    await w.find('[data-repo="example/lib"] [data-test="edit-clone"]').trigger('click')
    await w.find('.radio [data-value="partial"]').trigger('click')
    await w.find('[data-test="clone-paths"]').setValue('src/main\ndocs')
    await w.find('[data-test="clone-history"]').setValue('30')
    await w.find('.dialog .submit').trigger('click')
    await flushPromises()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/projects/4/repository-set/repositories')
    expect(JSON.parse(String(init?.body))).toEqual({
      repo: 'example/lib',
      role: 'read',
      note: '',
      clone: { strategy: 'partial', paths: ['src/main', 'docs'], historyDays: 30 },
    })
    expect(message.success).toHaveBeenCalledWith('projects.clones.saved example/lib')
  })

  it('shows the server refusal of a clone that breaks the budget', async () => {
    const { w, fetchMock } = await mountClones(setView())
    fetchMock.mockImplementationOnce(async () =>
      reply(
        {
          errors: [{ field: 'cloneBudgetBytes', reason: 'more than the clone budget' }],
          message: 'refused',
        },
        400,
      ),
    )
    await w.find('[data-repo="example/lib"] [data-test="edit-clone"]').trigger('click')
    await w.find('.radio [data-value="full"]').trigger('click')
    await w.find('.dialog .submit').trigger('click')
    await flushPromises()
    expect(message.error).toHaveBeenCalledWith(
      expect.stringContaining('more than the clone budget'),
    )
  })

  it('leaves everything read-only for a member who is no admin', async () => {
    const { w } = await mountClones(setView(), false)
    expect(w.find('[data-test="clone-budget"]').exists()).toBe(false)
    expect(w.find('[data-test="clone-budget-value"]').text()).toContain('512.0 MiB')
    expect(w.find('[data-test="edit-clone"]').exists()).toBe(false)
  })

  it('invites adding a read repository when the project has none', async () => {
    const view = setView()
    view.repositories = view.repositories.filter((r) => r.role === 'write')
    const { w } = await mountClones(view)
    expect(w.find('[data-test="clones-empty"]').exists()).toBe(true)
  })
})
