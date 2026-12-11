import { describe, expect, it, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { ConnectorCredentialStatus } from '@/connectors/contract'

vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    ElMessage: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
  }
})
// locale: 'en' is required so useTimeFormat resolves a valid Intl locale (default zone → Europe/Berlin).
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t: (k: string) => k, locale: 'en' }),
}))

// Hoist a persistent mockGetStatus so individual tests can override its resolved value.
const { mockGetStatus, mockStore, mockChain, mockNavigate } = vi.hoisted(() => {
  const mockChain = vi.fn()
  const mockNavigate = vi.fn()
  const mockStore = vi.fn()
  const mockGetStatus = vi.fn(async (): Promise<ConnectorCredentialStatus> => ({
    configured: false,
  }))
  return { mockGetStatus, mockStore, mockChain, mockNavigate }
})

vi.mock('@/connectors/fetchProvider', () => ({
  createConnectorCredentialService: () => ({
    getStatus: mockGetStatus,
    store: mockStore,
    clear: vi.fn(async () => ({ configured: false })),
    chain: mockChain,
  }),
  navigateTo: mockNavigate,
}))

vi.mock('@/agent/runStatus', () => ({ demoToken: () => null }))

// The popup module drives windows jsdom does not have: open returns what a test sets (null, the
// default, is a blocked popup and the full-page path), and the watch hands its handlers back.
const { mockOpenPopup, mockWatchPopup, mockStopWatch } = vi.hoisted(() => ({
  mockOpenPopup: vi.fn((): unknown => null),
  mockWatchPopup: vi.fn(),
  mockStopWatch: vi.fn(),
}))
vi.mock('@/connectors/popup', () => ({
  POPUP_DONE_PATH: '/connectors/done',
  openConnectPopup: mockOpenPopup,
  watchPopup: mockWatchPopup,
}))
const watched = () =>
  mockWatchPopup.mock.calls.at(-1)![1] as { onDone: () => void; onGo: () => void }

const stubs = {
  // Element Plus reads `header`, not UiCard's `title`; render it so the test can assert on it.
  ElCard: { template: '<div>{{ header }}<slot /></div>', props: ['header'] },
  ElForm: true,
  ElFormItem: true,
  ElInput: true,
  ElButton: true,
  ElTag: { template: '<span data-test="state"><slot /></span>' },
  ElCollapse: { template: '<div><slot /></div>' },
  ElCollapseItem: { template: '<div><slot /></div>' },
}

import { CONNECTORS } from '@/auth/connectors'
import { useRelayStore } from '@/stores/relay'
import { useAuthStore } from '@/stores/auth'

