// Element Plus is stubbed where jsdom cannot parse its CSS; the stubs mirror the contract used by
// the page: WorkTable renders `template` column slots, #empty and #toolbar-right.
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { mount, flushPromises } from '@vue/test-utils'

const { api } = vi.hoisted(() => ({
  api: {
    list: vi.fn(),
    test: vi.fn(),
    get: vi.fn(),
    disable: vi.fn(),
    create: vi.fn(),
    routes: vi.fn(),
    state: vi.fn(),
    prices: vi.fn(),
    clearBlock: vi.fn(),
  },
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
vi.mock('@/ai/aiProviderApi', () => ({
  HttpError: class extends Error {
    status = 0
  },
  createAiProviderApi: () => api,
}))
vi.mock('@/ai/RoutesTab.vue', () => ({
  default: { template: '<div class="routes-tab" />' },
}))
vi.mock('@/ai/UsageTab.vue', () => ({
  default: { template: '<div class="usage-tab" />' },
}))
vi.mock('@/agent/runStatus', () => ({ demoToken: () => 't' }))
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t: (k: string) => k }),
  ElMessage: { success: vi.fn(), error: vi.fn() },
  ElMessageBox: { confirm: vi.fn() },
}))

import { ElMessage, ElMessageBox } from 'element-plus'
import AiProvidersView from './AiProvidersView.vue'
import { useAiProvidersStore } from '@/stores/aiProviders'
import { ApiError } from '@/api'
import type { AiProviderView } from '@/ai/types'

const row = {
  id: 'acme',
  displayName: 'Acme',
  providerType: 'openai',
  location: 'cloud',
  status: 'enabled',
  authKind: 'bearer',
  models: [],
  tags: [],
  credentialSet: true,
  builtin: false,
  lastTestStatus: 'fail',
  lastError: 'timeout',
}

const stubs = {
  ElOption: {
    props: ['label', 'value', 'disabled'],
    template: '<option :value="value" :disabled="disabled">{{ label ?? value }}</option>',
  },
  ElTabs: {
    props: ['modelValue', 'tabs'],
    emits: ['update:modelValue'],
    template: `<div class="tabs"><button v-for="t in tabs" :key="t.id" :data-tab="t.id"
      @click="$emit('update:modelValue', t.id)">{{ t.label }}</button></div>`,
  },
  AppPage: { template: '<div><slot name="header" /><slot /></div>' },
  WorkTable: {
    props: ['columns', 'data'],
    template: `<div class="list">
      <slot name="toolbar-right" />
      <div v-if="!$props.data.length" class="empty"><slot name="empty" /></div>
      <div v-for="r in $props.data" :key="r.id" class="row">
        <slot name="status" :row="r" /><slot name="health" :row="r" /><slot name="actions" :row="r" />
      </div></div>`,
  },
  ElButton: {
    emits: ['click'],
    template: '<button @click="$emit(\'click\')"><slot /></button>',
  },
  ElTag: { template: '<span class="tag"><slot /></span>' },
  ElTooltip: {
    props: ['content'],
    template: '<span class="tip" :data-tip="content"><slot /></span>',
  },
  ElDropdown: {
    emits: ['command'],
    template: '<div><slot /><slot name="dropdown" /></div>',
  },
  ElDropdownItem: {
    props: ['command'],
    template: '<button class="item" :data-cmd="command"><slot /></button>',
  },
  ElDialog: {
    props: ['modelValue'],
    template: '<div v-if="modelValue" class="dlg"><slot /></div>',
  },
  ElFormItem: {
    props: ['label', 'rules'],
    template: '<div class="fi" :data-label="label"><slot /></div>',
  },
  ElInput: { props: ['modelValue'], template: '<input :value="modelValue" />' },
  ElSelect: { props: ['options'], template: '<select />' },
  ElSwitch: { template: '<span />' },
  ElAlert: { props: ['title'], template: '<div class="alert">{{ title }}<slot /></div>' },
}

