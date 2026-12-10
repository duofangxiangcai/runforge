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
import CommitTagCard from './CommitTagCard.vue'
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

it('shows each author’s own rate, not the org headline', () => {
  const view = {
    asOf: '2026-06-20T00:00:00Z',
    scope: 'org' as const,
    tagged: 50,
    ai: 10,
    total: 100,
    pct: 50,
    authors: [
      { name: 'A', email: 'a@x', tagged: 1, ai: 0, total: 4 },
      { name: 'B', email: 'b@x', tagged: 3, ai: 0, total: 4 },
    ],
  }
  const w = mount(CommitTagCard, {
    props: { view, loading: false, notReady: false, error: null },
    global: { stubs, mocks: { $t: t }, provide: { useI18n: () => ({ t }) } },
  })
  const cells = w.findAll('tbody td:last-child').map((c) => c.text())
  // sortedAuthors orders by rate descending, so B (75%) renders before A (25%). tagPct rounds to
  // one decimal: 1/4 -> 25, 3/4 -> 75 — the exact fmtPct() output (`${pct}%`), not a guessed literal
  // (see the task's note on not bending the component to match a guessed string).
  expect(cells).toEqual(['75%', '25%'])
  // Neither author row equals the org-level headline (50%).
  expect(cells).not.toContain('50%')
})

it('renders — for an author with no commits instead of NaN%', () => {
  const view = {
    asOf: '2026-06-20T00:00:00Z',
    scope: 'org' as const,
    tagged: 3,
    ai: 0,
    total: 4,
    pct: 75,
    authors: [
      { name: 'A', email: 'a@x', tagged: 3, ai: 0, total: 4 },
      { name: 'C', email: 'c@x', tagged: 0, ai: 0, total: 0 },
    ],
  }
  const w = mount(CommitTagCard, {
    props: { view, loading: false, notReady: false, error: null },
    global: { stubs, mocks: { $t: t }, provide: { useI18n: () => ({ t }) } },
  })
  const cells = w.findAll('tbody td:last-child').map((c) => c.text())
  expect(cells).not.toContain('NaN%')
  expect(cells).toContain('—')
})
