import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

function translate(k: string, params?: Record<string, unknown>): string {
  return params ? `${k} ${Object.values(params).join(' ')}` : k
}
vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: translate, locale: 'en' }) }))

const { store, route, router } = await vi.hoisted(async () => {
  const { reactive } = await import('vue')
  const route = reactive({ query: {} as Record<string, string> })
  return {
    route,
    router: {
      push: vi.fn(async (to: { query?: Record<string, string> }) => {
        if (to.query) route.query = to.query
      }),
      replace: vi.fn(async (to: { query?: Record<string, string> }) => {
        if (to.query) route.query = to.query
      }),
    },
    store: reactive({
      tickets: [] as { id: string }[],
      sources: ['erpnext'] as string[],
      availableSources: ['erpnext'] as string[],
      statusesBySource: {},
      credentialMissing: {} as Record<string, boolean>,
      credentialRejected: {} as Record<string, boolean>,
      allCredentialsMissing: false,
      myIdentities: {},
      loading: false,
      error: null as string | null,
      detailLoadingId: null as string | null,
      load: vi.fn(),
      loadVocab: vi.fn(),
      select: vi.fn(),
      refreshSelected: vi.fn(),
    }),
  }
})
vi.mock('vue-router', () => ({ useRoute: () => route, useRouter: () => router }))
vi.mock('@/stores/relay', () => ({ useRelayStore: () => store }))

// The page's own job is the URL and the store selection; its three panes have specs of their own.
const { pane } = vi.hoisted(() => ({
  pane: (name: string) => async () => {
    const { defineComponent, h } = await import('vue')
    return {
      default: defineComponent({
        name,
        props: {
          ticket: { type: Object, default: null },
          selectedId: { type: String, default: null },
          createBlocked: { type: String, default: null },
          access: { type: Object, default: null },
        },
        emits: ['select', 'create', 'created', 'cancel', 'retry', 'settings'],
        setup: (props) => () =>
          h('div', { 'data-pane': name, 'data-ticket': (props.ticket as { id?: string })?.id }),
      }),
    }
  },
}))
vi.mock('@/pipeline/components/TicketDeskList.vue', pane('TicketDeskList'))
vi.mock('@/pipeline/components/TicketDeskDetail.vue', pane('TicketDeskDetail'))
vi.mock('@/pipeline/components/TicketDeskCreate.vue', pane('TicketDeskCreate'))

import PipelineTicketsView from './PipelineTicketsView.vue'

beforeEach(() => {
  vi.clearAllMocks()
  route.query = {}
  store.tickets = [{ id: 'DECN-1' }, { id: 'DECN-2' }]
  store.availableSources = ['erpnext']
  store.load.mockResolvedValue(undefined)
})

