import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const { t, lookup, message } = vi.hoisted(() => ({
  t: (k: string, vals?: Record<string, unknown>) =>
    vals ? `${k} ${Object.values(vals).join(' ')}` : k,
  lookup: vi.fn(async (..._args: unknown[]) => ({
    items: [] as { path: string; name: string }[],
  })),
  message: { success: vi.fn(), error: vi.fn() },
}))
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    ElMessage: Object.assign(vi.fn(), message),
    ElMessageBox: { confirm: vi.fn(async () => undefined), alert: vi.fn(), prompt: vi.fn() },
  }
})
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t, locale: 'en' }),
  ElMessage: message,
  ElMessageBox: { confirm: vi.fn(async () => undefined) },
}))
vi.mock('@/integrations/fetchProvider', () => ({ integrationSettingsService: { lookup } }))

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { useProjectsStore, type ProjectRepositorySetView } from '@/stores/projects'
import ProjectRepositorySet from './ProjectRepositorySet.vue'

// The project page's repository-set section (design record 2026-11-04, §4.1).

function setView(over: Partial<ProjectRepositorySetView> = {}): ProjectRepositorySetView {
  const repositories = [
    {
      repo: 'example/docs',
      role: 'write' as const,
      anchor: true,
      clone: null,
      note: '',
      addedBy: 'admin',
      addedAt: '',
    },
  ]
  return {
    set: {
      projectId: 4,
      key: 'sampleapp',
      name: 'SampleApp',
      status: 'active',
      settings: { repoCap: 3, intake: false, repoTickets: true },
      repositories,
      lines: [{ line: 'default', label: 'Default', isDefault: true, refs: {} }],
    },
    anchor: 'example/docs',
    repositories: repositories.map((r) => ({ ...r, bound: true })),
    anchorFreeze: { held: false, runs: [] },
    ...over,
  }
}

// A stand-in that behaves like UiSelect 0.30.0 over el-select 2.14 where the entry row relies
// on it: typing filters (`filter`) and opens the list; a picked option is emitted only when it
// differs from the model value (useModel skips an unchanged one), then the list closes and the
// query clears; Enter with the list open picks the hovered option (none until ArrowDown, as
// el-select has no default-first-option here) or, with `allow-create` and no option containing the
// query, commits the query; Enter on a closed select that holds a value emits `enter`. The inner
// el-select is exposed as `elRef`, which the entry row focuses after a save and blurs on Enter.
const focus = vi.fn()
const UiSelectStub = {
  props: ['modelValue', 'options', 'disabled', 'allowCreate'],
  emits: ['update:modelValue', 'filter', 'enter'],
  setup(
    props: {
      modelValue?: unknown
      options?: { label: string; value: unknown }[]
    },
    {
      emit,
      expose,
      slots,
    }: {
      emit: (event: string, ...args: unknown[]) => void
      expose: (exposed: Record<string, unknown>) => void
      slots: { default?: () => unknown[] }
    },
  ) {
    const input = ref<HTMLInputElement | null>(null)
    let open = false
    let hover = -1
    // The real el-select takes its options from `<el-option>` children, not an `options` prop.
    // Read them from the default slot so Enter navigation commits what GitLab actually listed.
    function currentOptions(): { label: string; value: unknown }[] {
      const result: { label: string; value: unknown }[] = []
      const walk = (nodes: unknown[]): void => {
        for (const node of nodes) {
          if (!node || typeof node !== 'object') continue
          if (Array.isArray(node)) {
            walk(node)
            continue
          }
          const n = node as {
            type?: unknown
            props?: Record<string, unknown>
            children?: unknown[]
          }
          if (typeof n.type === 'symbol' && Array.isArray(n.children)) {
            walk(n.children)
            continue
          }
          if (n.props && 'value' in n.props) {
            result.push({ label: String(n.props.label ?? n.props.value), value: n.props.value })
          }
        }
      }
      walk(slots.default?.() ?? [])
      return result.length ? result : (props.options ?? [])
    }
    function close(): void {
      if (input.value) input.value.value = ''
      open = false
      hover = -1
    }
    function commit(value: unknown): void {
      if (value !== props.modelValue) emit('update:modelValue', value)
      close()
    }
    function onInput(e: Event): void {
      open = true
      hover = -1
      emit('filter', (e.target as HTMLInputElement).value)
    }
    function onKeydown(e: KeyboardEvent): void {
      const options = currentOptions()
      if (e.key === 'ArrowDown') {
        open = true
        hover = Math.min(hover + 1, options.length - 1)
        return
      }
      if (e.key !== 'Enter') return
      // The component reads Enter first (capture) and decides the typed path itself. The picker
      // only commits a hovered option after ArrowDown; it never commits free text on its own.
      if (open && hover >= 0) commit(options[hover].value)
      else if (!open && props.modelValue) emit('enter')
    }
    expose({ elRef: { focus, blur: close } })
    return { input, onInput, onKeydown, commit }
  },
  template: `<span :disabled="disabled">
      <select :value="modelValue" :disabled="disabled" @change="$emit('update:modelValue', Number($event.target.value))">
        <option v-for="o in options" :key="String(o.value)" :value="o.value" @click="commit(o.value)">{{ o.label }}</option>
        <slot />
      </select>
      <input ref="input" class="el-select__input" :disabled="disabled" @input="onInput" @keydown="onKeydown" />
    </span>`,
}

const stubs = {
  ElOption: {
    props: ['label', 'value', 'disabled'],
    template: '<option :value="value" :disabled="disabled">{{ label ?? value }}</option>',
  },
  ElSelect: UiSelectStub,
  ElRadio: {
    props: ['modelValue', 'options'],
    emits: ['update:modelValue'],
    template:
      '<span><input v-for="o in options" :key="o.value" type="radio" :value="o.value" :checked="modelValue === o.value" @change="$emit(\'update:modelValue\', o.value)" /></span>',
  },
  ElSwitch: {
    props: ['modelValue', 'disabled'],
    emits: ['update:modelValue'],
    template:
      '<input type="checkbox" :checked="modelValue" :disabled="disabled" @change="$emit(\'update:modelValue\', $event.target.checked)" />',
  },
  ElAlert: {
    props: ['title'],
    template: '<div class="alert">{{ title }}<slot /></div>',
  },
  RouterLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
  ElButton: {
    props: ['disabled', 'loading', 'color', 'link'],
    emits: ['click'],
    template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
  },
  ElDialog: {
    props: ['modelValue'],
    template: '<div v-if="modelValue" class="dialog"><slot name="header" /><slot /></div>',
  },
  ElInput: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<span><input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" /></span>',
  },
  ElCheckbox: {
    props: ['modelValue', 'label'],
    emits: ['update:modelValue'],
    template:
      '<label><input type="checkbox" :checked="modelValue" @change="$emit(\'update:modelValue\', $event.target.checked)" />{{ label }}</label>',
  },
  // Rows with their template cells, so the grouped repository lists can be read row by row.
  WorkTable: {
    props: ['data', 'columns'],
    template:
      '<div class="list"><slot v-if="!data || data.length === 0" name="empty" /><div v-for="row in data" :key="row.repo" class="list-row" :data-repo="row.repo"><template v-for="c in columns" :key="c.prop"><slot v-if="c.template" :name="c.template" :row="row" /></template></div></div>',
  },
}

