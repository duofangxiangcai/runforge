import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'

// The real ui-kit imports element-plus CSS, which jsdom cannot parse.
vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: (k: string) => k, locale: 'en' }) }))

const store = reactive({
  profiles: [] as unknown[],
  tabs: [] as { id: string; title: string; status: string; message?: string }[],
  activeTabId: null as string | null,
  error: null as string | null,
  loadProfiles: vi.fn(() => Promise.resolve()),
  openTab: vi.fn(() => Promise.resolve()),
  setActive: vi.fn((id: string) => {
    store.activeTabId = id
  }),
  closeTab: vi.fn(),
  session: vi.fn(() => null),
  markDisconnected: vi.fn(),
})
vi.mock('@/stores/terminal', () => ({ useTerminalStore: () => store }))

import { mount } from '@vue/test-utils'
import TerminalView from './TerminalView.vue'

// Follows the tabs contract used by the page: `tabs` items `{ id, label }`, a `label-<id>` slot per
// tab, `update:modelValue` with the picked id, and a close reported as `tab-delete` with the id.
// The stub declares `inheritAttrs: false` and binds `$attrs` onto its inner element, so a class set
// on the tabs component lands on an element without the page's scoped-style attribute.
const ElTabs = {
  name: 'ElTabs',
  inheritAttrs: false,
  // Boolean, so a bare `closable` attribute reads as true.
  props: { modelValue: null, tabs: Array, closable: Boolean, showContent: Boolean },
  emits: ['update:modelValue', 'tab-delete'],
  template: `
    <div class="tabs">
      <div class="el-tabs" v-bind="$attrs">
        <div v-for="tab in tabs" :key="tab.id" class="tab" :data-active="tab.id === modelValue">
          <button class="tab__pick" @click="$emit('update:modelValue', tab.id)">
            <slot :name="'label-' + tab.id" :tab="tab">{{ tab.label }}</slot>
          </button>
          <button v-if="closable" class="tab__close" @click="$emit('tab-delete', String(tab.id))" />
        </div>
      </div>
    </div>
  `,
}

const stubs = {
  AppPage: { template: '<div><slot name="header" /><slot /></div>' },
  ElTabs,
  ElTag: { props: ['type'], template: '<span class="tag" :data-type="type"><slot /></span>' },
  ElButton: {
    props: ['loading'],
    template:
      '<button class="btn" :data-loading="String(!!loading)" @click="$emit(\'click\')"><slot /></button>',
  },
  ConnectionSettingsDialog: true,
  TerminalPane: true,
}

describe('TerminalView tab strip', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    store.tabs = [
      { id: 't1', title: 'Mock FS', status: 'connected' },
      { id: 't2', title: 'build-box', status: 'error', message: 'refused' },
    ]
    store.activeTabId = 't1'
  })

  it('draws one closable tab per open session with its status next to the title', () => {
    const w = mount(TerminalView, { global: { stubs, mocks: { $t: (k: string) => k } } })
    const tabs = w.findAll('.tab')
    expect(tabs).toHaveLength(2)
    expect(tabs[0].attributes('data-active')).toBe('true')
    expect(tabs[1].text()).toContain('build-box')
    expect(tabs[1].find('.tag').attributes('data-type')).toBe('danger')
    expect(w.findAll('.tab__close')).toHaveLength(2)
  })

  it('activates the tab the user picks', async () => {
    const w = mount(TerminalView, { global: { stubs, mocks: { $t: (k: string) => k } } })
    await w.findAll('.tab__pick')[1].trigger('click')
    expect(store.setActive).toHaveBeenCalledWith('t2')
  })

  it('closes the tab whose close control is pressed', async () => {
    const w = mount(TerminalView, { global: { stubs, mocks: { $t: (k: string) => k } } })
    await w.findAll('.tab__close')[1].trigger('click')
    expect(store.closeTab).toHaveBeenCalledWith('t2')
  })

  it('puts the tab strip margin on an element its scoped style reaches', () => {
    const w = mount(TerminalView, { global: { stubs, mocks: { $t: (k: string) => k } } })
    const strip = w.find('.tab-strip')
    expect(strip.exists()).toBe(true)
    // The scoped `.tab-strip` rule compiles to `.tab-strip[data-v-...]`.
    expect(strip.element.getAttributeNames().some((n) => n.startsWith('data-v-'))).toBe(true)
    expect(strip.find('.tabs').exists()).toBe(true)
  })

  it('shows a localized status label, not the raw status string', () => {
    const w = mount(TerminalView, { global: { stubs, mocks: { $t: (k: string) => k } } })
    expect(w.findAll('.tag')[1].text()).toBe('terminal.status.error')
    expect(w.text()).not.toContain('host-key-mismatch')
  })

  it('keeps Open tab pending while a tab is opening, so it cannot be clicked twice', async () => {
    let done!: () => void
    store.openTab.mockImplementationOnce(() => new Promise<void>((r) => (done = r)))
    const w = mount(TerminalView, { global: { stubs, mocks: { $t: (k: string) => k } } })
    const open = w.findAll('.btn')[0]
    await open.trigger('click')
    expect(open.attributes('data-loading')).toBe('true')
    await open.trigger('click')
    expect(store.openTab).toHaveBeenCalledTimes(1)
    done()
    await vi.waitFor(() => expect(open.attributes('data-loading')).toBe('false'))
  })
})
