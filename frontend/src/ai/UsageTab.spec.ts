// Element Plus is stubbed where jsdom cannot parse its CSS.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { mount, flushPromises } from '@vue/test-utils'

const { api } = vi.hoisted(() => ({
  api: { calls: vi.fn(), state: vi.fn(), setVerificationMode: vi.fn(), list: vi.fn() },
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
vi.mock('@/ai/aiProviderApi', () => ({ createAiProviderApi: () => api }))
vi.mock('@/components/LoadErrorAlert.vue', () => ({
  default: { emits: ['retry'], template: '<div class="err" @click="$emit(\'retry\')" />' },
}))
vi.mock('@/agent/runStatus', () => ({ demoToken: () => 't' }))
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t: (k: string) => k }),
  ElMessage: { success: vi.fn(), error: vi.fn() },
}))

import { ElMessage } from 'element-plus'
import { ApiError } from '@/api'
import UsageTab from './UsageTab.vue'
import { useAiProvidersStore } from '@/stores/aiProviders'

const call = (over: object) => ({
  at: '2026-10-28T10:00:00.000Z',
  purpose: 'agent.opencode',
  callerKind: 'attempt',
  callerRef: '7',
  ticketId: 'T-1',
  outcome: 'refused',
  reason: 'budget-day',
  detail: 'day budget reached',
  written: true,
  ...over,
})

const stubs = {
  ElCard: { template: '<div><slot /></div>' },
  ElButton: {
    emits: ['click'],
    template: '<button @click="$emit(\'click\')"><slot /></button>',
  },
  WorkTable: {
    props: ['data'],
    template: `<div class="list"><div v-if="!data.length" class="empty"><slot name="empty" /></div>
      <div v-for="(r, i) in data" :key="i" class="row">
        <slot name="at" :row="r" /><slot name="caller" :row="r" /><slot name="reason" :row="r" />
      </div></div>`,
  },
  ElDialog: {
    props: ['modelValue', 'onSubmit'],
    template:
      '<div v-if="modelValue" class="dlg"><slot /><button class="save" @click="onSubmit()" /></div>',
  },
  ElFormItem: { template: '<div><slot /></div>' },
  ElSwitch: { props: ['modelValue'], template: '<input type="checkbox" class="sw" />' },
  ElTag: { template: '<span class="tag"><slot /></span>' },
}

const mountTab = () =>
  mount(UsageTab, { global: { stubs: stubs, mocks: { $t: (k: string) => k } } })

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  vi.useFakeTimers()
  api.calls.mockResolvedValue([call({}), call({ written: false, reason: 'rate-limited' })])
  api.state.mockResolvedValue({ verification: { mode: false, lock: null } })
})
afterEach(() => vi.useRealTimers())

describe('UsageTab', () => {
  it('Retry after a failed load clears the shared error and shows the list again', async () => {
    api.calls.mockRejectedValueOnce(new Error('down'))
    api.list.mockResolvedValue([])
    const w = mountTab()
    await flushPromises()
    expect(w.find('.err').exists()).toBe(true)
    await w.get('.err').trigger('click')
    await flushPromises()
    expect(w.find('.err').exists()).toBe(false)
    expect(w.findAll('.row')).toHaveLength(2)
    w.unmount()
  })

  it('lists refusals with reason, caller and ticket, ring entries marked', async () => {
    const w = mountTab()
    await flushPromises()
    expect(api.calls).toHaveBeenCalledWith('refused')
    expect(w.findAll('.row')).toHaveLength(2)
    expect(w.text()).toContain('budget-day')
    expect(w.text()).toContain('attempt 7')
    expect(w.text()).toContain('aiProviders.usage.ringOnly')
  })

  it('shows the empty text with no refusals', async () => {
    api.calls.mockResolvedValue([])
    const w = mountTab()
    await flushPromises()
    expect(w.find('.empty').text()).toBe('aiProviders.usage.empty')
  })

  it('refreshes every 5 s and on the button, and stops on unmount', async () => {
    const w = mountTab()
    await flushPromises()
    expect(api.calls).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(api.calls).toHaveBeenCalledTimes(2)
    await w.get('[data-test="refresh"]').trigger('click')
    expect(api.calls).toHaveBeenCalledTimes(3)
    w.unmount()
    await vi.advanceTimersByTimeAsync(15000)
    expect(api.calls).toHaveBeenCalledTimes(3)
  })

  it('shows the load error instead of the list', async () => {
    api.calls.mockRejectedValue(new Error('boom'))
    const w = mountTab()
    await flushPromises()
    expect(w.find('.err').exists()).toBe(true)
  })

  it('edits the verification switch through the dialog and saves it', async () => {
    api.setVerificationMode.mockResolvedValue({ verificationMode: true })
    const store = useAiProvidersStore()
    await store.loadState()
    const w = mountTab()
    await flushPromises()
    expect(w.get('[data-test="verification-state"]').text()).toBe(
      'aiProviders.usage.verificationOff',
    )
    await w.get('[data-test="verification-edit"]').trigger('click')
    const vm = w.vm as unknown as { form: { verificationMode: boolean } }
    vm.form.verificationMode = true
    await w.get('.save').trigger('click')
    await flushPromises()
    expect(api.setVerificationMode).toHaveBeenCalledWith(true)
    expect(ElMessage.success).toHaveBeenCalled()
  })

  it('shows the backend refusal when the switch cannot be saved', async () => {
    api.setVerificationMode.mockRejectedValue(
      new ApiError({ kind: 'http', status: 409, message: 'x', messages: ['locked by env'] }),
    )
    const store = useAiProvidersStore()
    await store.loadState()
    const w = mountTab()
    await flushPromises()
    await w.get('[data-test="verification-edit"]').trigger('click')
    await w.get('.save').trigger('click')
    await flushPromises()
    expect(ElMessage.error).toHaveBeenCalledWith('aiProviders.usage.saveFailed')
  })
})
