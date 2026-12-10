import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

const route = vi.hoisted(() => ({ query: { connector: 'erpnext' } }))
vi.mock('vue-router', () => ({ useRoute: () => route }))
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({
    t: (k: string, p?: { system?: string }) => (p?.system ? `${k}:${p.system}` : k),
  }),
}))

import ConnectorStartView from './ConnectorStartView.vue'

const setOpener = (value: unknown) =>
  Object.defineProperty(window, 'opener', { value, configurable: true })

const stubs = {
  ElButton: {
    props: ['loading'],
    emits: ['click'],
    template:
      '<button :data-test="$attrs[\'data-test\']" @click="$emit(\'click\')"><slot /></button>',
  },
}

afterEach(() => {
  sessionStorage.clear()
  setOpener(null)
  route.query.connector = 'erpnext'
})

describe('ConnectorStartView', () => {
  it('shows the system and one button; the click asks the opener to go, once', async () => {
    const postMessage = vi.fn()
    setOpener({ postMessage })
    const w = mount(ConnectorStartView, { global: { stubs } })
    expect(w.find('[data-test="connector-start-logo"]').attributes('alt')).toBe('ERPNext')
    expect(w.text()).toContain('settings.connectStartTitle:ERPNext')
    expect(sessionStorage.getItem('connector.popup')).toBe('1')
    await w.get('[data-test="connector-start-go"]').trigger('click')
    await w.get('[data-test="connector-start-go"]').trigger('click')
    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(postMessage).toHaveBeenCalledWith({ type: 'connector-oauth-go' }, window.location.origin)
    expect(w.text()).toContain('settings.connectStarting')
  })

  it('shows the GitLab logo for GitLab', () => {
    route.query.connector = 'gitlab'
    setOpener({ postMessage: vi.fn() })
    const w = mount(ConnectorStartView, { global: { stubs } })
    expect(w.find('[data-test="connector-start-logo"]').attributes('alt')).toBe('GitLab')
  })

  it('an unknown or missing system shows no title, no text and no button, even in a popup', async () => {
    for (const connector of ['', 'nope']) {
      route.query.connector = connector
      setOpener({ postMessage: vi.fn() })
      const w = mount(ConnectorStartView, { global: { stubs } })
      await w.vm.$nextTick()
      expect(w.text()).not.toContain('settings.connectStartTitle')
      expect(w.text()).not.toContain('settings.connectStartText')
      expect(w.find('[data-test="connector-start-go"]').exists()).toBe(false)
      expect(w.find('[data-test="connector-start-orphan"]').exists()).toBe(true)
      expect(sessionStorage.getItem('connector.popup')).toBeNull()
    }
  })

  it('opened without an opener, it points to the settings page instead of a button', async () => {
    const w = mount(ConnectorStartView, { global: { stubs } })
    await w.vm.$nextTick()
    expect(w.find('[data-test="connector-start-go"]').exists()).toBe(false)
    expect(w.find('[data-test="connector-start-orphan"]').exists()).toBe(true)
    expect(sessionStorage.getItem('connector.popup')).toBeNull()
  })
})