const reply = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  text: async () => JSON.stringify(body),
})

async function mountSet(view: ProjectRepositorySetView, isAdmin = true) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => reply(view))
  globalThis.fetch = fetchMock as unknown as typeof fetch
  const w = mount(ProjectRepositorySet, {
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
  focus.mockReset()
  lookup.mockReset()
  lookup.mockImplementation(async () => ({ items: [] }))
})

// Addendum 2026-11-05 "entering many repositories", E1 and E2: an entry row above the table, where
// picking a repository (Enter or click) saves it, the picker clears and keeps the focus, and the
// write/read choice stays for the next one.
describe('ProjectRepositorySet entry row', () => {
  type Mounted = Awaited<ReturnType<typeof mountSet>>

  const entry = (w: Mounted['w']) => w.findComponent('[data-test="repo-entry"]') as VueWrapper
  const entryValue = (w: Mounted['w']) => (entry(w).props() as { modelValue?: unknown }).modelValue

  const entryInput = (w: Mounted['w']) => w.get('[data-test="repo-entry"] input')

  async function type(w: Mounted['w'], text: string): Promise<void> {
    await entryInput(w).setValue(text)
    await flushPromises()
  }

  async function press(w: Mounted['w'], key: string): Promise<void> {
    await entryInput(w).trigger('keydown', { key })
    await flushPromises()
  }

  // A listed repository is clicked; any other is typed and committed with Enter.
  async function pick(w: Mounted['w'], repo: string): Promise<void> {
    const option = w
      .findAll('[data-test="repo-entry"] option')
      .find((o) => o.attributes('value') === repo)
    if (option) await option.trigger('click')
    else {
      await type(w, repo)
      await press(w, 'Enter')
    }
    await flushPromises()
  }

  // GitLab's search answers these paths for every query.
  function gitlabLists(...paths: string[]): void {
    lookup.mockImplementation(async () => ({
      items: paths.map((path) => ({ path, name: path.split('/').pop() ?? path })),
    }))
  }

  // A write that answers only when released, to see what the row does meanwhile.
  function holdNextWrite(fetchMock: Mounted['fetchMock'], body: unknown, status = 200) {
    let release: () => void = () => {}
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(reply(body, status))
        }) as never,
    )
    return () => release()
  }

  async function chooseRole(w: Mounted['w'], role: 'write' | 'read'): Promise<void> {
    await w.find(`[data-test="repo-entry-role"] input[value="${role}"]`).setValue(true)
  }

  const writes = (fetchMock: Mounted['fetchMock']) =>
    fetchMock.mock.calls
      .filter(([url]) => url === '/api/projects/4/repository-set/repositories')
      .map(([, init]) => JSON.parse(String(init?.body)))

  it('saves a picked repository at once, without anchor or note', async () => {
    const { w, fetchMock } = await mountSet(setView())
    await pick(w, 'bitbucket/PSA/person')
    expect(writes(fetchMock)).toEqual([
      { repo: 'bitbucket/PSA/person', role: 'write', anchor: false, note: '' },
    ])
    expect(message.success).toHaveBeenCalledWith('projects.set.repoSaved')
  })

  it('clears the picker and gives it the focus back for the next repository', async () => {
    const { w } = await mountSet(setView())
    await pick(w, 'bitbucket/PSA/person')
    expect(entryValue(w)).toBe('')
    expect(focus).toHaveBeenCalled()
  })

  it('keeps the chosen role for every following repository', async () => {
    const { w, fetchMock } = await mountSet(setView())
    await chooseRole(w, 'read')
    await pick(w, 'bitbucket/PSA/person')
    await pick(w, 'bitbucket/PSA/article')
    expect(writes(fetchMock).map((b) => [b.repo, b.role])).toEqual([
      ['bitbucket/PSA/person', 'read'],
      ['bitbucket/PSA/article', 'read'],
    ])
    expect(
      (w.find('[data-test="repo-entry-role"] input[value="read"]').element as HTMLInputElement)
        .checked,
    ).toBe(true)
  })

  it('keeps the text and the role and says why beside the row when the server refuses', async () => {
    const { w, fetchMock } = await mountSet(setView())
    await chooseRole(w, 'read')
    fetchMock.mockImplementationOnce(async () =>
      reply({ errors: [{ field: 'repo', reason: 'no active binding' }] }, 400),
    )
    await pick(w, 'bitbucket/PSA/person')
    expect(entryValue(w)).toBe('bitbucket/PSA/person')
    expect(w.find('[data-test="repo-entry-refusal"]').text()).toContain('no active binding')
    expect(
      (w.find('[data-test="repo-entry-role"] input[value="read"]').element as HTMLInputElement)
        .checked,
    ).toBe(true)
  })

  it('drops the last refusal once the next repository is saved', async () => {
    const { w, fetchMock } = await mountSet(setView())
    fetchMock.mockImplementationOnce(async () =>
      reply({ errors: [{ field: 'repo', reason: 'no active binding' }] }, 400),
    )
    await pick(w, 'bitbucket/PSA/person')
    await pick(w, 'bitbucket/PSA/article')
    expect(w.find('[data-test="repo-entry-refusal"]').exists()).toBe(false)
  })

  // Design record §6.4: adding a read repository is the decision that its content reaches the model
  // provider, so the entry row says so while it adds with that role.
  it('says what a read repository means beside the role while read is chosen', async () => {
    const { w } = await mountSet(setView())
    expect(w.find('[data-test="repo-entry-read-hint"]').exists()).toBe(false)
    await chooseRole(w, 'read')
    expect(w.get('[data-test="repo-entry-read-hint"]').text()).toBe('projects.set.readHint')
    await chooseRole(w, 'write')
    expect(w.find('[data-test="repo-entry-read-hint"]').exists()).toBe(false)
  })

  it('ignores a blank pick', async () => {
    const { w, fetchMock } = await mountSet(setView())
    await pick(w, '   ')
    expect(writes(fetchMock)).toEqual([])
  })

  // E1: typing a path and pressing Enter saves it, also when GitLab lists it (el-select alone
  // would wait for ArrowDown) and when no option names it (free text).
  it('saves a typed path on Enter that no option names', async () => {
    const { w, fetchMock } = await mountSet(setView())
    await type(w, 'bitbucket/PSA/new-service')
    await press(w, 'Enter')
    expect(writes(fetchMock)).toEqual([
      { repo: 'bitbucket/PSA/new-service', role: 'write', anchor: false, note: '' },
    ])
  })

  it('saves a typed path on Enter that GitLab lists, in its listed spelling', async () => {
    gitlabLists('bitbucket/PSA/person', 'bitbucket/PSA/person-client')
    const { w, fetchMock } = await mountSet(setView())
    await type(w, 'BITBUCKET/psa/person')
    await press(w, 'Enter')
    expect(writes(fetchMock).map((b) => b.repo)).toEqual(['bitbucket/PSA/person'])
    expect(entryValue(w)).toBe('')
  })

  it('leaves a partial query on Enter to the list, where ArrowDown picks', async () => {
    gitlabLists('bitbucket/PSA/person', 'bitbucket/PSA/person-client')
    const { w, fetchMock } = await mountSet(setView())
    await type(w, 'PSA/pers')
    await press(w, 'Enter')
    expect(writes(fetchMock)).toEqual([])
    await press(w, 'ArrowDown')
    await press(w, 'Enter')
    expect(writes(fetchMock).map((b) => b.repo)).toEqual(['bitbucket/PSA/person'])
  })

  // E1: a partial query that only one listed repository contains names that repository, so Enter
  // saves it without ArrowDown (seen in the browser: "mytest" waited although one hit was listed).
  it('saves the one listed repository a partial query names on Enter', async () => {
    gitlabLists('maltehenrik.moog/mytest')
    const { w, fetchMock } = await mountSet(setView())
    await type(w, 'mytest')
    await press(w, 'Enter')
    expect(writes(fetchMock).map((b) => b.repo)).toEqual(['maltehenrik.moog/mytest'])
    expect(entryValue(w)).toBe('')
  })

  it('leaves a partial query on Enter to the list while GitLab has not answered it yet', async () => {
    lookup.mockImplementation(async (...args: unknown[]) =>
      args[1] === 'mytest'
        ? new Promise(() => {})
        : { items: [{ path: 'maltehenrik.moog/mytest', name: 'mytest' }] },
    )
    const { w, fetchMock } = await mountSet(setView())
    await type(w, 'mytest')
    await press(w, 'Enter')
    expect(writes(fetchMock)).toEqual([])
  })

  // E1/E2: the refused path stays in the picker, where picking it again changes nothing
  // (UiSelect emits no unchanged value); Enter saves it again, with the role chosen since.
  it('saves the refused path again on Enter, with the role switched after the refusal', async () => {
    const { w, fetchMock } = await mountSet(setView())
    fetchMock.mockImplementationOnce(async () =>
      reply({ errors: [{ field: 'repo', reason: 'no active binding' }] }, 400),
    )
    await pick(w, 'bitbucket/PSA/person')
    expect(entryValue(w)).toBe('bitbucket/PSA/person')
    await chooseRole(w, 'read')
    await press(w, 'Enter')
    expect(writes(fetchMock).map((b) => [b.repo, b.role])).toEqual([
      ['bitbucket/PSA/person', 'write'],
      ['bitbucket/PSA/person', 'read'],
    ])
    expect(w.find('[data-test="repo-entry-refusal"]').exists()).toBe(false)
    expect(entryValue(w)).toBe('')
  })

  it("saves the kept path again on UiSelect's enter", async () => {
    const { w, fetchMock } = await mountSet(setView())
    fetchMock.mockImplementationOnce(async () =>
      reply({ errors: [{ field: 'repo', reason: 'no active binding' }] }, 400),
    )
    await pick(w, 'bitbucket/PSA/person')
    await chooseRole(w, 'read')
    entry(w).vm.$emit('enter')
    await flushPromises()
    expect(writes(fetchMock).map((b) => [b.repo, b.role])).toEqual([
      ['bitbucket/PSA/person', 'write'],
      ['bitbucket/PSA/person', 'read'],
    ])
  })

  // One save at a time, in the order picked, each with the role it was picked with; a refusal
  // names its repository and is not cleared by a save that was picked before it was shown.
  it('saves one repository after the other, each with the role it was picked with', async () => {
    const { w, fetchMock } = await mountSet(setView())
    const releaseFirst = holdNextWrite(
      fetchMock,
      {
        errors: [{ field: 'repo', reason: 'no active binding' }],
      },
      400,
    )
    await pick(w, 'bitbucket/PSA/person')
    await chooseRole(w, 'read')
    await pick(w, 'bitbucket/PSA/article')
    expect(writes(fetchMock).map((b) => b.repo)).toEqual(['bitbucket/PSA/person'])
    releaseFirst()
    await flushPromises()
    expect(writes(fetchMock).map((b) => [b.repo, b.role])).toEqual([
      ['bitbucket/PSA/person', 'write'],
      ['bitbucket/PSA/article', 'read'],
    ])
    const refusal = w.get('[data-test="repo-entry-refusal"]').text()
    expect(refusal).toContain('bitbucket/PSA/person')
    expect(refusal).toContain('no active binding')
    // The next repository picked after the refusal was shown drops it.
    await pick(w, 'bitbucket/PSA/invoice')
    expect(w.find('[data-test="repo-entry-refusal"]').exists()).toBe(false)
  })

  it('does not save a repository twice while it waits for its turn', async () => {
    const { w, fetchMock } = await mountSet(setView())
    const releaseFirst = holdNextWrite(fetchMock, setView())
    await pick(w, 'bitbucket/PSA/person')
    await pick(w, 'bitbucket/PSA/article')
    await press(w, 'Enter')
    releaseFirst()
    await flushPromises()
    expect(writes(fetchMock).map((b) => b.repo)).toEqual([
      'bitbucket/PSA/person',
      'bitbucket/PSA/article',
    ])
  })

  // E2: the page holds the role per project (the component is mounted per project and only on
  // its tab), so the row takes it from the page and reports every change back.
  it('takes the role the page holds and reports a change back', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => reply(setView()))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const w = mount(ProjectRepositorySet, {
      props: { projectId: 4, isAdmin: true, entryRole: 'read' },
      global: { stubs },
    })
    await flushPromises()
    expect(
      (w.find('[data-test="repo-entry-role"] input[value="read"]').element as HTMLInputElement)
        .checked,
    ).toBe(true)
    await pick(w, 'bitbucket/PSA/person')
    expect(writes(fetchMock).map((b) => b.role)).toEqual(['read'])
    await chooseRole(w, 'write')
    expect(w.emitted('update:entryRole')).toEqual([['write']])
  })
})

