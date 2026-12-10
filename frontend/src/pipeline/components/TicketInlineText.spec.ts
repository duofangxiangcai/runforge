import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

function translate(k: string, params?: Record<string, unknown>): string {
  return params ? `${k} ${Object.values(params).join(' ')}` : k
}
vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: translate, locale: 'en' }) }))

import TicketInlineText from './TicketInlineText.vue'

function mountText(props: Record<string, unknown> = {}) {
  return mount(TicketInlineText, {
    props: { value: 'Export crashes', label: 'Title', ...props },
    attachTo: document.body,
  })
}

const editButton = (w: ReturnType<typeof mountText>) =>
  w.findComponent({ name: 'ElButton' })
const box = (w: ReturnType<typeof mountText>) => w.findComponent({ name: 'ElInput' })
const button = (w: ReturnType<typeof mountText>, label: string) =>
  w.findAllComponents({ name: 'ElButton' }).find((b) => b.text() === label)!

async function edit(w: ReturnType<typeof mountText>, text: string) {
  await editButton(w).trigger('click')
  await box(w).vm.$emit('update:modelValue', text)
}

describe('TicketInlineText', () => {
  it('reads as text, with an edit button that names the field', () => {
    const w = mountText()
    expect(w.text()).toContain('Export crashes')
    expect(editButton(w).attributes('aria-label')).toBe('pipelineTickets.editField Title')
  })

  it('shows another rendering of the text, and still edits the stored one', async () => {
    const w = mountText({ shown: 'Export stürzt ab' })
    expect(w.text()).toContain('Export stürzt ab')
    expect(w.text()).not.toContain('Export crashes')
    await editButton(w).trigger('click')
    expect(box(w).props('modelValue')).toBe('Export crashes')
  })

  it('offers no edit while read-only', () => {
    expect(editButton(mountText({ readonly: true })).exists()).toBe(false)
  })

  it('opens a box holding the stored text', async () => {
    const w = mountText()
    await editButton(w).trigger('click')
    expect(box(w).props('modelValue')).toBe('Export crashes')
  })

  it('hands the trimmed text up on Save', async () => {
    const w = mountText()
    await edit(w, '  Export fails  ')
    await button(w, 'pipelineTickets.save').trigger('click')
    expect(w.emitted('save')).toEqual([['Export fails']])
  })

  it('closes once the save is over and the value holds the text', async () => {
    const w = mountText()
    await edit(w, 'Export fails')
    await button(w, 'pipelineTickets.save').trigger('click')
    await w.setProps({ saving: true })
    await w.setProps({ saving: false, value: 'Export fails' })
    expect(box(w).exists()).toBe(false)
    w.unmount()
  })

  it('stays open with the draft when the save failed', async () => {
    const w = mountText()
    await edit(w, 'Export fails')
    await button(w, 'pipelineTickets.save').trigger('click')
    await w.setProps({ saving: true })
    await w.setProps({ saving: false })
    expect(box(w).props('modelValue')).toBe('Export fails')
    w.unmount()
  })

  it('keeps the draft when the value changes underneath it', async () => {
    const w = mountText()
    await edit(w, 'My draft')
    await w.setProps({ value: 'Somebody else changed it' })
    expect(box(w).props('modelValue')).toBe('My draft')
    w.unmount()
  })

  it('drops the draft on Escape and on Cancel', async () => {
    const w = mountText()
    await edit(w, 'Nope')
    await w.get('.inline-text__box').trigger('keydown', { key: 'Escape' })
    expect(box(w).exists()).toBe(false)
    await edit(w, 'Nope')
    await button(w, 'pipelineTickets.cancel').trigger('click')
    expect(box(w).exists()).toBe(false)
    expect(w.emitted('save')).toBeUndefined()
    w.unmount()
  })

  it('saves a one-line box on Enter and a multi-line one only on Ctrl+Enter', async () => {
    const one = mountText()
    await edit(one, 'One line')
    await one.get('.inline-text__box').trigger('keydown', { key: 'Enter' })
    expect(one.emitted('save')).toEqual([['One line']])
    one.unmount()

    const many = mountText({ multiline: true })
    await edit(many, 'Two\nlines')
    await many.get('.inline-text__box').trigger('keydown', { key: 'Enter' })
    expect(many.emitted('save')).toBeUndefined()
    await many.get('.inline-text__box').trigger('keydown', { key: 'Enter', ctrlKey: true })
    expect(many.emitted('save')).toEqual([['Two\nlines']])
    many.unmount()
  })

  it('refuses an empty title but lets a description be emptied', async () => {
    const title = mountText()
    await edit(title, '   ')
    await button(title, 'pipelineTickets.save').trigger('click')
    expect(title.emitted('save')).toBeUndefined()
    title.unmount()

    const description = mountText({ allowEmpty: true })
    await edit(description, '')
    await button(description, 'pipelineTickets.save').trigger('click')
    expect(description.emitted('save')).toEqual([['']])
    description.unmount()
  })

  it('closes without a write when nothing changed', async () => {
    const w = mountText()
    await edit(w, 'Export crashes ')
    await button(w, 'pipelineTickets.save').trigger('click')
    expect(w.emitted('save')).toBeUndefined()
    expect(box(w).exists()).toBe(false)
    w.unmount()
  })
})
