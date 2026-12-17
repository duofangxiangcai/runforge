import { describe, expect, it } from 'vitest'
import { ticketTitle, ticketTypeIcon, ticketTypeKind } from './runRow'

// The readings of a ticket that the ticket desk and the run page share: one implementation, so a
// ticket reads alike wherever it is shown.

describe('ticketTypeKind', () => {
  it.each([
    ['Bug', 'bug'],
    ['Feature Request', 'feature'],
    ['request', 'feature'],
    ['question', 'question'],
    ['Spec', 'spec'],
    ['Incident', 'other'],
    [null, 'other'],
  ])('reads %s as %s', (type, kind) => {
    expect(ticketTypeKind(type)).toBe(kind)
  })
})

describe('ticketTypeIcon', () => {
  it.each([
    ['Bug', 'bug'],
    ['bug', 'bug'],
    ['Feature', 'lightbulb'],
    ['Feature Request', 'lightbulb'],
    ['request', 'lightbulb'],
    ['Question', 'question-circle'],
    ['QUESTION', 'question-circle'],
    ['Spec', 'file-alt'],
  ])('draws %s as %s', (type, icon) => {
    expect(ticketTypeIcon(type)).toBe(icon)
  })

  it('draws every other type, and none, as a plain ticket', () => {
    expect(ticketTypeIcon('Incident')).toBe('ticket-alt')
    expect(ticketTypeIcon('')).toBe('ticket-alt')
    expect(ticketTypeIcon(null)).toBe('ticket-alt')
    expect(ticketTypeIcon(undefined)).toBe('ticket-alt')
  })
})

describe('ticketTitle', () => {
  const title = { en: 'Street is not submitted', de: 'Straße wird nicht übermittelt', zh: '' }

  it('reads the title in the current language', () => {
    expect(ticketTitle({ title }, 'de')).toBe('Straße wird nicht übermittelt')
  })

  it('falls back to another language when the current one has no title', () => {
    expect(ticketTitle({ title }, 'zh')).toBe('Street is not submitted')
    expect(ticketTitle({ title }, 'fr')).toBe('Street is not submitted')
    expect(ticketTitle({ title: { en: ' ', de: 'Nur Deutsch', zh: '' } }, 'en')).toBe('Nur Deutsch')
  })

  it('has no title without a ticket or with an empty one', () => {
    expect(ticketTitle(undefined, 'en')).toBeNull()
    expect(ticketTitle(null, 'en')).toBeNull()
    expect(ticketTitle({ title: { en: '', de: '', zh: '' } }, 'en')).toBeNull()
  })
})