function mountView() {
  return mount(AiProvidersView, {
    global: { stubs: stubs, mocks: { $t: (k: string) => k } },
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  api.state.mockReset()
})

describe('AiProvidersView', () => {
  it('offers Providers and Routes tabs and swaps the body on a click', async () => {
    api.list.mockResolvedValue([row])
    const w = mountView()
    await flushPromises()
    expect(w.findAll('[data-tab]').map((b) => b.attributes('data-tab'))).toEqual([
      'providers',
      'routes',
      'usage',
    ])
    expect(w.find('.routes-tab').exists()).toBe(false)
    await w.get('[data-tab=routes]').trigger('click')
    expect(w.find('.routes-tab').exists()).toBe(true)
    expect(w.find('.list').exists()).toBe(false)
  })

  it('keeps the gateway state strip above every tab', async () => {
    api.list.mockResolvedValue([row])
    api.state.mockResolvedValue({
      instance: { holder: true, lock: null },
      today: { spentUsd: 0, incomplete: false },
      budgets: [],
      blocked: [],
      unassignedUsed: [],
      unpricedPaidRoutes: [],
      cloudMarkedFree: [],
      verification: { mode: false, lock: null },
      invalidTokensLastHour: 0,
      unknownBodyFields: 0,
      envRoutedPurposes: 0,
      unwrittenRefusals: 0,
      readiness: { inFlight: {}, runningAttempts: 0, ready: true },
    })
    const w = mountView()
    await flushPromises()
    expect(w.find('[data-test="gateway-state-strip"]').exists()).toBe(true)
    await w.get('[data-tab=routes]').trigger('click')
    expect(w.find('[data-test="gateway-state-strip"]').exists()).toBe(true)
  })

  it('shows the load error with retry instead of the empty state', async () => {
    api.list.mockRejectedValueOnce(new Error('HTTP 500'))
    const w = mountView()
    await flushPromises()
    expect(w.find('.alert').exists()).toBe(true)
    expect(w.text()).toContain('HTTP 500')
    expect(w.find('.empty').exists()).toBe(false)
    api.list.mockResolvedValueOnce([])
    await w.get('[data-test=load-error-retry]').trigger('click')
    await flushPromises()
    expect(w.find('.alert').exists()).toBe(false)
    expect(w.get('.empty').text()).toContain('aiProviders.empty')
  })

  it('asks before disabling and does nothing on cancel', async () => {
    api.list.mockResolvedValue([row])
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    const w = mountView()
    await flushPromises()
    const vm = w.vm as unknown as { onRowCommand(c: string, r: unknown): void }
    vm.onRowCommand('disable', row)
    await flushPromises()
    expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1)
    expect(api.disable).not.toHaveBeenCalled()
  })

  it('shows the last error on a failed health tag', async () => {
    api.list.mockResolvedValue([row])
    const w = mountView()
    await flushPromises()
    expect(w.get('.tip').attributes('data-tip')).toBe('timeout')
  })

  it('marks Test pending and blocks a second test', async () => {
    api.list.mockResolvedValue([row])
    let done: (v: unknown) => void = () => {}
    api.test.mockReturnValue(new Promise((r) => (done = r)))
    api.get.mockResolvedValue(row)
    const w = mountView()
    await flushPromises()
    const vm = w.vm as unknown as { onRowCommand(c: string, r: unknown): void }
    vm.onRowCommand('test', row)
    await flushPromises()
    expect(w.text()).toContain('aiProviders.healthTesting')
    vm.onRowCommand('test', row)
    expect(api.test).toHaveBeenCalledTimes(1)
    done({ ok: true, latencyMs: 5 })
    await flushPromises()
    expect(w.text()).not.toContain('aiProviders.healthTesting')
  })

  it('derives a unique read-only id from the name and rejects an empty name on create', async () => {
    api.list.mockResolvedValue([row])
    api.create.mockImplementation(async (p) => ({ ...row, ...p }))
    const w = mountView()
    await flushPromises()
    const vm = w.vm as unknown as {
      openCreate(): void
      save(): Promise<unknown>
      form: { displayName: string }
      derivedId: string
    }
    vm.openCreate()
    expect(await vm.save()).toBe(false)
    expect(api.create).not.toHaveBeenCalled()
    vm.form.displayName = 'Acme'
    await flushPromises()
    expect(vm.derivedId).toBe('acme-2')
    await vm.save()
    expect(api.create.mock.calls[0][0].id).toBe('acme-2')
  })
})

const editStubs = {
  AppPage: { template: '<div><slot name="header" /><slot /></div>' },
  WorkTable: { template: '<div />' },
  ElDialog: { template: '<div />' },
  ElFormItem: { template: '<div><slot /></div>' },
  ElInput: true,
  ElSelect: true,
  ElSwitch: true,
  ElButton: true,
  ElTag: true,
  AppIcon: true,
  ElDropdown: true,
  ElDropdownItem: true,
  ElCard: { template: '<div><slot /></div>' },
}

