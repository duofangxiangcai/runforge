import { vi, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: (k: string) => k, locale: 'en' }) }))

import { mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import KpiRateCard from './KpiRateCard.vue'

beforeEach(() => setActivePinia(createPinia()))

// WorkTable declares `inheritAttrs: false` and binds `$attrs` onto the inner ElTable, while Vue
// puts the parent's scoped-style attribute on the component's ROOT element (its wrapper div). A
// `class` set on `<WorkTable>` therefore lands on an element without that attribute, and a scoped
// rule for the class never matches it. This stand-in reproduces exactly that split.
const attrsOnInnerTable = defineComponent({
  name: 'WorkTable',
  inheritAttrs: false,
  setup:
    (_props, { attrs }) =>
    () =>
      h('div', { class: 'work-table-wrapper' }, [h('table', attrs)]),
})

const props = {
  title: 'T',
  error: null,
  loading: false,
  notReady: false,
  noMatch: false,
  loadingText: '',
  notReadyText: '',
  notReadyIcon: '',
  noMatchText: '',
  asOf: '2026-06-20T00:00:00Z',
  pct: 50,
  isOrg: true,
  scopeLabel: 'org',
  countText: '1 / 2',
  asOfLabel: 'as of',
  rows: [{ email: 'a@x', name: 'A', count: '1 / 2', pct: 50 }],
  columns: { author: 'Author', count: 'Count', pct: 'Pct' },
}

it('puts the author table margin on an element its scoped style reaches', () => {
  const w = mount(KpiRateCard, {
    props,
    global: {
      stubs: {
        ElCard: { template: '<div><slot /></div>' },
        ElTag: { template: '<span><slot /></span>' },
        WorkTable: attrsOnInnerTable,
      },
    },
  })
  const authors = w.find('.authors')
  expect(authors.exists()).toBe(true)
  // The scoped `.authors` rule compiles to `.authors[data-v-...]`; without the attribute the
  // margin is silently lost.
  expect(authors.element.getAttributeNames().some((n) => n.startsWith('data-v-'))).toBe(true)
  expect(authors.find('.work-table-wrapper').exists()).toBe(true)
})