describe.each([
  { id: 'gitlab', label: 'GitLab' },
  { id: 'erpnext', label: 'ERPNext' },
])('ConnectorCard $id', ({ id, label }) => {
  const connector = CONNECTORS.find((c) => c.id === id)!

  beforeEach(() => {
    // Clear localStorage before creating pinia so useSettingsStore hydrates with no stored timezone
    // (explicitTimezone → null → defaultZoneForLocale('en') → Europe/Berlin — deterministic).
    localStorage.clear()
    setActivePinia(createPinia())
    mockStore.mockReset()
    mockStore.mockResolvedValue({ configured: true, updatedAt: '2026-06-22T00:00:00Z' })
    mockGetStatus.mockReset()
    mockGetStatus.mockResolvedValue({ configured: false, updatedAt: undefined })
    mockOpenPopup.mockReset()
    mockOpenPopup.mockReturnValue(null)
    mockWatchPopup.mockReset()
    mockWatchPopup.mockReturnValue(mockStopWatch)
    mockStopWatch.mockReset()
  })

  it('shows a pending state on Save while the request is in flight', async () => {
    let release!: (v: unknown) => void
    mockStore.mockReturnValueOnce(new Promise((r) => (release = r)))
    const ConnectorCard = (await import('./ConnectorCard.vue')).default
    const wrapper = mount(ConnectorCard, {
      props: { connector },
      global: {
        stubs: {
          ...stubs,
          ElButton: {
            props: ['loading'],
            emits: ['click'],
            template:
              '<button :data-test="$attrs[\'data-test\']" :data-loading="String(!!loading)" @click="$emit(\'click\')"><slot /></button>',
          },
        },
        mocks: { $t: (k: string) => k },
      },
    })
    await flushPromises()
    const f = (wrapper.vm as unknown as { form: Record<string, string> }).form
    for (const k of Object.keys(f)) f[k] = 'glpat-x'
    const save = wrapper.find('[data-test=save]')
    expect(save.attributes('data-loading')).toBe('false')
    await save.trigger('click')
    expect(save.attributes('data-loading')).toBe('true')
    release({ configured: true })
    await flushPromises()
    expect(save.attributes('data-loading')).toBe('false')
  })

  it('mounts and shows the not-configured state', async () => {
    const ConnectorCard = (await import('./ConnectorCard.vue')).default
    const wrapper = mount(ConnectorCard, {
      props: { connector },
      global: {
        stubs,
        // Provide $t globally since vue-i18n is not installed in the test environment.
        mocks: { $t: (k: string) => k },
      },
    })
    expect(wrapper.text()).toContain(label)
  })

  it('renders Berlin-formatted time via useTimeFormat when configured', async () => {
    // '2026-06-22T00:00:00Z' = UTC midnight → Berlin CEST (+2) → 02:00.
    // '02:00' is stable and unambiguous (no other fixture value contains it).
    mockGetStatus.mockResolvedValueOnce({ configured: true, updatedAt: '2026-06-22T00:00:00Z' })
    const ConnectorCard = (await import('./ConnectorCard.vue')).default
    const wrapper = mount(ConnectorCard, {
      props: { connector },
      global: {
        stubs,
        // Return params.at (the formatted timestamp) so the rendered output is assertable.
        // Without this, the mock $t ignores params and only returns the key string.
        mocks: { $t: (_k: string, params?: Record<string, unknown>) => String(params?.at ?? _k) },
      },
    })
    await flushPromises()
    expect(wrapper.html()).toContain('02:00')
  })

  it('stores the credential and persists under its connector id', async () => {
    const ConnectorCard = (await import('./ConnectorCard.vue')).default
    const wrapper = mount(ConnectorCard, {
      props: { connector },
      global: {
        stubs: {
          ...stubs,
          ElButton: {
            emits: ['click'],
            template:
              '<button :data-test="$attrs[\'data-test\']" @click="$emit(\'click\')"><slot /></button>',
          },
        },
        mocks: { $t: (k: string) => k },
      },
    })
    await flushPromises()
    expect(mockGetStatus).toHaveBeenCalledWith(id)
    const form = (wrapper.vm as unknown as { form: Record<string, string> }).form
    for (const k of Object.keys(form)) form[k] = 'v-' + k
    await wrapper.find('[data-test=save]').trigger('click')
    await flushPromises()
    expect(mockStore).toHaveBeenCalledWith(
      id,
      id === 'gitlab'
        ? { apiKey: 'v-token', apiSecret: '' }
        : { apiKey: 'v-apiKey', apiSecret: 'v-apiSecret' },
    )
  })

  async function mountCard(outcome?: object) {
    const ConnectorCard = (await import('./ConnectorCard.vue')).default
    const wrapper = mount(ConnectorCard, {
      props: { connector, outcome } as never,
      global: {
        stubs: {
          ...stubs,
          ElButton: {
            emits: ['click'],
            template:
              '<button :data-test="$attrs[\'data-test\']" @click="$emit(\'click\')"><slot /></button>',
          },
        },
        mocks: {
          $t: (k: string, p?: Record<string, string>) => (p ? `${k} ${JSON.stringify(p)}` : k),
        },
      },
    })
    await flushPromises()
    return wrapper
  }

  it('shows "connected as" for an oauth status', async () => {
    mockGetStatus.mockResolvedValue({ configured: true, kind: 'oauth', accountEmail: 'a@b.c' })
    const w = await mountCard()
    expect(w.find('[data-test=state]').text()).toContain('settings.connectedAs')
    expect(w.find('[data-test=state]').text()).toContain('a@b.c')
  })

  it('shows manual token and needs reconnect states', async () => {
    mockGetStatus.mockResolvedValue({ configured: true, kind: 'manual' })
    expect((await mountCard()).find('[data-test=state]').text()).toBe('settings.manualToken')
    mockGetStatus.mockResolvedValue({ configured: true, kind: 'oauth', needsReconnect: true })
    expect((await mountCard()).find('[data-test=state]').text()).toBe('settings.needsReconnect')
  })

  it('shows the reason and the other account on identity-mismatch', async () => {
    const w = await mountCard({
      at: 'x',
      result: 'skipped',
      reason: 'identity-mismatch',
      otherAccount: 'other@x.y',
    })
    expect(w.find('[data-test=state]').text()).toBe('settings.notConnected')
    expect(w.find('[data-test=outcome]').text()).toContain('settings.outcome.identity-mismatch')
    expect(w.find('[data-test=outcome]').text()).toContain('other@x.y')
  })

  it('Connect calls chain with only=<id> and navigates to the url', async () => {
    mockChain.mockResolvedValue({ url: 'https://sys/authorize' })
    const w = await mountCard()
    await w.find('[data-test=connect]').trigger('click')
    await flushPromises()
    expect(mockChain).toHaveBeenCalledWith('/settings', id)
    expect(mockNavigate).toHaveBeenCalledWith('https://sys/authorize')
  })

  const fakePopup = () => {
    const p = { closed: false, location: { href: '/connectors/start?connector=x' }, close: vi.fn() }
    p.close.mockImplementation(() => (p.closed = true))
    return p
  }

  it('Connect opens the popup, asks for the chain back to the done page, and the page stays', async () => {
    const popup = fakePopup()
    mockOpenPopup.mockReturnValue(popup)
    mockNavigate.mockReset()
    mockChain.mockResolvedValue({ url: 'https://sys/authorize' })
    const w = await mountCard()
    await w.find('[data-test=connect]').trigger('click')
    await flushPromises()
    expect(mockOpenPopup).toHaveBeenCalledWith(id)
    expect(mockChain).toHaveBeenCalledWith('/connectors/done', id)
    expect(mockNavigate).not.toHaveBeenCalled()
    // The popup stays on the start page until the person clicks there.
    expect(popup.location.href).toBe('/connectors/start?connector=x')
    watched().onGo()
    expect(popup.location.href).toBe('https://sys/authorize')
  })

  it('a click in the popup before the chain is there goes as soon as it is', async () => {
    const popup = fakePopup()
    mockOpenPopup.mockReturnValue(popup)
    let release!: (v: unknown) => void
    mockChain.mockReturnValueOnce(new Promise((r) => (release = r)))
    const w = await mountCard()
    await w.find('[data-test=connect]').trigger('click')
    watched().onGo()
    release({ url: 'https://sys/authorize' })
    await flushPromises()
    expect(popup.location.href).toBe('https://sys/authorize')
  })

  it('the end of the popup re-reads the card and asks the page for the outcomes', async () => {
    mockOpenPopup.mockReturnValue(fakePopup())
    mockChain.mockResolvedValue({ url: 'https://sys/authorize' })
    const w = await mountCard()
    await w.find('[data-test=connect]').trigger('click')
    await flushPromises()
    const reads = mockGetStatus.mock.calls.length
    watched().onDone()
    await flushPromises()
    expect(mockGetStatus.mock.calls).toHaveLength(reads + 1)
    expect(w.emitted('connected')).toHaveLength(1)
  })

  it('the popup is closed again when there is nothing to connect', async () => {
    const popup = fakePopup()
    mockOpenPopup.mockReturnValue(popup)
    mockChain.mockResolvedValue({ url: null })
    const w = await mountCard()
    await w.find('[data-test=connect]').trigger('click')
    await flushPromises()
    expect(popup.close).toHaveBeenCalled()
    expect(mockStopWatch).toHaveBeenCalled()
  })

  it('Connect marks the SSO resume for an SSO user, never for a password user', async () => {
    mockChain.mockResolvedValue({ url: 'https://sys/authorize' })
    sessionStorage.clear()
    const auth = useAuthStore()
    auth.setUser({ username: 'pw', name: 'Pw', side: 'DE', role: 'PM' }, 't')
    await (await mountCard()).find('[data-test=connect]').trigger('click')
    await flushPromises()
    expect(sessionStorage.getItem('sso.resume')).toBeNull()

    auth.setUser({ username: 'sso', name: 'Sso', side: 'DE', role: 'PM', email: 'a@b.c' }, 't')
    await (await mountCard()).find('[data-test=connect]').trigger('click')
    await flushPromises()
    expect(sessionStorage.getItem('sso.resume')).toBe('/settings')
  })

  it('Connect with a null url warns and does not navigate', async () => {
    mockNavigate.mockReset()
    mockChain.mockResolvedValue({ url: null })
    const w = await mountCard()
    await w.find('[data-test=connect]').trigger('click')
    await flushPromises()
    expect(mockNavigate).not.toHaveBeenCalled()
    const { ElMessage } = await import('element-plus')
    expect(ElMessage.warning).toHaveBeenCalledWith('settings.oauthNotConfigured')
  })

  it('Connect with a reasoned null url says that reason, not "not configured"', async () => {
    const { ElMessage } = await import('element-plus')
    vi.mocked(ElMessage.warning).mockClear()
    mockChain.mockResolvedValue({ url: null, reason: 'unreachable' })
    const w = await mountCard()
    await w.find('[data-test=connect]').trigger('click')
    await flushPromises()
    expect(ElMessage.warning).toHaveBeenCalledWith('settings.chainReason.unreachable')
  })

  it('a failed Connect has its own error text', async () => {
    const { ElMessage } = await import('element-plus')
    vi.mocked(ElMessage.error).mockClear()
    mockChain.mockRejectedValue(new Error('boom'))
    const w = await mountCard()
    await w.find('[data-test=connect]').trigger('click')
    await flushPromises()
    expect(ElMessage.error).toHaveBeenCalledWith('settings.connectFailed')
  })

  it.each(['refused', 'client-unset', 'host-changed'] as const)(
    'renders the reconnect reason %s',
    async (reconnectReason) => {
      mockGetStatus.mockResolvedValue({
        configured: true,
        kind: 'oauth',
        needsReconnect: true,
        reconnectReason,
      })
      const w = await mountCard()
      expect(w.find('[data-test=reconnect-reason]').text()).toBe(
        `settings.reconnectReason.${reconnectReason}`,
      )
    },
  )

  it('shows a newer outcome over a manual token, hides an older one', async () => {
    mockGetStatus.mockResolvedValue({
      configured: true,
      kind: 'manual',
      updatedAt: '2026-10-20T00:00:00Z',
    })
    const newer = await mountCard({
      at: '2026-10-21T00:00:00Z',
      result: 'skipped',
      reason: 'identity-lookup-failed',
    })
    expect(newer.find('[data-test=outcome]').text()).toContain(
      'settings.outcome.identity-lookup-failed',
    )
    const older = await mountCard({
      at: '2026-10-19T00:00:00Z',
      result: 'skipped',
      reason: 'storage-unavailable',
    })
    expect(older.find('[data-test=outcome]').exists()).toBe(false)
  })

  it.each(['unreachable', 'interrupted'] as const)(
    'hides a newer %s outcome while connected, shows it while reconnect is needed',
    async (reason) => {
      const outcome = { at: '2026-10-21T00:00:00Z', result: 'skipped', reason }
      const base: ConnectorCredentialStatus = {
        configured: true,
        kind: 'oauth',
        updatedAt: '2026-10-20T00:00:00Z',
      }
      mockGetStatus.mockResolvedValue(base)
      expect((await mountCard(outcome)).find('[data-test=outcome]').exists()).toBe(false)
      mockGetStatus.mockResolvedValue({ ...base, needsReconnect: true, reconnectReason: 'refused' })
      expect((await mountCard(outcome)).find('[data-test=outcome]').text()).toContain(
        `settings.outcome.${reason}`,
      )
    },
  )
})

