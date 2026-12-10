import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

function translate(k: string, params?: Record<string, unknown>): string {
  return params ? `${k} ${Object.values(params).join(' ')}` : k
}
vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: translate, locale: 'en' }) }))

import type { RelayTicket } from '@/relay/contract'
import TicketDeskList from './TicketDeskList.vue'

function ticket(over: Partial<RelayTicket>): RelayTicket {
  return {
    id: 'DECN-1',
    source: 'erpnext',
    title: { en: 'Export crashes', de: '', zh: '' },
    description: '',
    direction: 'DE→CN',
    ticketType: 'Bug',
    status: 'Open',
    creator: '',
    requirementRef: '',
    repo: '',
    attachedDiagram: '',
    attachments: [],
    assignees: [],
    thread: [],
    comments: [],
    activity: [],
    linkedMrs: [],
    modified: '',
    modifiedUtc: '',
    ...over,
  }
}

const TICKETS = [
  ticket({
    id: 'DECN-1',
    repo: 'bitbucket/PPA/sampleapp',
    status: 'In Dev',
    assignees: ['alice@example.com'],
    modifiedUtc: '2026-10-02T00:00:00Z',
  }),
  ticket({
    id: 'DECN-2',
    title: { en: 'Login fails', de: '', zh: '' },
    modifiedUtc: '2026-10-01T00:00:00Z',
  }),
  ticket({ id: 'DECN-3', status: 'Done', modifiedUtc: '2026-10-03T00:00:00Z' }),
]

function mountList(props: Partial<InstanceType<typeof TicketDeskList>['$props']> = {}) {
  return mount(TicketDeskList, {
    props: {
      tickets: TICKETS,
      selectedId: null,
      loading: false,
      error: null,
      statusesBySource: {},
      sources: ['erpnext'],
      me: { erpnext: 'alice@example.com' },
      createBlocked: null,
      access: null,
      ...props,
    },
  })
}

const rowIds = (w: ReturnType<typeof mountList>) =>
  w.findAll('.desk-row').map((r) => r.attributes('data-id'))

