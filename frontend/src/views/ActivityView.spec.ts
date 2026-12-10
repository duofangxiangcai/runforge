// Prevent the real ui-kit from loading (it imports element-plus CSS which jsdom can't parse).
import { vi, beforeEach, describe, it, expect } from 'vitest'
import { nextTick, reactive } from 'vue'
import { setActivePinia, createPinia } from 'pinia'

// t helper: returns the key, but when interpolation values are given it appends them so tests can
// assert on data values (e.g. runId: '12' → 'activity.filteredByRun 12'). Must be defined via
// vi.hoisted so the reference is captured before vi.mock's factory runs.
const { t, routeHolder } = vi.hoisted(() => {
  const t = (k: string, vals?: Record<string, unknown>) => {
    if (!vals) return k
    return `${k} ${Object.values(vals).join(' ')}`
  }
  // A holder rather than the route object itself: the route the view watches has to be REACTIVE, and
  // `reactive()` cannot be called from a hoisted factory. `beforeEach` puts a fresh reactive route in
  // here, and `useRoute()` reads it at setup time.
  const routeHolder: { current: { query: Record<string, string> } } = { current: { query: {} } }
  return { t, routeHolder }
})

vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t, locale: 'en' }) }))

const push = vi.fn()
vi.mock('vue-router', () => ({
  useRoute: () => routeHolder.current,
  useRouter: () => ({ push }),
  RouterLink: { template: '<a><slot /></a>' },
}))

import { mount, flushPromises } from '@vue/test-utils'
import ActivityView from './ActivityView.vue'
import { useActivityStore } from '@/stores/activity'

// Every UiTag on this page (outcome/axis/attribution tags in the timeline too) stubs to the same
// generic shape, so the affordance's own template class (`run-filter-tag` / `run-filter-clear`) is
// what makes it selectable in isolation — plain `.tag`/`button` selectors would match the wrong node.
const stubs = {
  ElOption: {
    props: ['label', 'value', 'disabled'],
    template: '<option :value="value" :disabled="disabled">{{ label ?? value }}</option>',
  },
  AppPage: { template: '<div><slot name="header" /><slot /></div>' },
  ElAlert: { template: '<div />' },
  ElSelect: { template: '<div />' },
  ElInput: { template: '<div />' },
  ElCard: { template: '<div><slot /></div>' },
  ElEmpty: { template: '<div class="empty" />' },
  ElTag: { template: '<span class="tag"><slot /></span>' },
  ElButton: { template: '<button><slot /></button>' },
  ElFormItem: { template: '<div class="fi"><slot /></div>' },
  LoadErrorAlert: {
    props: ['title', 'detail'],
    emits: ['retry'],
    template: '<div class="lea" @click="$emit(\'retry\')">{{ title }} {{ detail }}</div>',
  },
  RouterLink: { template: '<a><slot /></a>' },
  KpiCards: true,
}

function mountView() {
  return mount(ActivityView, { global: { stubs, mocks: { $t: t } } })
}

describe('ActivityView — deep-link prefill from the route query', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    routeHolder.current = reactive({ query: {} })
  })

  it('prefills both runId and action from ?runId=…&action=… and shows the tag naming both', async () => {
    routeHolder.current.query = { runId: '12', action: 'workflow.watch.stale' }
    const w = mountView()
    await flushPromises()
    await nextTick()

    expect(useActivityStore().filters.runId).toBe('12')
    expect(useActivityStore().filters.action).toBe('workflow.watch.stale')
    expect(w.find('.run-filter-tag').exists()).toBe(true)
    expect(w.find('.run-filter-tag').text()).toBe(
      'activity.filteredByRunAndAction 12 workflow.watch.stale',
    )
  })

  it('discloses an action-only filter (no runId) — the reachable ?action=… URL', async () => {
    routeHolder.current.query = { action: 'workflow.watch.stale' }
    const w = mountView()
    await flushPromises()
    await nextTick()

    expect(useActivityStore().filters.runId).toBe('')
    expect(useActivityStore().filters.action).toBe('workflow.watch.stale')
    // The constraint is real (queryFrom sends `action` regardless of `runId`) so it must be visible.
    expect(w.find('.run-filter-tag').exists()).toBe(true)
    expect(w.find('.run-filter-tag').text()).toBe('activity.filteredByAction workflow.watch.stale')
  })

  it('the clear affordance lifts the constraint', async () => {
    routeHolder.current.query = { runId: '12', action: 'workflow.watch.stale' }
    const w = mountView()
    await flushPromises()
    await nextTick()
    expect(w.find('.run-filter-tag').exists()).toBe(true)

    await w.find('.run-filter-clear').trigger('click')
    await flushPromises()
    await nextTick()

    expect(useActivityStore().filters.runId).toBe('')
    expect(useActivityStore().filters.action).toBe('')
    expect(w.find('.run-filter-tag').exists()).toBe(false)
  })
})

