import { describe, expect, it, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
// Imported once at load (vi.mock is hoisted above these), so no test's timeout pays for the import.
import { useAuthStore } from '@/stores/auth'
import SettingsView from './SettingsView.vue'

vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: (k: string) => k, locale: 'en' }) }))

const Slotted = { template: '<div><slot /><slot name="header" /></div>' }
const stubs = {
  ConnectorCard: true,
  IntegrationsTab: { template: '<div data-test="integrations-tab" />' },
  MyAccessSection: true,
  DiagnosticsTab: { template: '<div data-test="diagnostics-tab" />' },
  ElTabs: {
    props: ['modelValue', 'tabs'],
    template: '<div data-test="settings-tabs">{{ tabs.map((x) => x.id).join() }}</div>',
  },
  AppPage: Slotted,
  ElAlert: Slotted,
}

describe('SettingsView', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
  })

  it('titles the page and shows one server-persisted card per connector, and nothing else', () => {
    const wrapper = mount(SettingsView, {
      global: { stubs, mocks: { $t: (k: string) => k } },
    })
    expect(wrapper.text()).toContain('settings.title')
    expect(wrapper.findAllComponents({ name: 'ConnectorCard' })).toHaveLength(3)
    expect(wrapper.find('button').exists()).toBe(false)
  })

  it('non-Admin does not see the Integrations tab', () => {
    useAuthStore().currentUser = { username: 'u', role: 'Developer' } as never
    const wrapper = mount(SettingsView, { global: { stubs, mocks: { $t: (k: string) => k } } })
    expect(wrapper.find('[data-test="settings-tabs"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="integrations-tab"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="diagnostics-tab"]').exists()).toBe(false)
  })

  it('Admin gets all three tabs', () => {
    useAuthStore().currentUser = { username: 'a', role: 'Admin' } as never
    const wrapper = mount(SettingsView, { global: { stubs, mocks: { $t: (k: string) => k } } })
    expect(wrapper.find('[data-test="settings-tabs"]').text()).toBe(
      'connections,integrations,diagnostics',
    )
  })
})