describe('Jira connector', () => {
  it('has no OAuth connect: no Connect button, the token form is the input', async () => {
    setActivePinia(createPinia())
    mockGetStatus.mockResolvedValue({ configured: false })
    const ConnectorCard = (await import('./ConnectorCard.vue')).default
    const wrapper = mount(ConnectorCard, {
      props: { connector: CONNECTORS.find((c) => c.id === 'jira')! },
      global: {
        stubs: {
          ...stubs,
          ElButton: {
            template: '<button :data-test="$attrs[\'data-test\']"><slot /></button>',
          },
        },
        mocks: { $t: (k: string) => k },
      },
    })
    await flushPromises()
    expect(wrapper.find('[data-test=connect]').exists()).toBe(false)
    expect(wrapper.find('[data-test=save]').exists()).toBe(true)
    expect(CONNECTORS.filter((c) => c.oauth).map((c) => c.id)).toEqual(['erpnext', 'gitlab'])
  })

  it('stores an email and an API token as the key and secret', () => {
    const jira = CONNECTORS.find((c) => c.id === 'jira')!
    expect(jira.credential?.fields).toEqual([
      { key: 'email', target: 'apiKey', labelKey: 'settings.jiraEmail' },
      { key: 'token', target: 'apiSecret', labelKey: 'settings.jiraToken' },
    ])
    expect(jira.credential?.noteKey).toBe('settings.jiraNote')
  })
})