describe('ActivityView — the route query changes under a reused component instance', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    routeHolder.current = reactive({ query: {} })
  })

  it('re-seeds the filters when only the query changes', async () => {
    routeHolder.current.query = { runId: '12', action: 'workflow.watch.stale' }
    const w = mountView()
    await flushPromises()
    await nextTick()

    // Vue Router reuses this instance for /activity?runId=2, so a mount-only seeding would leave
    // run 12 on screen while the tag claims to name the run the reader clicked through to.
    routeHolder.current.query = { runId: '2', action: 'workflow.watch.late' }
    await flushPromises()
    await nextTick()

    expect(useActivityStore().filters.runId).toBe('2')
    expect(useActivityStore().filters.action).toBe('workflow.watch.late')
    expect(w.find('.run-filter-tag').text()).toBe(
      'activity.filteredByRunAndAction 2 workflow.watch.late',
    )
  })

  it('clears the deep-link filters when the next navigation carries no query', async () => {
    routeHolder.current.query = { runId: '12', action: 'workflow.watch.stale' }
    const w = mountView()
    await flushPromises()
    await nextTick()

    routeHolder.current.query = {}
    await flushPromises()
    await nextTick()

    expect(useActivityStore().filters.runId).toBe('')
    expect(useActivityStore().filters.action).toBe('')
    expect(w.find('.run-filter-tag').exists()).toBe(false)
  })

  it('re-reads the timeline once per query change, and not when the query is unchanged', async () => {
    routeHolder.current.query = { runId: '12' }
    mountView()
    await flushPromises()
    const store = useActivityStore()
    const load = vi.spyOn(store, 'load').mockResolvedValue(undefined)

    routeHolder.current.query = { runId: '2' }
    await flushPromises()
    expect(load).toHaveBeenCalledTimes(1)

    // Same subject, a different instance of the same query object: nothing changed, so nothing is
    // re-read. Without this a navigation that only touched an unrelated query key would reload.
    routeHolder.current.query = { runId: '2' }
    await flushPromises()
    expect(load).toHaveBeenCalledTimes(1)
  })
})

describe('ActivityView — states and keyboard', () => {
  const rec = (id: string, extra = {}) => ({
    id,
    at: '2026-10-01T10:00:00Z',
    actor: 'lorin',
    axis: 'agent',
    backend: 'gitlab',
    action: 'a.b',
    outcome: 'denied',
    ...extra,
  })

  function mountStubbed() {
    setActivePinia(createPinia())
    routeHolder.current = reactive({ query: {} })
    const store = useActivityStore()
    store.load = vi.fn().mockResolvedValue(undefined)
    const w = mountView()
    return { store, w }
  }

  it('shows a loading line, not an empty ul, while the first page loads', async () => {
    const { store, w } = mountStubbed()
    store.loading = true
    await nextTick()
    expect(w.find('.loading').exists()).toBe(true)
    expect(w.find('ul.timeline').exists()).toBe(false)
    expect(w.findAll('.empty')).toHaveLength(1) // detail pane only
  })

  it('a failed load shows the error with retry instead of the empty state', async () => {
    const { store, w } = mountStubbed()
    store.error = 'boom'
    await nextTick()
    expect(w.find('.lea').text()).toContain('common.loadFailed boom')
    expect(w.findAll('.empty')).toHaveLength(1) // only the detail pane
    ;(store.load as ReturnType<typeof vi.fn>).mockClear()
    await w.find('.lea').trigger('click')
    expect(store.load).toHaveBeenCalledTimes(1)
  })

  it('timeline rows are keyboard operable and use translated outcome labels', async () => {
    const { store, w } = mountStubbed()
    store.records = [rec('r1')] as never
    const select = vi.spyOn(store, 'select').mockResolvedValue(undefined)
    await nextTick()
    // A native button: Enter/Space activate it as a click, and it is focusable without a tabindex.
    const row = w.find('li > button.event')
    expect(row.attributes('type')).toBe('button')
    expect(row.text()).toContain('activity.outcomeDenied')
    await row.trigger('click')
    expect(select).toHaveBeenCalledTimes(1)
  })

  it('a load-more failure renders inside the timeline card with a retry', async () => {
    const { store, w } = mountStubbed()
    store.records = [rec('r1')] as never
    store.nextCursor = 'c'
    store.loadMoreError = 'page 2 failed'
    const more = vi.spyOn(store, 'loadMore').mockResolvedValue(undefined)
    await nextTick()
    const alert = w.find('.more-error')
    expect(alert.text()).toContain('page 2 failed')
    await alert.trigger('click')
    expect(more).toHaveBeenCalled()
  })

  it('Reset restores the default filters and reloads', async () => {
    const { store, w } = mountStubbed()
    store.filters.outcome = 'error'
    store.filters.windowDays = 30
    await nextTick()
    ;(store.load as ReturnType<typeof vi.fn>).mockClear()
    await w.find('.filters-reset').trigger('click')
    expect(store.filters.outcome).toBe('')
    expect(store.filters.windowDays).toBe(7)
    expect(store.load).toHaveBeenCalledTimes(1)
  })

  it('the cross-link is a button that pushes the route', async () => {
    const { store, w } = mountStubbed()
    store.selected = rec('r1', { crossLink: { to: '/mr', label: 'Open', ref: 'x' } }) as never
    await nextTick()
    await w.find('.xlink button').trigger('click')
    expect(push).toHaveBeenCalledWith('/mr')
  })
})
