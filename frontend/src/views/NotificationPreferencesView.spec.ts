// A failed preferences load shows the error with a retry, never an empty list.
import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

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
  ElMessage: { error: vi.fn() },
}))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ currentUser: { username: 'lorin' } }) }))
vi.mock('@/agent/runStatus', () => ({ demoToken: () => null }))

const { listPreferences } = vi.hoisted(() => ({ listPreferences: vi.fn() }))
vi.mock('@/notification/provider', () => ({
  createFetchNotificationProvider: () => ({ listPreferences }),
}))

import NotificationPreferencesView from './NotificationPreferencesView.vue'

const stubs = {
  AppPage: { template: '<div><slot name="header" /><slot /></div>' },
  ElAlert: { template: '<div><slot /></div>' },
  ElButton: { template: '<button v-bind="$attrs"><slot /></button>' },
  WorkTable: { template: '<div class="list"><slot name="empty" /></div>' },
  ElCard: true,
  ElEmpty: true,
}

describe('NotificationPreferencesView', () => {
  it('renders the load error and no list when loading fails', async () => {
    listPreferences.mockRejectedValue(new Error('boom'))
    const w = mount(NotificationPreferencesView, { global: { stubs } })
    await flushPromises()
    expect(w.find('[data-test="load-error-retry"]').exists()).toBe(true)
    expect(w.text()).toContain('boom')
    expect(w.find('.list').exists()).toBe(false)
  })

  it('shows the empty text for an empty kind list', async () => {
    listPreferences.mockResolvedValue({ global: null, kinds: [] })
    const w = mount(NotificationPreferencesView, { global: { stubs } })
    await flushPromises()
    expect(w.text()).toContain('notification.preferences.empty')
  })
})