// A provider whose models carry the fields only the model editor's two inputs do NOT cover. They are
// what an edit must not silently discard.
const EDIT_ROW: AiProviderView = {
  id: 'house-llm',
  displayName: 'House LLM',
  providerType: 'openai-compatible',
  baseUrl: 'https://llm.internal',
  location: 'local',
  status: 'enabled',
  builtin: false,
  authRef: 'ai-provider:house-llm',
  authKind: 'bearer',
  defaultModelId: 'big',
  models: [
    {
      modelId: 'big',
      displayName: 'Big',
      enabled: true,
      contextWindow: 200_000,
      maxOutputTokens: 8_192,
      tags: ['long-context'],
    },
  ],
  tags: ['internal'],
  updatedAt: '2026-08-12T00:00:00.000Z',
  updatedBy: 'admin',
  credentialSet: true,
}

function mountEditView() {
  return mount(AiProvidersView, { global: { stubs: editStubs, mocks: { $t: (k: string) => k } } })
}

describe('AiProvidersView , editing a provider keeps the per-model settings', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('sends contextWindow / maxOutputTokens / tags back unchanged when only the name is edited', async () => {
    const store = useAiProvidersStore()
    vi.spyOn(store, 'load').mockResolvedValue(undefined)
    const save = vi.spyOn(store, 'save').mockResolvedValue(EDIT_ROW)

    const w = mountEditView()
    await flushPromises()

    const vm = w.vm as unknown as {
      openEdit: (row: AiProviderView) => void
      form: { displayName: string }
      save: () => Promise<unknown>
    }
    vm.openEdit(EDIT_ROW)
    vm.form.displayName = 'House LLM (renamed)'
    await vm.save()

    // `AiProviderInput.models` is the FULL write payload, so a model rebuilt from the two edited
    // fields erases the rest of it server-side , a rename silently resetting the context window.
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0].models).toEqual([
      {
        modelId: 'big',
        displayName: 'Big',
        enabled: true,
        contextWindow: 200_000,
        maxOutputTokens: 8_192,
        tags: ['long-context'],
      },
    ])
  })

  it('still trims the two edited fields and drops a model with no id', async () => {
    const store = useAiProvidersStore()
    vi.spyOn(store, 'load').mockResolvedValue(undefined)
    const save = vi.spyOn(store, 'save').mockResolvedValue(EDIT_ROW)

    const w = mountEditView()
    await flushPromises()

    const vm = w.vm as unknown as {
      openEdit: (row: AiProviderView) => void
      form: { models: { modelId: string; displayName: string; enabled: boolean }[] }
      save: () => Promise<unknown>
    }
    vm.openEdit(EDIT_ROW)
    vm.form.models[0].modelId = '  big  '
    vm.form.models[0].displayName = '   '
    vm.form.models.push({ modelId: '   ', displayName: 'ghost', enabled: true })
    await vm.save()

    expect(save.mock.calls[0][0].models).toHaveLength(1)
    expect(save.mock.calls[0][0].models[0].modelId).toBe('big')
    // An empty display name still falls back to the id rather than travelling as whitespace.
    expect(save.mock.calls[0][0].models[0].displayName).toBe('big')
  })
})