// A ticket source's credential decides who "me" is on that source, so saving one makes the relay
// store forget the identity it had; a connector that is no ticket source leaves it alone.
describe.each([
  { id: 'jira', forgets: true },
  { id: 'gitlab', forgets: false },
])('ConnectorCard $id save and identities', ({ id, forgets }) => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    mockStore.mockReset()
    mockStore.mockResolvedValue({ configured: true })
    mockGetStatus.mockResolvedValue({ configured: false, updatedAt: undefined })
  })

  it(forgets ? 'forgets the source identity' : 'leaves identities alone', async () => {
    const relay = useRelayStore()
    const forget = vi.spyOn(relay, 'forgetIdentity')
    const ConnectorCard = (await import('./ConnectorCard.vue')).default
    const wrapper = mount(ConnectorCard, {
      props: { connector: CONNECTORS.find((c) => c.id === id)! },
      global: {
        stubs: {
          ...stubs,
          ElButton: {
            emits: ['click'],
            template:
              '<button :data-test="$attrs[\'data-test\']" @click="$emit(\'click\')"><slot /></button>',
          },
        },
        mocks: { $t: (k: string) => k },
      },
    })
    await flushPromises()
    const f = (wrapper.vm as unknown as { form: Record<string, string> }).form
    for (const k of Object.keys(f)) f[k] = 'value'
    await wrapper.find('[data-test=save]').trigger('click')
    await flushPromises()
    if (forgets) expect(forget).toHaveBeenCalledWith(id)
    else expect(forget).not.toHaveBeenCalled()
  })
})

