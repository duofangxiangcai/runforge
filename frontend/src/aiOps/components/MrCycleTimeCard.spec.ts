// Prevent the real ui-kit from loading (it imports element-plus CSS which jsdom can't parse).
import { vi, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

// t helper: returns the key, but when interpolation values are given it appends them so tests can
// assert on data values (e.g. count: 47 → 'mrCycleTime.count 47'). Must be defined via vi.hoisted
// so the reference is captured before vi.mock's factory runs.
const { t } = vi.hoisted(() => {
  const t = (k: string, vals?: Record<string, unknown>) => {
    if (!vals) return k
    return `${k} ${Object.values(vals).join(' ')}`
  }
  return { t }
})

vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t, locale: 'en' }) }))

import { mount } from '@vue/test-utils'
import MrCycleTimeCard from './MrCycleTimeCard.vue'

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
})

const stubs = {
  ElCard: { template: '<div><slot /></div>' },
  ElTag: { template: '<span><slot /></span>' },
  ElEmpty: { template: '<div class="empty" />' },
  ElAlert: { template: '<div />' },
}

it('renders the average days and merged-MR count', () => {
  const view = {
    asOf: '2026-06-20',
    scope: 'org' as const,
    avgDays: 3.2,
    count: 47,
    target: 2,
    rag: 'amber' as const,
  }
  const w = mount(MrCycleTimeCard, {
    props: { view, loading: false, notReady: false, error: null },
    global: { stubs, mocks: { $t: t }, provide: { useI18n: () => ({ t }) } },
  })
  expect(w.text()).toContain('3.2d')
  expect(w.text()).toContain('47')
  // asOf '2026-06-20' = midnight UTC → Berlin CEST (UTC+2) → 02:00; proves zone-formatted time renders
  expect(w.text()).toContain('02:00')
})

it('shows the not-ready empty state when notReady and no view', () => {
  const w = mount(MrCycleTimeCard, {
    props: { view: null, loading: false, notReady: true, error: null },
    global: { stubs, mocks: { $t: t }, provide: { useI18n: () => ({ t }) } },
  })
  expect(w.find('.empty').exists()).toBe(true)
})

const view = {
  asOf: '2026-06-20',
  scope: 'self' as const,
  avgDays: 3.2,
  count: 5,
  target: 2,
  rag: 'amber' as const,
}

function mountCard(v: Record<string, unknown>) {
  return mount(MrCycleTimeCard, {
    props: { view: v as never, loading: false, notReady: false, error: null },
    global: {
      stubs: {
        ...stubs,
        ElTag: {
          props: ['type'],
          template: '<span class="tag" :data-type="type"><slot /></span>',
        },
        ElEmpty: {
          props: ['description'],
          template: '<div class="empty">{{ description }}<slot /></div>',
        },
        RouterLink: { props: ['to'], template: '<a class="link" :href="to"><slot /></a>' },
      },
      mocks: { $t: t },
    },
  })
}

// The design's empty state is `count === 0` for self scope; `matched` is optional on the contract.
it('shows the empty state for a self view with no merged MRs even without `matched`', () => {
  const w = mountCard({ ...view, avgDays: null, count: 0 })
  expect(w.find('.empty').exists()).toBe(true)
})

// No merged MRs can mean no GitLab token in /settings: the empty state says so and links there.
it('points an empty self view at the GitLab token in Settings', () => {
  const w = mountCard({ ...view, avgDays: null, count: 0, matched: false })
  expect(w.find('.empty').text()).toContain('mrCycleTime.noMrs')
  expect(w.find('a.link').attributes('href')).toBe('/settings')
})

// A verdict without the threshold it was measured against says little.
it('shows the target the RAG verdict was measured against', () => {
  const w = mountCard(view)
  expect(w.text()).toContain('mrCycleTime.target 2d')
})

// `na` is "no data / no target", not a warning.
it('tags a not-applicable verdict as neutral, not as a warning', () => {
  const w = mountCard({ ...view, target: null, rag: 'na' })
  const types = w.findAll('.tag').map((tag) => tag.attributes('data-type'))
  expect(types).not.toContain('warning')
  expect(w.findAll('.tag')[1].attributes('data-type')).toBe('info')
})