describe('PipelineTicketsView', () => {
  it('loads the tickets and their vocabulary, and asks the reader to pick one', async () => {
    const w = mount(PipelineTicketsView)
    await flushPromises()
    expect(store.load).toHaveBeenCalled()
    expect(store.loadVocab).toHaveBeenCalled()
    expect(w.find('[data-test="desk-none"]').exists()).toBe(true)
  })

  it('opens the ticket the URL names once the list is there', async () => {
    route.query = { ticket: 'DECN-2' }
    const w = mount(PipelineTicketsView)
    await flushPromises()
    expect(store.select).toHaveBeenCalledWith('DECN-2')
    expect(w.get('[data-pane="TicketDeskDetail"]').attributes('data-ticket')).toBe('DECN-2')
  })

  it('starts from no selection, so a ticket another page left selected is read in full', async () => {
    route.query = { ticket: 'DECN-2' }
    mount(PipelineTicketsView)
    await flushPromises()
    expect(store.select.mock.calls).toEqual([[null], ['DECN-2']])
  })

  it('still opens tickets after a failed first read and a retry, and reads the open one again', async () => {
    store.load.mockRejectedValueOnce(new Error('502'))
    route.query = { ticket: 'DECN-1' }
    const w = mount(PipelineTicketsView)
    await flushPromises()
    w.findComponent({ name: 'TicketDeskList' }).vm.$emit('retry')
    await flushPromises()
    expect(store.refreshSelected).toHaveBeenCalled()
    w.findComponent({ name: 'TicketDeskList' }).vm.$emit('select', 'DECN-2', 'pointer')
    await flushPromises()
    expect(store.select).toHaveBeenLastCalledWith('DECN-2')
  })

  it('walks the list with the keys without a history step per ticket', async () => {
    const w = mount(PipelineTicketsView)
    await flushPromises()
    w.findComponent({ name: 'TicketDeskList' }).vm.$emit('select', 'DECN-2', 'keys')
    await flushPromises()
    expect(router.replace).toHaveBeenCalledWith({ query: { ticket: 'DECN-2' } })
    expect(router.push).not.toHaveBeenCalled()
  })

  it('does not call a ticket unknown while it is still being read', async () => {
    route.query = { ticket: 'DECN-404' }
    store.detailLoadingId = 'DECN-404'
    const w = mount(PipelineTicketsView)
    await flushPromises()
    expect(w.find('[data-test="desk-unknown"]').exists()).toBe(false)
    store.detailLoadingId = null
  })

  it('says why no ticket can be written instead of opening the form', async () => {
    store.availableSources = []
    route.query = { new: '1' }
    const w = mount(PipelineTicketsView)
    await flushPromises()
    expect(w.find('[data-pane="TicketDeskCreate"]').exists()).toBe(false)
    expect(w.get('[data-test="desk-create-blocked"]').text()).toContain(
      'pipelineTickets.createBlocked',
    )
  })

  it('widens the list with the keys on its handle and keeps the width for the next visit', async () => {
    localStorage.removeItem('aiwb.pipelineTickets.listWidth')
    const w = mount(PipelineTicketsView)
    await flushPromises()
    const handle = w.get('[data-test="desk-resize"]')
    expect(handle.attributes('aria-valuenow')).toBe('580')
    await handle.trigger('keydown', { key: 'ArrowRight' })
    expect(handle.attributes('aria-valuenow')).toBe('596')
    expect(localStorage.getItem('aiwb.pipelineTickets.listWidth')).toBe('596')
    await handle.trigger('keydown', { key: 'Home' })
    expect(handle.attributes('aria-valuenow')).toBe('320')
    localStorage.removeItem('aiwb.pipelineTickets.listWidth')
  })

  it('starts at the width this browser kept', async () => {
    localStorage.setItem('aiwb.pipelineTickets.listWidth', '600')
    const w = mount(PipelineTicketsView)
    await flushPromises()
    expect(w.get('[data-test="desk-resize"]').attributes('aria-valuenow')).toBe('600')
    localStorage.removeItem('aiwb.pipelineTickets.listWidth')
  })

  it('puts a picked ticket in the URL, so back goes to the one before', async () => {
    const w = mount(PipelineTicketsView)
    await flushPromises()
    w.findComponent({ name: 'TicketDeskList' }).vm.$emit('select', 'DECN-1', 'pointer')
    await flushPromises()
    expect(router.push).toHaveBeenCalledWith({ query: { ticket: 'DECN-1' } })
    expect(store.select).toHaveBeenLastCalledWith('DECN-1')
  })

  it('says so when the URL names a ticket the list does not hold', async () => {
    route.query = { ticket: 'DECN-404' }
    const w = mount(PipelineTicketsView)
    await flushPromises()
    expect(w.get('[data-test="desk-unknown"]').text()).toContain('DECN-404')
  })

  it('writes a new ticket in place of the details, and opens it once created', async () => {
    route.query = { ticket: 'DECN-1' }
    const w = mount(PipelineTicketsView)
    await flushPromises()
    w.findComponent({ name: 'TicketDeskList' }).vm.$emit('create')
    await flushPromises()
    expect(route.query).toEqual({ ticket: 'DECN-1', new: '1' })
    expect(w.find('[data-pane="TicketDeskCreate"]').exists()).toBe(true)

    w.findComponent({ name: 'TicketDeskCreate' }).vm.$emit('created', 'DECN-3')
    await flushPromises()
    expect(router.replace).toHaveBeenCalledWith({ query: { ticket: 'DECN-3' } })
  })

  it('goes back to the ticket that was open when the new one is dropped', async () => {
    route.query = { ticket: 'DECN-1', new: '1' }
    const w = mount(PipelineTicketsView)
    await flushPromises()
    w.findComponent({ name: 'TicketDeskCreate' }).vm.$emit('cancel')
    await flushPromises()
    expect(route.query).toEqual({ ticket: 'DECN-1' })
  })

  it('tells the list which tracker refused the access, and opens Settings on its ask', async () => {
    store.credentialMissing = { erpnext: true }
    store.credentialRejected = { erpnext: true }
    store.allCredentialsMissing = true
    const w = mount(PipelineTicketsView)
    await flushPromises()
    const list = w.findComponent({ name: 'TicketDeskList' })
    expect(list.props('access')).toEqual({
      sources: 'tickets.sourceErpnext',
      rejected: true,
      all: true,
    })
    list.vm.$emit('settings')
    await flushPromises()
    expect(router.push).toHaveBeenCalledWith({ name: 'settings' })
    store.credentialMissing = {}
    store.credentialRejected = {}
    store.allCredentialsMissing = false
  })

  it('tells the list why no ticket can be written without a working source', async () => {
    store.availableSources = []
    const w = mount(PipelineTicketsView)
    await flushPromises()
    expect(w.findComponent({ name: 'TicketDeskList' }).props('createBlocked')).toContain(
      'pipelineTickets.createBlocked',
    )
  })
})