describe.each([{ id: 'gitlab' }, { id: 'erpnext' }])(
  'ConnectorCard $id status and writes',
  ({ id }) => {
    beforeEach(() => {
      localStorage.clear()
      setActivePinia(createPinia())
      mockStore.mockReset()
      mockStore.mockResolvedValue({ configured: true, updatedAt: '2026-06-22T00:00:00Z' })
      mockGetStatus.mockReset()
      mockGetStatus.mockResolvedValue({ configured: false })
    })

    async function mountWrites() {
      const ConnectorCard = (await import('./ConnectorCard.vue')).default
      const wrapper = mount(ConnectorCard, {
        props: { connector: CONNECTORS.find((c) => c.id === id)! },
        global: {
          stubs: {
            ...stubs,
            ElButton: {
              emits: ['click'],
              template:
                '<button :data-test="$attrs[\'data-test\']" :disabled="$attrs.disabled" @click="$emit(\'click\')"><slot /></button>',
            },
          },
          mocks: { $t: (k: string) => k },
        },
      })
      const fill = (v: string) => {
        const f = (wrapper.vm as unknown as { form: Record<string, string> }).form
        for (const k of Object.keys(f)) f[k] = v
      }
      return { wrapper, fill }
    }

    it('keeps the saved status when the initial read answers after the save', async () => {
      let answerRead!: (s: ConnectorCredentialStatus) => void
      mockGetStatus.mockReturnValueOnce(new Promise((r) => (answerRead = r)))
      const { wrapper, fill } = await mountWrites()
      fill('value')
      await wrapper.find('[data-test=save]').trigger('click')
      await flushPromises()
      answerRead({ configured: false })
      await flushPromises()
      expect(wrapper.get('[data-test=state]').text()).toBe('settings.manualToken')
    })

    it('says the status is unknown, not "not connected", when the read fails', async () => {
      mockGetStatus.mockRejectedValueOnce(new Error('HTTP 500'))
      const { wrapper } = await mountWrites()
      await flushPromises()
      expect(wrapper.get('[data-test=state]').text()).toBe('settings.statusUnknown')
    })

    it('refuses a blank field without storing anything', async () => {
      const { ElMessage } = await import('element-plus')
      const { wrapper, fill } = await mountWrites()
      await flushPromises()
      fill('  ')
      await wrapper.find('[data-test=save]').trigger('click')
      await flushPromises()
      expect(mockStore).not.toHaveBeenCalled()
      expect(ElMessage.error).toHaveBeenCalledWith('settings.leaveBlankHint')
    })

    it('shows the failure toast when storing fails', async () => {
      const { ElMessage } = await import('element-plus')
      mockStore.mockRejectedValueOnce(new Error('HTTP 502'))
      const { wrapper, fill } = await mountWrites()
      await flushPromises()
      fill('value')
      await wrapper.find('[data-test=save]').trigger('click')
      await flushPromises()
      expect(ElMessage.error).toHaveBeenCalledWith('settings.saveFailed')
    })

    it('sends one write for a double click on Save', async () => {
      mockStore.mockReturnValueOnce(new Promise(() => {}))
      const { wrapper, fill } = await mountWrites()
      await flushPromises()
      fill('value')
      const save = wrapper.find('[data-test=save]')
      await save.trigger('click')
      await save.trigger('click')
      await flushPromises()
      expect(mockStore).toHaveBeenCalledTimes(1)
    })

    it('offers no disconnect while nothing is configured', async () => {
      const { wrapper } = await mountWrites()
      await flushPromises()
      expect(wrapper.get('[data-test=disconnect]').attributes('disabled')).toBeDefined()
    })
  },
)
