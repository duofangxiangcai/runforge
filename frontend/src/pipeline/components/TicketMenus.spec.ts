import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

function translate(k: string, params?: Record<string, unknown>): string {
  return params ? `${k} ${Object.values(params).join(' ')}` : k
}
vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: translate, locale: 'en' }) }))

import TicketStatusMenu from './TicketStatusMenu.vue'
import TicketTypeMenu from './TicketTypeMenu.vue'

// The dropdown's items live in its `dropdown` slot, which the global stand-in does not draw.
const ElDropdown = {
  name: 'ElDropdown',
  props: ['disabled'],
  emits: ['command'],
  template: '<div><slot /><div class="items"><slot name="dropdown" /></div></div>',
}
const ElDropdownItem = {
  props: ['command'],
  template: '<div class="item" :data-command="command"><slot /></div>',
}
const stubs = { ElDropdown, ElDropdownItem }

const STATUSES = [
  { name: 'Open', category: 'Open' },
  { name: 'Done', category: 'Resolved' },
]

describe('TicketStatusMenu', () => {
  const mountMenu = (props: Record<string, unknown> = {}) =>
    mount(TicketStatusMenu, {
      props: { status: 'Open', options: STATUSES, saving: false, ...props },
      global: { stubs },
    })

  it('shows the status as a large coloured pill that names what it does', () => {
    const w = mountMenu()
    const trigger = w.get('[data-test="desk-status"]')
    expect(trigger.attributes('aria-label')).toBe('pipelineTickets.statusMenu tickets.statusOpen')
    expect(trigger.find('.ticket-status-pill--large').exists()).toBe(true)
  })

  it('offers every status of the source, each in its colour', () => {
    const items = mountMenu().findAll('.item')
    expect(items.map((i) => i.attributes('data-command'))).toEqual(['Open', 'Done'])
    expect(items[1].get('.ticket-status-pill').attributes('data-tone')).toBe('done')
  })

  it('offers the status held even when the vocabulary never named it', () => {
    const items = mountMenu({ status: 'Replied' }).findAll('.item')
    expect(items.map((i) => i.attributes('data-command'))).toEqual(['Replied', 'Open', 'Done'])
  })

  it('hands a picked status up, and nothing for the one held', async () => {
    const w = mountMenu()
    const dropdown = w.findComponent({ name: 'ElDropdown' })
    await dropdown.vm.$emit('command', 'Open')
    await dropdown.vm.$emit('command', 'Done')
    expect(w.emitted('change')).toEqual([['Done']])
  })

  it('says when it opens, and not when it closes', async () => {
    const w = mountMenu()
    const dropdown = w.findComponent({ name: 'ElDropdown' })
    await dropdown.vm.$emit('visible-change', true)
    await dropdown.vm.$emit('visible-change', false)
    expect(w.emitted('open')).toEqual([[]])
  })

  it('cannot be opened while a change is being saved', () => {
    const w = mountMenu({ saving: true })
    expect(w.findComponent({ name: 'ElDropdown' }).props('disabled')).toBe(true)
  })
})

describe('TicketTypeMenu', () => {
  const mountMenu = (props: Record<string, unknown> = {}) =>
    mount(TicketTypeMenu, {
      props: { type: 'Bug', options: ['Bug', 'Feature'], ...props },
      global: { stubs },
    })

  it('is the type icon at the head of a ticket', () => {
    const trigger = mountMenu().get('[data-test="desk-type"]')
    expect(trigger.find('.ticket-type-mark').attributes('data-tone')).toBe('bug')
    expect(trigger.find('.type-menu__label').exists()).toBe(false)
  })

  it('offers each type with its icon', () => {
    const items = mountMenu().findAll('.item')
    expect(items.map((i) => i.attributes('data-command'))).toEqual(['Bug', 'Feature'])
    expect(items[1].get('.ticket-type-mark').attributes('data-tone')).toBe('feature')
  })

  it('hands a picked type up, and nothing for the one held', async () => {
    const w = mountMenu()
    const dropdown = w.findComponent({ name: 'ElDropdown' })
    await dropdown.vm.$emit('command', 'Bug')
    await dropdown.vm.$emit('command', 'Feature')
    expect(w.emitted('change')).toEqual([['Feature']])
  })

  it('as a form field shows icon and name, or the placeholder and no icon', () => {
    const picked = mountMenu({ labelled: true, testId: 'desk-create-type' })
    const trigger = picked.get('[data-test="desk-create-type"]')
    expect(trigger.find('.ticket-type-mark').exists()).toBe(true)
    expect(trigger.get('.type-menu__label').text()).toBe('tickets.typeBug')

    const empty = mountMenu({ type: '', labelled: true, placeholder: 'Pick a type', invalid: true })
    const field = empty.get('[data-test="desk-type"]')
    expect(field.find('.ticket-type-mark').exists()).toBe(false)
    expect(field.get('.type-menu__label').text()).toBe('Pick a type')
    expect(field.attributes('aria-invalid')).toBe('true')
  })
})
