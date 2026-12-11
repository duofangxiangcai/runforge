import { describe, expect, it, vi, beforeEach } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError } from '@/api'
import { ElMessageBox } from 'element-plus'
import { createPinia } from 'pinia'
import type { IntegrationsResponse, SettingView } from '@/integrations/contract'

vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    ElMessage: { error: vi.fn(), success: vi.fn() },
    ElMessageBox: { confirm: vi.fn() },
  }
})
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t: (k: string) => k, locale: 'en' }),
}))

const service = vi.hoisted(() => ({
  list: vi.fn(),
  save: vi.fn(),
  reset: vi.fn(),
  test: vi.fn(),
  lookup: vi.fn(),
}))
vi.mock('@/integrations/fetchProvider', () => ({ integrationSettingsService: service }))

const Slotted = { template: '<div><slot /><slot name="header" /></div>' }
const stubs = {
  ElOption: {
    props: ['label', 'value', 'disabled'],
    template: '<option :value="value" :disabled="disabled">{{ label ?? value }}</option>',
  },
  ElCard: Slotted,
  ElRadio: {
    props: ['modelValue', 'options'],
    emits: ['update:modelValue'],
    template: '<div />',
  },
  ElAlert: Slotted,
  ElTag: Slotted,
  ElSelect: {
    props: ['modelValue', 'remoteMethod', 'loading', 'multiple'],
    emits: ['update:modelValue'],
    template: '<button @click="$emit(\'update:modelValue\', undefined)">clear</button>',
  },
  ElInput: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
  ElButton: {
    props: ['disabled'],
    emits: ['click'],
    template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
  },
}

const data: IntegrationsResponse = {
  groups: [
    {
      id: 'gitlab',
      oauthRedirectUri: 'https://wb.example/api/connectors/oauth/gitlab/callback',
      features: [{ label: 'Docs source', variant: 'real' }],
      settings: [
        {
          key: 'GITLAB_BASE_URL',
          group: 'gitlab',
          label: 'Base URL',
          secret: false,
          source: 'page',
          value: 'https://gl.example',
          configured: true,
          updatedAt: '2026-10-21T08:00:00Z',
          updatedBy: 'admin',
        },
        {
          key: 'GITLAB_GROUP',
          group: 'gitlab',
          label: 'Group',
          secret: false,
          source: 'page',
          value: 'acme',
          configured: true,
        },
        {
          key: 'GITLAB_TOKEN',
          group: 'gitlab',
          label: 'Token',
          secret: true,
          source: 'environment',
          configured: true,
          boundTo: 'https://old.example',
          staleOrigin: true,
        },
        {
          key: 'WORKFLOW_GITLAB_TOKEN',
          group: 'gitlab',
          label: 'Workflow token',
          secret: true,
          source: 'unrestored',
          unrestored: 'key-missing',
          configured: false,
        },
        {
          key: 'LADDER_GITLAB_PROJECT',
          group: 'gitlab',
          label: 'Ladder project',
          secret: false,
          source: 'page',
          value: 'acme/app',
          configured: true,
        },
        {
          key: 'LADDER_GITLAB_BRANCH',
          group: 'gitlab',
          label: 'Ladder branch',
          secret: false,
          source: 'page',
          value: 'main',
          configured: true,
        },
        {
          key: 'KB_GITLAB_PROJECTS',
          group: 'gitlab',
          label: 'KB projects',
          secret: false,
          source: 'page',
          value: 'a/x,b/y',
          configured: true,
        },
      ],
    },
    { id: 'erpnext', oauthRedirectUri: '', features: [], settings: [] },
  ],
}

const text = (key: string, value: string, extra: Partial<SettingView> = {}): SettingView => ({
  key,
  group: 'gitlab',
  label: key,
  secret: false,
  source: 'page',
  value,
  configured: true,
  ...extra,
})

// The fixture with more GitLab rows.
function withRows(...rows: SettingView[]): IntegrationsResponse {
  const [gitlab, ...rest] = data.groups
  return { groups: [{ ...gitlab, settings: [...gitlab.settings, ...rows] }, ...rest] }
}

// A picker stand-in by its setting key. A selector lookup is typed as either wrapper kind, but the
// stand-in is a component, so its props and emits are there.
function picker(wrapper: Awaited<ReturnType<typeof mountTab>>, key: string): VueWrapper {
  return wrapper.findComponent(`[data-test="input-${key}"]`) as VueWrapper
}