// Addendum 2026-11-05 "entering many repositories", E5: the repositories are grouped by namespace
// (the path without its last segment), groups and the repositories inside them sorted by name
// regardless of case; the anchor is marked on its row.
describe('ProjectRepositorySet repository groups', () => {
  const member = (
    repo: string,
    over: Partial<{ role: 'write' | 'read'; anchor: boolean }> = {},
  ) => ({
    repo,
    role: over.role ?? ('write' as const),
    anchor: over.anchor ?? false,
    clone: null,
    note: '',
    addedBy: 'admin',
    addedAt: '',
  })

  function groupedView(): ProjectRepositorySetView {
    const repositories = [
      member('example/docs', { anchor: true }),
      member('bitbucket/PSA/subscription-service'),
      member('standalone', { role: 'read' }),
      member('bitbucket/PSA/person'),
      member('bitbucket/psa/Article', { role: 'read' }),
    ]
    return setView({
      set: { ...setView().set, repositories },
      anchor: 'example/docs',
      repositories: repositories.map((r) => ({ ...r, bound: r.role === 'write' })),
    })
  }

  const groups = (w: VueWrapper) =>
    w.findAll('[data-test="repo-group"]').map((g) => ({
      name: g.get('[data-test="repo-group-name"]').text(),
      count: g.get('[data-test="repo-group-count"]').text(),
      rows: g.findAll('.list-row').map((r) => r.attributes('data-repo')),
    }))

  it('shows one group per namespace, in order, each with its repositories in order', async () => {
    const { w } = await mountSet(groupedView())
    expect(groups(w)).toEqual([
      {
        name: 'projects.set.noNamespace',
        count: 'projects.set.groupCount 1',
        rows: ['standalone'],
      },
      {
        name: 'bitbucket/psa',
        count: 'projects.set.groupCount 3',
        rows: [
          'bitbucket/psa/Article',
          'bitbucket/PSA/person',
          'bitbucket/PSA/subscription-service',
        ],
      },
      { name: 'example', count: 'projects.set.groupCount 1', rows: ['example/docs'] },
    ])
  })

  it('names each row by its last segment under the group, and marks the anchor on its row', async () => {
    const { w } = await mountSet(groupedView())
    const docs = w.get('.list-row[data-repo="example/docs"]')
    expect(docs.get('[data-test="repo-name"]').text()).toBe('docs')
    expect(docs.find('[data-test="anchor-tag"]').exists()).toBe(true)
    expect(w.findAll('[data-test="anchor-tag"]')).toHaveLength(1)
    expect(
      w.get('.list-row[data-repo="bitbucket/PSA/person"] [data-test="repo-name"]').text(),
    ).toBe('person')
  })

  it("acts on the row's own repository from inside its group", async () => {
    const { w, fetchMock } = await mountSet(groupedView())
    const posted = (path: string) =>
      fetchMock.mock.calls
        .filter(([url]) => url === `/api/projects/4/repository-set/repositories${path}`)
        .map(([, init]) => JSON.parse(String(init?.body)))
    await w
      .get('.list-row[data-repo="bitbucket/PSA/person"] [data-test="make-anchor"]')
      .trigger('click')
    await flushPromises()
    expect(posted('')).toEqual([
      { repo: 'bitbucket/PSA/person', role: 'write', anchor: true, note: '' },
    ])
    await w.get('.list-row[data-repo="standalone"] [data-test="detach"]').trigger('click')
    await flushPromises()
    expect(posted('/detach')).toEqual([{ repo: 'standalone' }])
    // A read repository cannot be the anchor, and the anchor is not offered again.
    expect(w.find('.list-row[data-repo="standalone"] [data-test="make-anchor"]').exists()).toBe(
      false,
    )
    expect(w.find('.list-row[data-repo="example/docs"] [data-test="make-anchor"]').exists()).toBe(
      false,
    )
  })

  it('keeps the entry row above the groups', async () => {
    const { w } = await mountSet(groupedView())
    const html = w.html()
    expect(html.indexOf('data-test="repo-entry"')).toBeGreaterThan(-1)
    expect(html.indexOf('data-test="repo-entry"')).toBeLessThan(
      html.indexOf('data-test="repo-group"'),
    )
  })

  it('says the set is empty instead of showing groups', async () => {
    const view = setView({
      set: { ...setView().set, repositories: [] },
      anchor: null,
      repositories: [],
    })
    const { w } = await mountSet(view)
    expect(w.find('[data-test="repo-group"]').exists()).toBe(false)
    expect(w.find('[data-test="repo-empty"]').exists()).toBe(true)
  })

  // Addendum 2026-11-05, E6: every repository of a namespace at once, chosen from a group header or
  // typed, confirmed with the list of what will be added, added with the entry row's role.
  describe('adding a whole namespace', () => {
    const listing = (namespace: string, over: Record<string, unknown> = {}) => ({
      namespace,
      subgroups: false,
      listing: 'ok',
      truncated: false,
      projects: [
        { path: 'bitbucket/PSA/billing', member: null },
        { path: 'bitbucket/psa/Article', member: 'read' },
        { path: 'bitbucket/PSA/invoice', member: null },
        { path: 'bitbucket/PSA/person', member: 'write' },
      ],
      ...over,
    })

    async function mountBulk(
      answer: (url: string, init?: RequestInit) => unknown = (url) =>
        url.includes('/namespace-projects') ? listing('bitbucket/psa') : groupedView(),
    ) {
      const mounted = await mountSet(groupedView())
      mounted.fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
        reply(answer(url, init)),
      )
      return mounted
    }

    const listCalls = (fetchMock: { mock: { calls: unknown[][] } }) =>
      fetchMock.mock.calls
        .map((c) => String(c[0]))
        .filter((url) => url.includes('/namespace-projects'))
    const bulkBodies = (fetchMock: { mock: { calls: unknown[][] } }) =>
      fetchMock.mock.calls
        .filter((c) => c[0] === '/api/projects/4/repository-set/repositories/bulk')
        .map((c) => JSON.parse(String((c[1] as RequestInit).body)))
    const candidates = (w: VueWrapper) =>
      w.findAll('[data-test="bulk-candidates"] li').map((li) => li.text())

    async function addAllOf(w: VueWrapper, namespace: string): Promise<void> {
      const group = w
        .findAll('[data-test="repo-group"]')
        .find((g) => g.get('[data-test="repo-group-name"]').text() === namespace)!
      await group.get('[data-test="repo-group-add-all"]').trigger('click')
      await flushPromises()
    }

    it('offers the action on every namespace group, and not on the group without one', async () => {
      const { w } = await mountSet(groupedView())
      const offered = w
        .findAll('[data-test="repo-group"]')
        .map((g) => g.find('[data-test="repo-group-add-all"]').exists())
      expect(offered).toEqual([false, true, true])
    })

    it("lists the namespace's direct projects and confirms with the ones not in the set", async () => {
      const { w, fetchMock } = await mountBulk()
      await addAllOf(w, 'bitbucket/psa')
      expect(listCalls(fetchMock)).toEqual([
        '/api/projects/4/repository-set/namespace-projects?namespace=bitbucket%2Fpsa',
      ])
      expect(candidates(w)).toEqual(['bitbucket/PSA/billing', 'bitbucket/PSA/invoice'])
      const confirm = w.get('[data-test="bulk-confirm-text"]').text()
      expect(confirm).toContain('2')
      expect(confirm).toContain('projects.set.roleWrite')
      expect(w.get('[data-test="bulk-members"]').text()).toContain('2')
      expect(w.find('[data-test="bulk-read-hint"]').exists()).toBe(false)
      expect(bulkBodies(fetchMock)).toEqual([])
    })

    it('adds them with the role of the entry row and shows each outcome', async () => {
      const { w, fetchMock } = await mountBulk((url) => {
        if (url.includes('/namespace-projects')) return listing('bitbucket/psa')
        if (url.endsWith('/repositories/bulk')) {
          return {
            results: [
              { repo: 'bitbucket/PSA/billing', role: 'read', outcome: 'added' },
              {
                repo: 'bitbucket/PSA/invoice',
                role: 'read',
                outcome: 'refused',
                errors: [{ field: 'repo', reason: 'no access' }],
              },
            ],
            view: groupedView(),
          }
        }
        return groupedView()
      })
      await w.find('[data-test="repo-entry-role"] input[value="read"]').setValue(true)
      await addAllOf(w, 'bitbucket/psa')
      expect(w.get('[data-test="bulk-confirm-text"]').text()).toContain('projects.set.roleRead')
      // §6.4: the confirmation says what adding them read means.
      expect(w.get('[data-test="bulk-read-hint"]').text()).toBe('projects.set.readHint')
      await w.get('[data-test="bulk-confirm"]').trigger('click')
      await flushPromises()
      expect(bulkBodies(fetchMock)).toEqual([
        { repos: ['bitbucket/PSA/billing', 'bitbucket/PSA/invoice'], role: 'read' },
      ])
      const outcome = (repo: string) => w.get(`[data-test="bulk-results"] [data-repo="${repo}"]`)
      expect(outcome('bitbucket/PSA/billing').text()).toContain('projects.set.bulkOutcome.added')
      expect(outcome('bitbucket/PSA/invoice').text()).toContain('projects.set.bulkOutcome.refused')
      expect(outcome('bitbucket/PSA/invoice').text()).toContain('no access')
      // The role of the entry row is not reset by the bulk add.
      expect(
        (w.find('[data-test="repo-entry-role"] input[value="read"]').element as HTMLInputElement)
          .checked,
      ).toBe(true)
    })

    it('takes a typed namespace that is not in the set, with its subgroups when asked', async () => {
      const { w, fetchMock } = await mountBulk((url) =>
        url.includes('/namespace-projects')
          ? listing('jane.doe', {
              projects: [{ path: 'jane.doe/web', member: null }],
            })
          : groupedView(),
      )
      await w.get('[data-test="repo-entry-namespace"]').trigger('click')
      await flushPromises()
      expect(listCalls(fetchMock)).toEqual([])
      // The switch lists nothing while no namespace is typed.
      await w.get('[data-test="bulk-subgroups"] input').setValue(true)
      await flushPromises()
      expect(listCalls(fetchMock)).toEqual([])
      await w.get('[data-test="bulk-namespace"] input').setValue('jane.doe')
      await w.get('[data-test="bulk-list"]').trigger('click')
      await flushPromises()
      expect(listCalls(fetchMock)).toEqual([
        '/api/projects/4/repository-set/namespace-projects?namespace=jane.doe&subgroups=true',
      ])
      expect(candidates(w)).toEqual(['jane.doe/web'])
    })

    it('says why GitLab could not list the namespace, and offers nothing to add', async () => {
      const { w } = await mountBulk((url) =>
        url.includes('/namespace-projects')
          ? listing('ghost', { listing: 'not-found', projects: [] })
          : groupedView(),
      )
      await addAllOf(w, 'example')
      expect(w.get('[data-test="bulk-listing-failed"]').text()).toContain('not-found')
      expect(w.find('[data-test="bulk-confirm"]').exists()).toBe(false)
    })

    it('says when every project of the namespace is in the set already', async () => {
      const { w } = await mountBulk((url) =>
        url.includes('/namespace-projects')
          ? listing('example', { projects: [{ path: 'example/docs', member: 'write' }] })
          : groupedView(),
      )
      await addAllOf(w, 'example')
      expect(w.find('[data-test="bulk-nothing"]').exists()).toBe(true)
      expect(w.find('[data-test="bulk-confirm"]').exists()).toBe(false)
    })

    // A request that answers only when released, to see the dialog meanwhile and after.
    function held<T>(body: T, status = 200) {
      let release: () => void = () => {}
      const answer = new Promise((resolve) => {
        release = () => resolve(reply(body, status))
      })
      return { answer, release: () => release() }
    }

    // A stand-in renders a false `disabled` as the attribute value "false".
    const disabled = (w: VueWrapper, test: string) => {
      const value = w.get(`[data-test="${test}"]`).attributes('disabled')
      return value !== undefined && value !== 'false'
    }

    it('lists the namespace again with its subgroups when the switch is turned', async () => {
      const { w, fetchMock } = await mountBulk()
      await addAllOf(w, 'bitbucket/psa')
      await w.get('[data-test="bulk-subgroups"] input').setValue(true)
      await flushPromises()
      expect(listCalls(fetchMock)).toEqual([
        '/api/projects/4/repository-set/namespace-projects?namespace=bitbucket%2Fpsa',
        '/api/projects/4/repository-set/namespace-projects?namespace=bitbucket%2Fpsa&subgroups=true',
      ])
    })

    it('lists a typed namespace on Enter', async () => {
      const { w, fetchMock } = await mountBulk()
      await w.get('[data-test="repo-entry-namespace"]').trigger('click')
      await w.get('[data-test="bulk-namespace"] input').setValue('bitbucket/psa')
      await w.get('[data-test="bulk-namespace"] input').trigger('keydown', { key: 'Enter' })
      await flushPromises()
      expect(listCalls(fetchMock)).toEqual([
        '/api/projects/4/repository-set/namespace-projects?namespace=bitbucket%2Fpsa',
      ])
      expect(candidates(w)).toEqual(['bitbucket/PSA/billing', 'bitbucket/PSA/invoice'])
    })

    it('drops a shown listing once the namespace is edited', async () => {
      const { w } = await mountBulk()
      await addAllOf(w, 'bitbucket/psa')
      expect(w.find('[data-test="bulk-confirm"]').exists()).toBe(true)
      await w.get('[data-test="bulk-namespace"] input').setValue('bitbucket/ps')
      expect(w.find('[data-test="bulk-confirm"]').exists()).toBe(false)
    })

    it('holds the namespace and the switch while it lists, adds, and once it has added', async () => {
      const { w, fetchMock } = await mountSet(groupedView())
      const listing1 = held(listing('bitbucket/psa'))
      const added = held({
        results: [{ repo: 'bitbucket/PSA/billing', role: 'write', outcome: 'added' }],
        view: groupedView(),
      })
      fetchMock.mockImplementation((async (url: string) =>
        url.includes('/namespace-projects')
          ? listing1.answer
          : url.endsWith('/repositories/bulk')
            ? added.answer
            : reply(groupedView())) as never)
      await addAllOf(w, 'bitbucket/psa')
      expect(disabled(w, 'bulk-namespace')).toBe(true)
      expect(disabled(w, 'bulk-subgroups')).toBe(true)
      listing1.release()
      await flushPromises()
      expect(disabled(w, 'bulk-namespace')).toBe(false)
      expect(disabled(w, 'bulk-subgroups')).toBe(false)
      await w.get('[data-test="bulk-confirm"]').trigger('click')
      await flushPromises()
      expect(disabled(w, 'bulk-namespace')).toBe(true)
      expect(disabled(w, 'bulk-subgroups')).toBe(true)
      added.release()
      await flushPromises()
      expect(w.find('[data-test="bulk-results"]').exists()).toBe(true)
      expect(disabled(w, 'bulk-namespace')).toBe(true)
      expect(disabled(w, 'bulk-subgroups')).toBe(true)
    })

    it('says GitLab cut the listing short', async () => {
      const { w } = await mountBulk((url) =>
        url.includes('/namespace-projects')
          ? listing('bitbucket/psa', { truncated: true })
          : groupedView(),
      )
      await addAllOf(w, 'bitbucket/psa')
      expect(w.get('[data-test="bulk-truncated"]').text()).toBe('projects.set.bulkTruncated')
      expect(w.find('[data-test="bulk-confirm"]').exists()).toBe(true)
    })

    it('says why the namespace could not be listed when the read fails', async () => {
      const { w, fetchMock } = await mountSet(groupedView())
      fetchMock.mockImplementation(async (url: string) =>
        url.includes('/namespace-projects')
          ? reply({ message: 'namespace: not a path' }, 400)
          : reply(groupedView()),
      )
      await addAllOf(w, 'bitbucket/psa')
      expect(w.get('[data-test="bulk-list-error"]').text()).toContain('namespace: not a path')
      expect(w.find('[data-test="bulk-confirm"]').exists()).toBe(false)
    })

    it('adds nothing past 300 repositories and says so', async () => {
      const many = Array.from({ length: 301 }, (_, i) => ({
        path: `bitbucket/PSA/s${i}`,
        member: null,
      }))
      const { w, fetchMock } = await mountBulk((url) =>
        url.includes('/namespace-projects')
          ? listing('bitbucket/psa', { projects: many })
          : groupedView(),
      )
      await addAllOf(w, 'bitbucket/psa')
      expect(w.get('[data-test="bulk-too-many"]').text()).toContain('300 301')
      expect(disabled(w, 'bulk-confirm')).toBe(true)
      await w.get('[data-test="bulk-confirm"]').trigger('click')
      await flushPromises()
      expect(bulkBodies(fetchMock)).toEqual([])
    })

    it('shows a refused add beside the confirmation and keeps the list', async () => {
      const { w, fetchMock } = await mountSet(groupedView())
      fetchMock.mockImplementation(async (url: string) =>
        url.includes('/namespace-projects')
          ? reply(listing('bitbucket/psa'))
          : url.endsWith('/repositories/bulk')
            ? reply(
                { message: 'project: gone', errors: [{ field: 'project', reason: 'gone' }] },
                404,
              )
            : reply(groupedView()),
      )
      await addAllOf(w, 'bitbucket/psa')
      await w.get('[data-test="bulk-confirm"]').trigger('click')
      await flushPromises()
      expect(w.get('[data-test="bulk-add-error"]').text()).toBe('projects.set.bulkFailed: gone')
      expect(candidates(w)).toEqual(['bitbucket/PSA/billing', 'bitbucket/PSA/invoice'])
      expect(w.find('[data-test="bulk-results"]').exists()).toBe(false)
    })

    it('shows only the listing of the namespace opened last', async () => {
      const { w, fetchMock } = await mountSet(groupedView())
      const first = held(listing('bitbucket/psa'))
      fetchMock.mockImplementation((async (url: string) =>
        url.includes('namespace=bitbucket%2Fpsa')
          ? first.answer
          : url.includes('/namespace-projects')
            ? reply(listing('example', { projects: [{ path: 'example/api', member: null }] }))
            : reply(groupedView())) as never)
      await addAllOf(w, 'bitbucket/psa')
      await addAllOf(w, 'example')
      expect(candidates(w)).toEqual(['example/api'])
      first.release()
      await flushPromises()
      expect(candidates(w)).toEqual(['example/api'])
      expect(w.get('[data-test="bulk-confirm-text"]').text()).toContain('example')
    })

    it('does not fill a dialog opened anew with the outcome of an earlier add', async () => {
      const { w, fetchMock } = await mountSet(groupedView())
      const added = held({
        results: [{ repo: 'bitbucket/PSA/billing', role: 'write', outcome: 'added' }],
        view: groupedView(),
      })
      fetchMock.mockImplementation((async (url: string) =>
        url.endsWith('/repositories/bulk')
          ? added.answer
          : url.includes('/namespace-projects')
            ? reply(listing('bitbucket/psa'))
            : reply(groupedView())) as never)
      await addAllOf(w, 'bitbucket/psa')
      await w.get('[data-test="bulk-confirm"]').trigger('click')
      await addAllOf(w, 'bitbucket/psa')
      added.release()
      await flushPromises()
      expect(w.find('[data-test="bulk-results"]').exists()).toBe(false)
      expect(w.find('[data-test="bulk-confirm"]').exists()).toBe(true)
    })

    it('offers neither action to a member who is no admin', async () => {
      const { w } = await mountSet(groupedView(), false)
      expect(w.find('[data-test="repo-group-add-all"]').exists()).toBe(false)
      expect(w.find('[data-test="repo-entry-namespace"]').exists()).toBe(false)
    })
  })

  // Addendum 2026-11-05, E6: the dependants of one repository, read from the stored artifact index,
  // listed with why (the coordinate), confirmed and added with the entry row's role.
  describe('adding the dependants of a repository', () => {
    const edge = (consumer: string, provider: string, coordinate: string) => ({
      consumer,
      provider,
      kind: 'dependency',
      evidence: [{ path: 'pom.xml', section: 'dependencies', coordinate }],
    })
    const dependants = (transitive: boolean) => ({
      repo: 'bitbucket/PSA/person',
      transitive,
      indexedSha: 'abc',
      indexedAt: '2026-11-05T00:00:00.000Z',
      headCheck: 'current',
      truncated: false,
      dependants: [
        {
          project: 'bitbucket/PSA/billing',
          depth: 1,
          via: 'bitbucket/PSA/person',
          member: null,
          edges: [
            edge('bitbucket/PSA/billing', 'bitbucket/PSA/person', 'de.example:person-client'),
          ],
        },
        {
          project: 'example/docs',
          depth: 1,
          via: 'bitbucket/PSA/person',
          member: 'write',
          edges: [edge('example/docs', 'bitbucket/PSA/person', 'de.example:person-client')],
        },
        ...(transitive
          ? [
              {
                project: 'web/shop',
                depth: 2,
                via: 'bitbucket/PSA/billing',
                member: null,
                edges: [edge('web/shop', 'bitbucket/PSA/billing', 'de.example:billing-api')],
              },
            ]
          : []),
      ],
    })

    async function mountDependants(
      answer: (url: string, init?: RequestInit) => { body: unknown; status?: number } = (url) => ({
        body: url.includes('/dependants')
          ? dependants(url.includes('transitive=true'))
          : groupedView(),
      }),
    ) {
      const mounted = await mountSet(groupedView())
      mounted.fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        const out = answer(url, init)
        return reply(out.body, out.status)
      })
      return mounted
    }

    const reads = (fetchMock: { mock: { calls: unknown[][] } }) =>
      fetchMock.mock.calls.map((c) => String(c[0])).filter((url) => url.includes('/dependants'))
    const bulkBodies = (fetchMock: { mock: { calls: unknown[][] } }) =>
      fetchMock.mock.calls
        .filter((c) => c[0] === '/api/projects/4/repository-set/repositories/bulk')
        .map((c) => JSON.parse(String((c[1] as RequestInit).body)))
    const candidates = (w: VueWrapper) =>
      w.findAll('[data-test="bulk-candidates"] li').map((li) => li.attributes('data-repo'))

    async function openFor(w: VueWrapper, repo: string): Promise<void> {
      await w.get(`.list-row[data-repo="${repo}"] [data-test="add-dependants"]`).trigger('click')
      await flushPromises()
    }

    it('offers the action on every row to an admin, and to nobody else', async () => {
      const { w } = await mountSet(groupedView())
      expect(w.findAll('[data-test="add-dependants"]')).toHaveLength(5)
      const other = await mountSet(groupedView(), false)
      expect(other.w.find('[data-test="add-dependants"]').exists()).toBe(false)
    })

    it('lists the direct dependants not in the set with the coordinate that makes each one', async () => {
      const { w, fetchMock } = await mountDependants()
      await openFor(w, 'bitbucket/PSA/person')
      expect(reads(fetchMock)).toEqual([
        '/api/projects/4/dependency-scan/dependants?repo=bitbucket%2FPSA%2Fperson',
      ])
      expect(candidates(w)).toEqual(['bitbucket/PSA/billing'])
      const why = w.get('[data-test="bulk-candidates"] li').text()
      expect(why).toContain('de.example:person-client')
      expect(why).toContain('pom.xml')
      expect(w.get('[data-test="dependants-members"]').text()).toContain('1')
      const confirm = w.get('[data-test="bulk-confirm-text"]').text()
      expect(confirm).toContain('projects.set.roleWrite')
      expect(w.find('[data-test="bulk-read-hint"]').exists()).toBe(false)
      expect(bulkBodies(fetchMock)).toEqual([])
    })

    it('asks again with the transitive switch and says through which repository each was reached', async () => {
      const { w, fetchMock } = await mountDependants()
      await openFor(w, 'bitbucket/PSA/person')
      await w.get('[data-test="dependants-transitive"] input').setValue(true)
      await flushPromises()
      expect(reads(fetchMock)).toEqual([
        '/api/projects/4/dependency-scan/dependants?repo=bitbucket%2FPSA%2Fperson',
        '/api/projects/4/dependency-scan/dependants?repo=bitbucket%2FPSA%2Fperson&transitive=true',
      ])
      expect(candidates(w)).toEqual(['bitbucket/PSA/billing', 'web/shop'])
      const shop = w.get('[data-test="bulk-candidates"] li[data-repo="web/shop"]').text()
      expect(shop).toContain('de.example:billing-api')
      expect(shop).toContain('bitbucket/PSA/billing')
    })

    it('adds them through the bulk route with the role of the entry row and shows each outcome', async () => {
      const { w, fetchMock } = await mountDependants((url) => {
        if (url.includes('/dependants')) return { body: dependants(true) }
        if (url.endsWith('/repositories/bulk')) {
          return {
            body: {
              results: [
                { repo: 'bitbucket/PSA/billing', role: 'read', outcome: 'added' },
                {
                  repo: 'web/shop',
                  role: 'read',
                  outcome: 'refused',
                  errors: [{ field: 'repo', reason: 'no access' }],
                },
              ],
              view: groupedView(),
            },
          }
        }
        return { body: groupedView() }
      })
      await w.find('[data-test="repo-entry-role"] input[value="read"]').setValue(true)
      await openFor(w, 'bitbucket/PSA/person')
      expect(w.get('[data-test="bulk-confirm-text"]').text()).toContain('projects.set.roleRead')
      // §6.4: the confirmation says what adding them read means.
      expect(w.get('[data-test="bulk-read-hint"]').text()).toBe('projects.set.readHint')
      await w.get('[data-test="bulk-confirm"]').trigger('click')
      await flushPromises()
      expect(bulkBodies(fetchMock)).toEqual([
        { repos: ['bitbucket/PSA/billing', 'web/shop'], role: 'read' },
      ])
      const outcome = (repo: string) => w.get(`[data-test="bulk-results"] [data-repo="${repo}"]`)
      expect(outcome('bitbucket/PSA/billing').text()).toContain('projects.set.bulkOutcome.added')
      expect(outcome('web/shop').text()).toContain('projects.set.bulkOutcome.refused')
      expect(outcome('web/shop').text()).toContain('no access')
    })

    it('says a scan has to run first when the index cannot answer, and offers nothing to add', async () => {
      const { w } = await mountDependants((url) =>
        url.includes('/dependants')
          ? {
              status: 409,
              body: {
                message: 'index: the index does not hold bitbucket/PSA/person; run a scan first',
                errors: [
                  {
                    field: 'index',
                    reason: 'the index does not hold bitbucket/PSA/person; run a scan first',
                  },
                ],
                scanFirst: 'not-indexed',
              },
            }
          : { body: groupedView() },
      )
      await openFor(w, 'bitbucket/PSA/person')
      const alert = w.get('[data-test="dependants-scan-first"]').text()
      expect(alert).toContain('projects.set.dependantsScanFirst')
      expect(alert).toContain('the index does not hold bitbucket/PSA/person')
      expect(w.find('[data-test="bulk-confirm"]').exists()).toBe(false)
      expect(w.find('[data-test="dependants-error"]').exists()).toBe(false)
    })

    it('adds nothing past 300 dependants and says so', async () => {
      const many = Array.from({ length: 301 }, (_, i) => ({
        project: `web/s${i}`,
        depth: 1,
        via: 'bitbucket/PSA/person',
        member: null,
        edges: [edge(`web/s${i}`, 'bitbucket/PSA/person', 'de.example:person-client')],
      }))
      const { w, fetchMock } = await mountDependants((url) =>
        url.includes('/dependants')
          ? { body: { ...dependants(false), dependants: many } }
          : { body: groupedView() },
      )
      await openFor(w, 'bitbucket/PSA/person')
      expect(w.get('[data-test="bulk-too-many"]').text()).toContain(
        'projects.set.dependantsTooMany 300 301',
      )
      await w.get('[data-test="bulk-confirm"]').trigger('click')
      await flushPromises()
      expect(bulkBodies(fetchMock)).toEqual([])
    })

    it('says when every dependant is in the set already', async () => {
      const { w } = await mountDependants((url) =>
        url.includes('/dependants')
          ? { body: { ...dependants(false), dependants: [dependants(false).dependants[1]] } }
          : { body: groupedView() },
      )
      await openFor(w, 'bitbucket/PSA/person')
      expect(w.find('[data-test="dependants-nothing"]').exists()).toBe(true)
      expect(w.find('[data-test="bulk-confirm"]').exists()).toBe(false)
    })
  })
})

