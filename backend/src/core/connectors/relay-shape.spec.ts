import type { RelayTicket } from '../../relay/relay-contract'
import { ADVANCE_TARGETS, canAdvance, matchesFilter, nextStatus } from './relay-shape'

const ticket = (o: Partial<RelayTicket>): RelayTicket => ({
  id: '7',
  source: 'erpnext',
  title: { de: '', en: '', zh: '' },
  description: '',
  direction: 'DE→CN',
  ticketType: 'Bug',
  status: 'Open',
  creator: 'a@x.de',
  requirementRef: '',
  repo: '',
  project: '',
  line: '',
  attachedDiagram: '',
  attachments: [],
  assignees: [],
  thread: [],
  comments: [],
  activity: [],
  linkedMrs: [],
  modified: '',
  modifiedUtc: '',
  ...o,
})

describe('relay lifecycle guard (HD Ticket statuses)', () => {
  it('walks Open -> Accepted -> In Dev -> In Review -> Done and stops', () => {
    expect(nextStatus('Open')).toBe('Accepted')
    expect(nextStatus('In Review')).toBe('Done')
    expect(nextStatus('Done')).toBeNull()
    expect(nextStatus('Cancelled')).toBeNull()
  })

  it('allows one step forward or a soft cancel, nothing else', () => {
    expect(canAdvance('Open', 'Accepted')).toBe(true)
    expect(canAdvance('Open', 'Done')).toBe(false) // skipping
    expect(canAdvance('In Dev', 'Accepted')).toBe(false) // backwards
    expect(canAdvance('In Dev', 'Cancelled')).toBe(true)
    expect(canAdvance('Done', 'Cancelled')).toBe(false) // terminal
    expect(canAdvance('Cancelled', 'Open')).toBe(false)
  })

  it('offers every target except Open as the advance vocabulary', () => {
    expect([...ADVANCE_TARGETS]).toEqual(['Accepted', 'In Dev', 'In Review', 'Done', 'Cancelled'])
  })

  it('filters on status, direction, type and any assignee', () => {
    const t = ticket({
      status: 'In Dev',
      assignees: ['wang', 'li@x.cn'],
    })
    expect(matchesFilter(t, {})).toBe(true)
    expect(matchesFilter(t, { status: 'Open' })).toBe(false)
    expect(matchesFilter(t, { direction: 'CN→DE' })).toBe(false)
    expect(matchesFilter(t, { type: 'Bug' })).toBe(true)
    expect(matchesFilter(t, { owner: 'wang' })).toBe(true)
    expect(matchesFilter(t, { owner: 'li@x.cn' })).toBe(true)
    expect(matchesFilter(t, { owner: 'nobody' })).toBe(false)
  })
})