// The stand-in's own props are not in the wrapper's type, so the one the specs call is named here.
type PickerProps = { remoteMethod: (q: string) => void }

async function mountTab() {
  const IntegrationsTab = (await import('./IntegrationsTab.vue')).default
  const wrapper = mount(IntegrationsTab, {
    global: { stubs, plugins: [createPinia()], mocks: { $t: (k: string) => k } },
  })
  await flushPromises()
  return wrapper
}

describe('IntegrationsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    service.list.mockResolvedValue(data)
    service.lookup.mockResolvedValue({ items: [{ path: 'acme', name: 'Acme' }] })
    service.save.mockResolvedValue(data.groups[0].settings[0])
  })

  it('a secret row never renders a value and its input starts empty', async () => {
    const wrapper = await mountTab()
    const input = wrapper.find('[data-test="input-GITLAB_TOKEN"]')
    expect((input.element as HTMLInputElement).value).toBe('')
    expect(wrapper.find('[data-test="row-GITLAB_TOKEN"]').text()).toContain('integrations.set')
  })

  it('save shows the 400 message on the row', async () => {
    service.save.mockRejectedValue(
      new ApiError({ kind: 'http', status: 400, message: 'Not a URL' }),
    )
    const wrapper = await mountTab()
    await wrapper.find('[data-test="input-GITLAB_BASE_URL"]').setValue('nope')
    await wrapper.find('[data-test="save-GITLAB_BASE_URL"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="error-GITLAB_BASE_URL"]').text()).toBe('Not a URL')
  })

  it('reset is offered only for source page', async () => {
    const wrapper = await mountTab()
    expect(wrapper.find('[data-test="reset-GITLAB_BASE_URL"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="reset-GITLAB_TOKEN"]').exists()).toBe(false)
  })

  it('unset on a secret saves an empty value after confirm', async () => {
    vi.mocked(ElMessageBox.confirm).mockResolvedValueOnce('confirm' as never)
    const wrapper = await mountTab()
    await wrapper.find('[data-test="unset-GITLAB_TOKEN"]').trigger('click')
    await flushPromises()
    expect(service.save).toHaveBeenCalledWith('GITLAB_TOKEN', '')
  })

  it('a cancelled unset saves nothing', async () => {
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    const wrapper = await mountTab()
    await wrapper.find('[data-test="unset-GITLAB_TOKEN"]').trigger('click')
    await flushPromises()
    expect(service.save).not.toHaveBeenCalled()
  })

  it('clearing a single picker sends an empty string', async () => {
    const wrapper = await mountTab()
    await wrapper.find('[data-test="input-GITLAB_GROUP"]').trigger('click')
    await wrapper.find('[data-test="save-GITLAB_GROUP"]').trigger('click')
    await flushPromises()
    expect(service.save).toHaveBeenCalledWith('GITLAB_GROUP', '')
  })

  it('Save stays disabled until the draft differs from the seeded value', async () => {
    const wrapper = await mountTab()
    const save = () => wrapper.find('[data-test="save-GITLAB_BASE_URL"]')
    expect(save().attributes('disabled')).toBeDefined()
    await wrapper.find('[data-test="input-GITLAB_BASE_URL"]').setValue('https://other.example')
    expect(save().attributes('disabled')).toBeUndefined()
    await wrapper.find('[data-test="input-GITLAB_BASE_URL"]').setValue('https://gl.example')
    expect(save().attributes('disabled')).toBeDefined()
    expect(wrapper.find('[data-test="save-GITLAB_TOKEN"]').attributes('disabled')).toBeDefined()
    await wrapper.find('[data-test="input-GITLAB_TOKEN"]').setValue('glpat-new')
    expect(wrapper.find('[data-test="save-GITLAB_TOKEN"]').attributes('disabled')).toBeUndefined()
  })

  it('renders an unrestored row with its reason and offers a reset', async () => {
    const wrapper = await mountTab()
    expect(wrapper.find('[data-test="unrestored-WORKFLOW_GITLAB_TOKEN"]').text()).toBe(
      'integrations.unrestored.key-missing',
    )
    expect(wrapper.find('[data-test="reset-WORKFLOW_GITLAB_TOKEN"]').exists()).toBe(true)
  })

  it('flags a token bound to another origin', async () => {
    const wrapper = await mountTab()
    expect(wrapper.find('[data-test="stale-GITLAB_TOKEN"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="stale-GITLAB_BASE_URL"]').exists()).toBe(false)
  })

  it('formats the updated time instead of showing the raw ISO string', async () => {
    const wrapper = await mountTab()
    const row = wrapper.find('[data-test="row-GITLAB_BASE_URL"]').text()
    expect(row).not.toContain('2026-10-21T08:00:00Z')
    expect(row).toContain('admin')
  })

  it('a 409 on the base URL lists the tokens, and confirming repeats the save with confirmTokens', async () => {
    service.save
      .mockRejectedValueOnce(
        new ApiError({
          kind: 'http',
          status: 409,
          message: 'tokens',
          body: {
            keys: ['Token', 'Workflow token'],
            settingKeys: ['GITLAB_TOKEN', 'WORKFLOW_GITLAB_TOKEN'],
          },
        }),
      )
      .mockResolvedValueOnce(data.groups[0].settings[0])
    vi.mocked(ElMessageBox.confirm).mockResolvedValueOnce('confirm' as never)
    const wrapper = await mountTab()
    await wrapper.find('[data-test="input-GITLAB_BASE_URL"]').setValue('https://new.example')
    await wrapper.find('[data-test="save-GITLAB_BASE_URL"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(ElMessageBox.confirm).mock.calls[0][0]).toBe('integrations.rebindConfirm')
    expect(service.save).toHaveBeenNthCalledWith(1, 'GITLAB_BASE_URL', 'https://new.example')
    expect(service.save).toHaveBeenNthCalledWith(2, 'GITLAB_BASE_URL', 'https://new.example', [
      'GITLAB_TOKEN',
      'WORKFLOW_GITLAB_TOKEN',
    ])
  })

  it('a repeat that answers 409 with a changed list is confirmed afresh with the new list', async () => {
    const conflict = (keys: string[], settingKeys: string[]) =>
      new ApiError({ kind: 'http', status: 409, message: 'tokens', body: { keys, settingKeys } })
    service.save
      .mockRejectedValueOnce(conflict(['Token'], ['GITLAB_TOKEN']))
      .mockRejectedValueOnce(
        conflict(['Token', 'Review token'], ['GITLAB_TOKEN', 'GITLAB_REVIEW_TOKEN']),
      )
      .mockResolvedValueOnce(data.groups[0].settings[0])
    vi.mocked(ElMessageBox.confirm)
      .mockResolvedValueOnce('confirm' as never)
      .mockResolvedValueOnce('confirm' as never)
    const wrapper = await mountTab()
    await wrapper.find('[data-test="input-GITLAB_BASE_URL"]').setValue('https://new.example')
    await wrapper.find('[data-test="save-GITLAB_BASE_URL"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(ElMessageBox.confirm)).toHaveBeenCalledTimes(2)
    expect(service.save.mock.calls.map((c) => c[2])).toEqual([
      undefined,
      ['GITLAB_TOKEN'],
      ['GITLAB_TOKEN', 'GITLAB_REVIEW_TOKEN'],
    ])
    expect(wrapper.find('[data-test="error-GITLAB_BASE_URL"]').exists()).toBe(false)
  })

  it('declining the rebind stores nothing and shows no error', async () => {
    service.save.mockRejectedValueOnce(
      new ApiError({
        kind: 'http',
        status: 409,
        message: 'tokens',
        body: { keys: ['Token'], settingKeys: ['GITLAB_TOKEN'] },
      }),
    )
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    const wrapper = await mountTab()
    await wrapper.find('[data-test="input-GITLAB_BASE_URL"]').setValue('https://new.example')
    await wrapper.find('[data-test="save-GITLAB_BASE_URL"]').trigger('click')
    await flushPromises()
    expect(service.save).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-test="error-GITLAB_BASE_URL"]').exists()).toBe(false)
  })

  it('typing in a picker asks GitLab with the search, debounced', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = await mountTab()
      service.lookup.mockClear()
      const select = picker(wrapper, 'GITLAB_GROUP')
      const remote = (select.props() as PickerProps).remoteMethod
      remote('ac')
      remote('acm')
      await vi.advanceTimersByTimeAsync(300)
      expect(service.lookup).toHaveBeenCalledTimes(1)
      expect(service.lookup).toHaveBeenCalledWith('groups', 'acm', undefined)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a typed value that is in no list is saved from a single picker', async () => {
    const wrapper = await mountTab()
    picker(wrapper, 'GITLAB_GROUP').vm.$emit('update:modelValue', 'typed')
    await flushPromises()
    await wrapper.find('[data-test="save-GITLAB_GROUP"]').trigger('click')
    await flushPromises()
    expect(service.save).toHaveBeenCalledWith('GITLAB_GROUP', 'typed')
  })

  it('a multi picker saves its entries joined by commas', async () => {
    const wrapper = await mountTab()
    picker(wrapper, 'KB_GITLAB_PROJECTS').vm.$emit('update:modelValue', ['a/x', 'c/z'])
    await flushPromises()
    await wrapper.find('[data-test="save-KB_GITLAB_PROJECTS"]').trigger('click')
    await flushPromises()
    expect(service.save).toHaveBeenCalledWith('KB_GITLAB_PROJECTS', 'a/x,c/z')
  })

  it('the branch picker follows the project of its sibling key', async () => {
    const wrapper = await mountTab()
    expect(service.lookup).toHaveBeenCalledWith('branches', '', 'acme/app')
    service.lookup.mockClear()
    picker(wrapper, 'LADDER_GITLAB_PROJECT').vm.$emit('update:modelValue', 'other/repo')
    await flushPromises()
    expect(service.lookup).toHaveBeenCalledWith('branches', '', 'other/repo')
  })

  it('falls back to a text input with the reason when a lookup fails', async () => {
    service.lookup.mockRejectedValue(new Error('GitLab down'))
    const wrapper = await mountTab()
    expect(wrapper.find('[data-test="input-GITLAB_GROUP"]').element.tagName).toBe('INPUT')
    expect(wrapper.find('[data-test="note-GITLAB_GROUP"]').text()).toContain('GitLab down')
  })

  it('a failed search degrades only that field, and a later successful search restores it', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = await mountTab()
      service.lookup.mockRejectedValueOnce(new Error('GitLab blip'))
      const remote = () => (picker(wrapper, 'GITLAB_GROUP').props() as PickerProps).remoteMethod
      remote()('ac')
      await vi.advanceTimersByTimeAsync(300)
      // Still a picker (typing is not interrupted); the note is on this field only.
      expect(wrapper.find('[data-test="input-GITLAB_GROUP"]').element.tagName).toBe('BUTTON')
      expect(wrapper.find('[data-test="note-GITLAB_GROUP"]').text()).toContain('GitLab blip')
      expect(wrapper.find('[data-test="note-LADDER_GITLAB_PROJECT"]').exists()).toBe(false)
      remote()('acm')
      await vi.advanceTimersByTimeAsync(300)
      expect(wrapper.find('[data-test="note-GITLAB_GROUP"]').exists()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a field whose first lookup failed is text until a later lookup succeeds', async () => {
    service.lookup.mockImplementation(async (kind: string) => {
      if (kind === 'branches') throw new Error('branches down')
      return { items: [{ path: 'acme', name: 'Acme' }] }
    })
    const wrapper = await mountTab()
    expect(wrapper.find('[data-test="input-LADDER_GITLAB_BRANCH"]').element.tagName).toBe('INPUT')
    expect(wrapper.find('[data-test="input-GITLAB_GROUP"]').element.tagName).toBe('BUTTON')
    service.lookup.mockResolvedValue({ items: [{ path: 'main', name: 'main' }] })
    picker(wrapper, 'LADDER_GITLAB_PROJECT').vm.$emit('update:modelValue', 'other/repo')
    await flushPromises()
    expect(wrapper.find('[data-test="input-LADDER_GITLAB_BRANCH"]').element.tagName).toBe('BUTTON')
    expect(wrapper.find('[data-test="note-LADDER_GITLAB_BRANCH"]').exists()).toBe(false)
  })

  it('the general wiki is a project picker while the wiki host is the GitLab host', async () => {
    service.list.mockResolvedValue(
      withRows(
        text('KB_WIKI_BASE_URL', 'https://gl.example/'),
        text('KB_WRITE_GENERAL_WIKI', 'acme/wiki'),
      ),
    )
    const wrapper = await mountTab()
    expect(wrapper.find('[data-test="input-KB_WRITE_GENERAL_WIKI"]').element.tagName).toBe('BUTTON')
    expect(service.lookup).toHaveBeenCalledWith('projects', '', undefined)
  })

  it('on another wiki host the general wiki stays text, with the reason', async () => {
    service.list.mockResolvedValue(
      withRows(
        text('KB_WIKI_BASE_URL', 'https://wiki.example'),
        text('KB_WRITE_GENERAL_WIKI', 'acme/wiki'),
      ),
    )
    const wrapper = await mountTab()
    expect(wrapper.find('[data-test="input-KB_WRITE_GENERAL_WIKI"]').element.tagName).toBe('INPUT')
    expect(wrapper.find('[data-test="hint-KB_WRITE_GENERAL_WIKI"]').text()).toContain(
      'integrations.hint.wikiOtherHost',
    )
  })

  it('the wiki branch and the project wikis are text with a hint', async () => {
    service.list.mockResolvedValue(
      withRows(text('KB_WIKI_BRANCH', 'main'), text('KB_PROJECT_WIKIS', 'tv=example/tv')),
    )
    const wrapper = await mountTab()
    expect(wrapper.find('[data-test="input-KB_WIKI_BRANCH"]').element.tagName).toBe('INPUT')
    expect(wrapper.find('[data-test="hint-KB_WIKI_BRANCH"]').text()).toContain(
      'integrations.hint.KB_WIKI_BRANCH',
    )
    expect(wrapper.find('[data-test="hint-KB_PROJECT_WIKIS"]').text()).toContain(
      'integrations.hint.KB_PROJECT_WIKIS',
    )
  })

  it('the ticket sources: an on/off select, Jira hints, and no connection test', async () => {
    const tickets = (key: string, value: string) => text(key, value, { group: 'tickets' })
    service.list.mockResolvedValue({
      groups: [
        ...data.groups,
        {
          id: 'tickets',
          oauthRedirectUri: '',
          features: [{ label: 'Built-in tickets', variant: 'unavailable', reason: 'off' }],
          settings: [
            tickets('INTERNAL_TICKETS_ENABLED', 'false'),
            tickets('JIRA_PROJECT_KEYS', 'WB'),
            tickets('JIRA_FIELD_REPO', 'customfield_10066'),
          ],
        },
      ],
    })
    service.save.mockResolvedValue(tickets('INTERNAL_TICKETS_ENABLED', 'true'))
    const wrapper = await mountTab()
    expect(wrapper.find('[data-test="group-tickets"]').exists()).toBe(false)
    ;(wrapper.findComponent('[data-test="group-picker"]') as VueWrapper).vm.$emit(
      'update:modelValue',
      'tickets',
    )
    await flushPromises()
    const toggle = picker(wrapper, 'INTERNAL_TICKETS_ENABLED')
    expect((toggle.props() as PickerProps).remoteMethod).toBeUndefined()
    toggle.vm.$emit('update:modelValue', 'true')
    await flushPromises()
    await wrapper.find('[data-test="save-INTERNAL_TICKETS_ENABLED"]').trigger('click')
    await flushPromises()
    expect(service.save).toHaveBeenCalledWith('INTERNAL_TICKETS_ENABLED', 'true')
    expect(wrapper.find('[data-test="hint-JIRA_PROJECT_KEYS"]').text()).toContain(
      'integrations.hint.JIRA_PROJECT_KEYS',
    )
    expect(wrapper.find('[data-test="hint-JIRA_FIELD_REPO"]').text()).toContain(
      'integrations.hint.jiraField',
    )
    expect(wrapper.find('[data-test="group-tickets"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="test-tickets"]').exists()).toBe(false)
  })

  it('the agents group: on/off selects for every switch, and no connection test', async () => {
    const agents = (key: string, value: string) => text(key, value, { group: 'agents' })
    service.list.mockResolvedValue({
      groups: [
        ...data.groups,
        {
          id: 'agents',
          oauthRedirectUri: '',
          features: [],
          settings: [
            agents('ADVISOR_TICKET_INVESTIGATOR_ENABLED', 'false'),
            agents('ADVISOR_CAP_C4', 'true'),
          ],
        },
      ],
    })
    service.save.mockResolvedValue(agents('ADVISOR_CAP_C4', 'false'))
    const wrapper = await mountTab()
    ;(wrapper.findComponent('[data-test="group-picker"]') as VueWrapper).vm.$emit(
      'update:modelValue',
      'agents',
    )
    await flushPromises()
    expect(picker(wrapper, 'ADVISOR_TICKET_INVESTIGATOR_ENABLED').exists()).toBe(true)
    const toggle = picker(wrapper, 'ADVISOR_CAP_C4')
    toggle.vm.$emit('update:modelValue', 'false')
    await flushPromises()
    await wrapper.find('[data-test="save-ADVISOR_CAP_C4"]').trigger('click')
    await flushPromises()
    expect(service.save).toHaveBeenCalledWith('ADVISOR_CAP_C4', 'false')
    const ids = wrapper.findAll('[data-test^="section-"]').map((w) => w.attributes('data-test'))
    expect(ids).toEqual(['section-investigator', 'section-capabilities'])
    expect(wrapper.find('[data-test="test-agents"]').exists()).toBe(false)
  })

  it('splits a group into sections, the first one open, and shows one group at a time', async () => {
    service.list.mockResolvedValue(withRows(text('GITLAB_OAUTH_CLIENT_ID', 'client')))
    const wrapper = await mountTab()
    const ids = wrapper.findAll('[data-test^="section-"]').map((w) => w.attributes('data-test'))
    expect(ids).toEqual([
      'section-connection',
      'section-oauth',
      'section-workflow',
      'section-kb',
      'section-ladder',
      'section-status',
    ])
    expect(wrapper.find('[data-test="group-gitlab"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="group-erpnext"]').exists()).toBe(false)
  })

  it('a row this server has not applied yet is marked pending', async () => {
    service.list.mockResolvedValue(withRows(text('KB_GITLAB_LANG', 'de', { pending: true })))
    const wrapper = await mountTab()
    expect(wrapper.find('[data-test="pending-KB_GITLAB_LANG"]').text()).toContain(
      'integrations.pending',
    )
    expect(wrapper.find('[data-test="pending-GITLAB_GROUP"]').exists()).toBe(false)
  })

  it('Test connection renders labels, scopes and the OAuth client result', async () => {
    service.test.mockResolvedValue({
      results: [
        { key: 'GITLAB_TOKEN', label: 'GitLab token', ok: true, account: 'bot', scopes: ['api'] },
        { key: 'GITLAB_GROUP', ok: false, error: 'not found' },
      ],
      oauth: { ok: false, reason: 'client-rejected', redirectUri: 'https://wb.example/cb' },
    })
    const wrapper = await mountTab()
    await wrapper.find('[data-test="test-gitlab"]').trigger('click')
    await flushPromises()
    const list = wrapper.find('[data-test="results-gitlab"]').text()
    expect(list).toContain('GitLab token')
    expect(list).toContain('bot')
    expect(list).toContain('not found')
    expect(wrapper.find('[data-test="scopes-GITLAB_TOKEN"]').text()).toContain('api')
    expect(wrapper.find('[data-test="oauth-gitlab"]').text()).toContain(
      'integrations.oauth.client-rejected',
    )
    expect(wrapper.find('[data-test="oauth-gitlab"]').text()).toContain('https://wb.example/cb')
  })

  it('Copy writes the redirect URI to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    // The redirect URI belongs to the sign-in section, drawn once the group has an OAuth row.
    service.list.mockResolvedValue(withRows(text('GITLAB_OAUTH_CLIENT_ID', 'client')))
    const wrapper = await mountTab()
    await wrapper.find('[data-test="copy-gitlab"]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith(data.groups[0].oauthRedirectUri)
  })

  it('a 409 on Reset confirms, then repeats the reset with confirmTokens', async () => {
    service.reset
      .mockRejectedValueOnce(
        new ApiError({
          kind: 'http',
          status: 409,
          message: 'tokens',
          body: { keys: ['Token'], settingKeys: ['GITLAB_TOKEN'] },
        }),
      )
      .mockResolvedValueOnce(data.groups[0].settings[0])
    vi.mocked(ElMessageBox.confirm).mockResolvedValueOnce('confirm' as never)
    const wrapper = await mountTab()
    await wrapper.find('[data-test="reset-GITLAB_BASE_URL"]').trigger('click')
    await flushPromises()
    expect(service.reset).toHaveBeenNthCalledWith(1, 'GITLAB_BASE_URL')
    expect(service.reset).toHaveBeenNthCalledWith(2, 'GITLAB_BASE_URL', ['GITLAB_TOKEN'])
  })

  it('declining the Reset rebind resets nothing', async () => {
    service.reset.mockRejectedValueOnce(
      new ApiError({
        kind: 'http',
        status: 409,
        message: 'tokens',
        body: { keys: ['Token'], settingKeys: ['GITLAB_TOKEN'] },
      }),
    )
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    const wrapper = await mountTab()
    await wrapper.find('[data-test="reset-GITLAB_BASE_URL"]').trigger('click')
    await flushPromises()
    expect(service.reset).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-test="error-GITLAB_BASE_URL"]').exists()).toBe(false)
  })
})