describe('ProjectRepositorySet', () => {
  // The projects page swaps the open project in place; until the new set answers, the store still
  // holds the previous project's set, which must not be shown (or edited) under the new one.
  it("shows nothing of another project's set while its own is not there", async () => {
    const { w } = await mountSet(setView())
    expect(w.find('[data-test="set-key"]').exists()).toBe(true)
    useProjectsStore().repositorySet = { ...setView(), set: { ...setView().set, projectId: 7 } }
    await flushPromises()
    expect(w.find('[data-test="set-key"]').exists()).toBe(false)
  })

  // Design record 2026-11-04, §5.3: project tickets need ticket claims, and the page says so.
  it('says why tickets naming the project are skipped while ticket claims are off', async () => {
    const { w } = await mountSet({ ...setView(), ticketClaims: false })
    expect(w.find('[data-test="set-intake-claims-off"]').text()).toBe(
      'projects.set.intakeClaimsOff',
    )
  })

  it('shows the key as fixed, the cap, and what intake does', async () => {
    const { w, fetchMock } = await mountSet(setView())
    expect(fetchMock.mock.calls[0][0]).toBe('/api/projects/4/repository-set')
    expect(w.find('[data-test="set-key"]').text()).toContain('sampleapp')
    expect(w.find('[data-test="set-key"]').text()).toContain('projects.set.keyFixed')
    expect(w.find('[data-test="set-intake-note"]').text()).toBe('projects.set.intakeHint')
    expect(w.find('[data-test="set-intake-claims-off"]').exists()).toBe(false)
    const cap = w.find('[data-test="set-cap"]')
    expect(cap.findAll('option').map((o) => o.text())).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
    ])
  })

  it('saves the cap when it changes', async () => {
    const { w, fetchMock } = await mountSet(setView())
    await w.find('[data-test="set-cap"] select').setValue('5')
    await flushPromises()
    // Found by its URL: an admin's page also reads the bound repositories for the entry row.
    const [, init] = fetchMock.mock.calls.find(
      ([url]) => url === '/api/projects/4/repository-set/settings',
    )!
    expect(JSON.parse(String(init?.body))).toEqual({ repoCap: 5 })
    expect(message.success).toHaveBeenCalledWith('projects.set.settingsSaved')
  })

  it('names the lead runs that hold the anchor, each linked to its run page', async () => {
    const { w } = await mountSet(
      setView({
        anchorFreeze: {
          held: true,
          runs: [{ id: 12, ticketRef: 'T-7', repo: 'example/docs', station: 'spec' }],
        },
      }),
    )
    const freeze = w.find('[data-test="anchor-freeze"]')
    expect(freeze.text()).toContain('projects.set.anchorFrozen')
    const run = w.find('[data-test="anchor-freeze-run"]')
    expect(run.find('a').attributes('href')).toBe('/pipeline/runs/12')
    expect(run.text()).toContain('12 T-7')
  })

  it('shows no freeze while no lead run holds the anchor', async () => {
    const { w } = await mountSet(setView())
    expect(w.find('[data-test="anchor-freeze"]').exists()).toBe(false)
  })

  it('leaves the rules read-only and offers no edit for a member who is no admin', async () => {
    const { w } = await mountSet(setView(), false)
    expect(w.find('[data-test="set-cap"]').attributes('disabled')).toBeDefined()
    expect(w.find('[data-test="set-intake"]').attributes('disabled')).toBeDefined()
    expect(w.find('[data-test="repo-entry"]').exists()).toBe(false)
    expect(w.find('[data-test="add-line"]').exists()).toBe(false)
  })

  it('says why the set could not be read', async () => {
    globalThis.fetch = vi.fn(async () => reply({ message: 'boom' }, 500)) as unknown as typeof fetch
    const w = mount(ProjectRepositorySet, {
      props: { projectId: 4, isAdmin: true },
      global: { stubs },
    })
    await flushPromises()
    expect(w.find('[data-test="set-error"]').exists()).toBe(true)
  })
})
