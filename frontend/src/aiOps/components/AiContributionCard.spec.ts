// Prevent the real ui-kit from loading (it imports element-plus CSS which jsdom can't parse).
import { vi, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

// t helper: returns the key, and appends interpolation values so tests can assert on them.
const { t } = vi.hoisted(() => {
  const t = (k: string, vals?: Record<string, unknown>) => {
    if (!vals) return k
    return `${k} ${Object.values(vals).join(' ')}`
  }
  return { t }
})

vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t, locale: 'en' }) }))

import { mount } from '@vue/test-utils'
import AiContributionCard from './AiContributionCard.vue'
import { workTableStub } from '@/test/workTableStub'

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
})

const stubs = {
  ElCard: { template: '<div><slot /></div>' },
  ElTag: { template: '<span><slot /></span>' },
  ElEmpty: { template: '<div class="empty" />' },
  ElAlert: { template: '<div />' },
  WorkTable: workTableStub,
}

const base = {
  asOf: '2026-06-20T00:00:00Z',
  tagged: 50,
  ai: 10,
  total: 100,
  pct: 50,
  authors: [
    { name: 'A', email: 'a@x', tagged: 4, ai: 1, total: 4 },
    { name: 'B', email: 'b@x', tagged: 0, ai: 3, total: 4 },
  ],
}

function mountCard(view: unknown) {
  return mount(AiContributionCard, {
    props: { view: view as never, loading: false, notReady: false, error: null },
    global: { stubs, mocks: { $t: t } },
  })
}

it('rates each author by the AI subset, not by the tag count', () => {
  const w = mountCard({ ...base, scope: 'org' })
  const cells = w.findAll('tbody td:last-child').map((c) => c.text())
  // B has 3 of 4 AI commits, A has 1 of 4; the tag counts would order them the other way round.
  expect(cells).toEqual(['75%', '25%'])
  // The headline is ai/total (10 of 100), not the tag rate `pct`.
  expect(w.text()).toContain('10%')
})

it('shows no per-author table outside the org scope', () => {
  const w = mountCard({ ...base, scope: 'self', matched: true })
  expect(w.find('tbody').exists()).toBe(false)
})