describe('TicketDeskList', () => {
  it('lists the open tickets, the most recently changed first', () => {
    expect(rowIds(mountList())).toEqual(['DECN-1', 'DECN-2'])
  })

  it('draws a row with its number, title, repository and status', () => {
    const row = mountList().get('[data-test="desk-row-DECN-1"]')
    expect(row.text()).toContain('DECN-1')
    expect(row.text()).toContain('Export crashes')
    expect(row.get('.desk-row__sub').text()).toBe('sampleapp')
    expect(row.text()).toContain('tickets.statusInDev')
  })

  it('names the tracker on the second line of a ticket without a repository', () => {
    const row = mountList().get('[data-test="desk-row-DECN-2"]')
    expect(row.get('.desk-row__sub').text()).toBe('tickets.sourceErpnext')
  })

  it('marks the selected row for the eye and for a screen reader', () => {
    const row = mountList({ selectedId: 'DECN-2' }).get('[data-test="desk-row-DECN-2"]')
    expect(row.classes()).toContain('is-selected')
    expect(row.attributes('aria-current')).toBe('true')
  })

  it('asks for a ticket when its row is clicked', async () => {
    const w = mountList()
    await w.get('[data-test="desk-row-DECN-2"]').trigger('click')
    expect(w.emitted('select')).toEqual([['DECN-2', 'pointer']])
  })

  it('walks the list with the arrow keys, from the selected row', async () => {
    const w = mountList({ selectedId: 'DECN-1' })
    await w.get('.desk-list__rows').trigger('keydown', { key: 'ArrowDown' })
    await w.get('.desk-list__rows').trigger('keydown', { key: 'ArrowUp' })
    expect(w.emitted('select')).toEqual([
      ['DECN-2', 'keys'],
      ['DECN-1', 'keys'],
    ])
  })

  it('walks on from the row that has focus', async () => {
    const w = mountList({ selectedId: 'DECN-1' })
    await w.get('[data-test="desk-row-DECN-2"]').trigger('keydown', { key: 'ArrowUp' })
    expect(w.emitted('select')).toEqual([['DECN-1', 'keys']])
  })

  it('is one Tab stop: the selected row, or the first one', () => {
    const tabIndexes = (w: ReturnType<typeof mountList>) =>
      w.findAll('.desk-row').map((r) => r.attributes('tabindex'))
    expect(tabIndexes(mountList({ selectedId: 'DECN-2' }))).toEqual(['-1', '0'])
    expect(tabIndexes(mountList())).toEqual(['0', '-1'])
  })

  it('narrows the list by the filter text', async () => {
    const w = mountList()
    await w.findComponent({ name: 'ElInput' }).vm.$emit('update:modelValue', 'login')
    expect(rowIds(w)).toEqual(['DECN-2'])
  })

  it('shows every ticket in the all scope', async () => {
    const w = mountList()
    await w.findComponent({ name: 'ElRadioGroup' }).vm.$emit('update:modelValue', 'all')
    expect(rowIds(w)).toEqual(['DECN-3', 'DECN-1', 'DECN-2'])
  })

  it('narrows to my tickets, and offers it only once the user is known', async () => {
    const w = mountList()
    await w.findComponent({ name: 'ElCheckbox' }).vm.$emit('update:modelValue', true)
    expect(rowIds(w)).toEqual(['DECN-1'])

    const unknown = mountList({ me: {} })
    expect(unknown.findComponent({ name: 'ElCheckbox' }).props('disabled')).toBe(true)
  })

  it('keeps the filters folded away until the button opens them', async () => {
    const w = mountList()
    const hidden = () => w.get('[data-test="desk-filters"]').attributes('style') ?? ''
    expect(hidden()).toContain('display: none')
    await w.get('[data-test="desk-filters-toggle"]').trigger('click')
    expect(hidden()).not.toContain('display: none')
    expect(w.get('[data-test="desk-filters-toggle"]').attributes('aria-expanded')).toBe('true')
  })

  it('narrows to one status, finished ones included, and counts the filter on the button', async () => {
    const w = mountList({
      statusesBySource: { erpnext: [{ name: 'Open', category: 'Open' }] },
    })
    await w
      .findAllComponents({ name: 'ElSelect' })
      .find((c) => c.find('[data-test="desk-filter-status"]').exists())!
      .vm.$emit('update:modelValue', 'Done')
    expect(rowIds(w)).toEqual(['DECN-3'])
    expect(w.get('.desk-list__filter-count').text()).toBe('1')
  })

  it('offers the tracker filter only when there are two trackers', async () => {
    expect(mountList().find('[data-test="desk-filter-source"]').exists()).toBe(false)
    const w = mountList({
      sources: ['erpnext', 'jira'],
      tickets: [ticket({ id: 'A' }), ticket({ id: 'J-1', source: 'jira' })],
    })
    await w
      .findAllComponents({ name: 'ElSelect' })
      .find((c) => c.find('[data-test="desk-filter-source"]').exists())!
      .vm.$emit('update:modelValue', 'jira')
    expect(rowIds(w)).toEqual(['J-1'])
    await w.get('[data-test="desk-filters-clear"]').trigger('click')
    expect(rowIds(w)).toEqual(['A', 'J-1'])
  })

  it('says the filter hides everything, and puts the whole list back', async () => {
    const w = mountList()
    await w.findComponent({ name: 'ElInput' }).vm.$emit('update:modelValue', 'nothing like it')
    expect(w.get('[data-test="desk-empty"]').text()).toContain('pipelineTickets.emptyFiltered')
    await w.get('[data-test="desk-reset"]').trigger('click')
    expect(rowIds(w)).toHaveLength(3)
  })

  it('says the load failed and offers to try again', async () => {
    const w = mountList({ tickets: [], error: '502 Bad Gateway' })
    expect(w.get('[data-test="desk-error"]').text()).toContain('502 Bad Gateway')
    expect(w.find('[data-test="desk-empty"]').exists()).toBe(false)
    await w.get('[data-test="desk-error"]').findComponent({ name: 'ElButton' }).trigger('click')
    expect(w.emitted('retry')).toHaveLength(1)
  })

  it('says ERPNext refused the stored access, and leads to Settings instead of an error', async () => {
    const w = mountList({
      tickets: [],
      error: '400 Bad Request',
      access: { sources: 'ERPNext', rejected: true, all: true },
    })
    expect(w.find('[data-test="desk-error"]').exists()).toBe(false)
    expect(w.get('[data-test="desk-access-rejected"]').text()).toContain(
      'pipelineTickets.access.rejectedTitle ERPNext',
    )
    await w.get('[data-test="desk-open-settings"]').trigger('click')
    expect(w.emitted('settings')).toHaveLength(1)
  })

  it('says no access is stored yet, as against one being refused', () => {
    const w = mountList({ tickets: [], access: { sources: 'ERPNext', rejected: false, all: true } })
    expect(w.get('[data-test="desk-access-missing"]').text()).toContain(
      'pipelineTickets.access.missingTitle ERPNext',
    )
  })

  it('names a tracker it cannot read above the tickets of the ones it can', async () => {
    const w = mountList({ access: { sources: 'Jira', rejected: false, all: false } })
    expect(rowIds(w)).toEqual(['DECN-1', 'DECN-2'])
    const notice = w.get('[data-test="desk-access-partial"]')
    expect(notice.text()).toContain('pipelineTickets.access.partialMissing Jira')
    await notice.findComponent({ name: 'ElButton' }).trigger('click')
    expect(w.emitted('settings')).toHaveLength(1)
  })

  it('starts a new ticket from "+", and says why when it cannot', async () => {
    const w = mountList()
    await w.get('[data-test="desk-new"]').trigger('click')
    expect(w.emitted('create')).toHaveLength(1)

    const blocked = mountList({ createBlocked: 'Connect ERPNext' })
    const newButton = blocked
      .findAllComponents({ name: 'ElButton' })
      .find((c) => c.attributes('data-test') === 'desk-new')!
    expect(newButton.props('disabled')).toBe(true)
    expect(blocked.get('[data-test="desk-new"]').attributes('title')).toBe('Connect ERPNext')
  })
})
