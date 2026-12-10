import { describe, expect, it } from 'vitest'
import { translate } from '@/test/translate'
import {
  lineName,
  lineText,
  runLine,
  runVersion,
  ticketTitle,
  ticketTypeIcon,
  ticketTypeKind,
} from './runRow'

// The readings of a run that the runs list and the run page share: one implementation, so a run
// reads alike on its row and on its page.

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

describe('runLine and runVersion', () => {
  it('split a workflow ref into its line and version', () => {
    expect(runLine('default@8')).toBe('default')
    expect(runVersion('default@8')).toBe(8)
  })

  it('read a ref without a version as the line alone', () => {
    expect(runLine('bugfix')).toBe('bugfix')
    expect(runLine('')).toBe('')
    expect(runVersion('bugfix')).toBeNull()
  })

  it('do not invent a version out of something that is not a number', () => {
    expect(runVersion('default@next')).toBeNull()
  })
})

describe('lineName and lineText', () => {
  it('names a shipped line by its display name, and one an admin added by its id', () => {
    expect(lineName('default', translate)).toBe('Default')
    expect(lineName('custom', translate)).toBe('custom')
  })

  it('names a run line with the version beside it', () => {
    expect(lineText('default@8', translate)).toBe('Default, version 8')
    expect(lineText('custom@2', translate)).toBe('custom, version 2')
    expect(lineText('default', translate)).toBe('Default')
  })
})