describe('AiProvidersView , gateway fields, blocks and the Usage tab', () => {
  const GW_ROW: AiProviderView = {
    ...EDIT_ROW,
    billing: 'paid',
    toolsSupported: true,
    proxyUrl: 'http://proxy.internal:3128',
    budgetUsd: 50,
  }
  type Vm = {
    openEdit: (row: AiProviderView) => void
    gw: Record<string, unknown> & { prices: Record<string, Record<string, number>> }
    save: () => Promise<unknown>
  }

  async function openedEditor() {
    const store = useAiProvidersStore()
    vi.spyOn(store, 'load').mockResolvedValue(undefined)
    vi.spyOn(store, 'loadPrices').mockResolvedValue([{ modelId: 'big', inPerM: 3, outPerM: 15 }])
    const save = vi.spyOn(store, 'save').mockResolvedValue(GW_ROW)
    const savePrices = vi.spyOn(store, 'savePrices').mockResolvedValue([])
    const loadRoutes = vi.spyOn(store, 'loadRoutes').mockResolvedValue(undefined)
    const w = mountEditView()
    await flushPromises()
    const vm = w.vm as unknown as Vm
    vm.openEdit(GW_ROW)
    await flushPromises()
    return { vm, save, savePrices, loadRoutes, store }
  }

  it('loads the stored prices into the dialog and saves billing, budget and prices', async () => {
    const { vm, save, savePrices } = await openedEditor()
    expect(vm.gw.prices.big).toMatchObject({ inPerM: 3, outPerM: 15 })
    vm.gw.billing = 'free'
    vm.gw.budgetUsd = 80
    vm.gw.prices.big.outPerM = 20
    await vm.save()
    expect(save.mock.calls[0][0]).toMatchObject({ billing: 'free', budgetUsd: 80 })
    expect(savePrices).toHaveBeenCalledWith('house-llm', [
      { modelId: 'big', inPerM: 3, outPerM: 20 },
    ])
  })

  it('clears an emptied budget with null on update', async () => {
    const { vm, save } = await openedEditor()
    vm.gw.budgetUsd = undefined
    await vm.save()
    expect(save.mock.calls[0][0].budgetUsd).toBeNull()
  })

  it('does not resend the redacted proxy unless the user edited it', async () => {
    const { vm, save } = await openedEditor()
    await vm.save()
    expect('proxyUrl' in save.mock.calls[0][0]).toBe(false)
    vm.gw.proxyUrl = 'http://other:3128'
    await vm.save()
    expect(save.mock.calls[1][0].proxyUrl).toBe('http://other:3128')
    vm.gw.proxyUrl = ''
    await vm.save()
    expect(save.mock.calls[2][0].proxyUrl).toBeNull()
  })

  it('shows the backend reason when the proxy carries a credential, and keeps the dialog open', async () => {
    const { vm, save } = await openedEditor()
    save.mockRejectedValueOnce(
      new ApiError({
        kind: 'http',
        status: 400,
        message: 'bad',
        messages: ['proxyUrl must not carry a user name or password'],
      }),
    )
    vm.gw.proxyUrl = 'http://u:p@proxy:3128'
    expect(await vm.save()).toBe(false)
    expect(ElMessage.error).toHaveBeenCalledWith(
      expect.stringContaining('aiProviders.gw.proxyRefused'),
    )
  })

  it('asks before saving a money budget with a routed paid model that has no price', async () => {
    const { vm, save, store, savePrices } = await openedEditor()
    store.routes = [{ id: 'p', route: { providerId: 'house-llm', modelId: 'unpriced' } }] as never
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    expect(await vm.save()).toBe(false)
    expect(save).not.toHaveBeenCalled()
    expect(vi.mocked(ElMessageBox.confirm).mock.calls.at(-1)?.[0]).toBe(
      'aiProviders.gw.unpricedConfirm',
    )
    await vm.save() // confirmed this time
    expect(save).toHaveBeenCalledTimes(1)
    expect(savePrices).toHaveBeenCalledTimes(1)
  })

  it('shows a blocked badge and clears the block from the row menu after a confirm', async () => {
    api.list.mockResolvedValue([{ ...row, blockedReason: 'upstream-credential-rejected' }])
    api.clearBlock.mockResolvedValue({ cleared: 'acme' })
    api.get.mockResolvedValue({ ...row })
    const w = mountView()
    await flushPromises()
    expect(w.find('[data-test="blocked-badge"]').exists()).toBe(true)
    expect(w.findAll('.item').map((i) => i.attributes('data-cmd'))).toEqual(
      expect.arrayContaining(['recheck', 'clear-block']),
    )
    await w.findComponent(stubs.ElDropdown).vm.$emit('command', 'clear-block')
    await flushPromises()
    expect(ElMessageBox.confirm).toHaveBeenCalled()
    expect(api.clearBlock).toHaveBeenCalledWith('acme')
    expect(api.get).toHaveBeenCalledWith('acme')
  })

  it('does not clear when the confirm is cancelled', async () => {
    api.list.mockResolvedValue([{ ...row, blockedReason: 'x' }])
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    const w = mountView()
    await flushPromises()
    await w.findComponent(stubs.ElDropdown).vm.$emit('command', 'clear-block')
    await flushPromises()
    expect(api.clearBlock).not.toHaveBeenCalled()
  })

  it('swaps in the Usage tab', async () => {
    api.list.mockResolvedValue([row])
    const w = mountView()
    await flushPromises()
    await w.get('[data-tab=usage]').trigger('click')
    expect(w.find('.usage-tab').exists()).toBe(true)
  })
})
