import { describe, expect, it } from 'vitest'
import type { RelayStatus, RelayTicket } from '@/relay/contract'
import type { RunRowView } from '@/workflow/contract'
import {
  deskTickets,
  knownRepos,
  personHue,
  repoShortName,
  runsNewestFirst,
  stampLabel,
  statusTone,
} from './ticketDesk'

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

describe('personHue', () => {
  it('is stable for one person and within the colour wheel', () => {
    const hue = personHue('alice@example.com')
    expect(hue).toBe(personHue('alice@example.com'))
    expect(hue).toBeGreaterThanOrEqual(0)
    expect(hue).toBeLessThan(360)
  })

  it('tells two people apart', () => {
    expect(personHue('alice@example.com')).not.toBe(personHue('bob@example.com'))
  })
})

describe('repoShortName', () => {
  it('is the last segment of the project path', () => {
    expect(repoShortName('bitbucket/PPA/sampleapp')).toBe('sampleapp')
    expect(repoShortName('example/ai-workbench/')).toBe('ai-workbench')
  })

  it('is empty for no repository', () => {
    expect(repoShortName('')).toBe('')
  })
})

describe('statusTone', () => {
  it('gives each status this build knows its own tone', () => {
    expect(statusTone('Open')).toBe('neutral')
    expect(statusTone('Accepted')).toBe('accepted')
    expect(statusTone('In Dev')).toBe('progress')
    expect(statusTone('In Review')).toBe('review')
    expect(statusTone('Done')).toBe('done')
    expect(statusTone('Cancelled')).toBe('cancelled')
  })

  it('falls back on the Helpdesk category for a status it never heard of', () => {
    expect(statusTone('Closed', 'Resolved')).toBe('done')
    expect(statusTone('Replied', 'Paused')).toBe('review')
    expect(statusTone('Triage', 'Open')).toBe('neutral')
    expect(statusTone('Triage')).toBe('neutral')
  })
})

describe('deskTickets', () => {
  const me = { erpnext: 'alice@example.com' }
  const tickets = [
    ticket({
      id: 'DECN-1',
      status: 'In Dev',
      assignees: ['alice@example.com'],
      repo: 'bb/PPA/sampleapp',
    }),
    ticket({ id: 'DECN-2', status: 'Done', title: { en: 'Login fails', de: '', zh: '' } }),
    ticket({ id: 'DECN-3', status: 'Closed' as RelayStatus }),
    ticket({ id: 'DECN-4', status: 'Cancelled', assignees: ['alice@example.com'] }),
  ]
  const resolved = (status: string) => status === 'Closed'

  it('shows the open tickets: neither done, cancelled nor in a resolved status', () => {
    const ids = deskTickets(tickets, { query: '', scope: 'open', mine: false, me, resolved })
    expect(ids.map((t) => t.id)).toEqual(['DECN-1'])
  })

  it('shows every ticket in the all scope', () => {
    const ids = deskTickets(tickets, { query: '', scope: 'all', mine: false, me, resolved })
    expect(ids).toHaveLength(4)
  })

  it('narrows to my tickets by the identity of each ticket source', () => {
    const ids = deskTickets(tickets, { query: '', scope: 'all', mine: true, me, resolved })
    expect(ids.map((t) => t.id)).toEqual(['DECN-1', 'DECN-4'])
  })

  it('keeps the open ticket listed when a change moves it out of the filter', () => {
    const ids = deskTickets(tickets, {
      query: '',
      scope: 'open',
      mine: false,
      me,
      resolved,
      keep: 'DECN-2',
    }).map((t) => t.id)
    expect(ids).toEqual(['DECN-1', 'DECN-2'])
  })

  it('narrows to one status within the scope', () => {
    const run = (status: string, scope: 'open' | 'all') =>
      deskTickets(tickets, { query: '', scope, mine: false, me, resolved, status }).map((t) => t.id)
    expect(run('Done', 'all')).toEqual(['DECN-2'])
    expect(run('Done', 'open')).toEqual([])
    expect(run('In Dev', 'open')).toEqual(['DECN-1'])
    expect(run('', 'open')).toEqual(['DECN-1'])
  })

  it('narrows to one source', () => {
    const mixed = [ticket({ id: 'A', source: 'erpnext' }), ticket({ id: 'B', source: 'jira' })]
    const run = (source?: string) =>
      deskTickets(mixed, { query: '', scope: 'all', mine: false, me, resolved, source }).map(
        (t) => t.id,
      )
    expect(run('jira')).toEqual(['B'])
    expect(run('')).toEqual(['A', 'B'])
  })

  it('matches the query against id, title, repository and assignees', () => {
    const run = (query: string) =>
      deskTickets(tickets, { query, scope: 'all', mine: false, me, resolved }).map((t) => t.id)
    expect(run('decn-2')).toEqual(['DECN-2'])
    expect(run('login')).toEqual(['DECN-2'])
    expect(run('sampleapp')).toEqual(['DECN-1'])
    expect(run('alice')).toEqual(['DECN-1', 'DECN-4'])
  })
})

describe('runsNewestFirst', () => {
  const run = (id: number, updatedAt: string) => ({ id, updatedAt }) as RunRowView

  it('orders a ticket runs by their last change, the newest on top', () => {
    const rows = [run(1, '2026-10-01T00:00:00Z'), run(3, '2026-10-20T00:00:00Z'), run(2, '')]
    expect(runsNewestFirst(rows).map((r) => r.id)).toEqual([3, 1, 2])
  })

  it('breaks a tie by the higher run number and leaves the input alone', () => {
    const rows = [run(1, '2026-10-01T00:00:00Z'), run(2, '2026-10-01T00:00:00Z')]
    expect(runsNewestFirst(rows).map((r) => r.id)).toEqual([2, 1])
    expect(rows.map((r) => r.id)).toEqual([1, 2])
  })
})

describe('deskTickets order', () => {
  it('puts the most recently changed ticket on top, by the UTC stamp', () => {
    const rows = [
      ticket({ id: 'A-1', modifiedUtc: '2026-10-01T00:00:00Z' }),
      ticket({ id: 'A-2', modifiedUtc: '2026-10-20T00:00:00Z' }),
      ticket({ id: 'A-3', modifiedUtc: '2026-10-10T00:00:00Z' }),
    ]
    const ids = deskTickets(rows, {
      query: '',
      scope: 'all',
      mine: false,
      me: {},
      resolved: () => false,
    }).map((t) => t.id)
    expect(ids).toEqual(['A-2', 'A-3', 'A-1'])
  })

  it('falls back on the source stamp and then the id for a stable order', () => {
    const rows = [
      ticket({ id: 'B-1', modifiedUtc: '', modified: '2026-10-01 00:00:00' }),
      ticket({ id: 'B-3', modifiedUtc: '', modified: '' }),
      ticket({ id: 'B-2', modifiedUtc: '', modified: '' }),
    ]
    const ids = deskTickets(rows, {
      query: '',
      scope: 'all',
      mine: false,
      me: {},
      resolved: () => false,
    }).map((t) => t.id)
    expect(ids).toEqual(['B-1', 'B-2', 'B-3'])
  })
})

describe('stampLabel', () => {
  it('cuts a site-local and an ISO stamp to date and minutes', () => {
    expect(stampLabel('2026-06-07 09:00:41')).toBe('2026-06-07 09:00')
    expect(stampLabel('2026-06-08T08:00:00Z')).toBe('2026-06-08 08:00')
  })

  it('shows a stamp of another shape as it came', () => {
    expect(stampLabel('yesterday')).toBe('yesterday')
    expect(stampLabel('')).toBe('')
  })
})

describe('knownRepos', () => {
  it('lists the repositories the tickets name, once each and in order', () => {
    const tickets = [
      ticket({ repo: 'bb/PPA/sampleapp' }),
      ticket({ repo: '' }),
      ticket({ repo: 'example/ai-workbench' }),
      ticket({ repo: 'bb/PPA/sampleapp' }),
    ]
    expect(knownRepos(tickets)).toEqual(['bb/PPA/sampleapp', 'example/ai-workbench'])
  })

  it('keeps the one held even when no ticket names it yet', () => {
    expect(knownRepos([], 'g/new')).toEqual(['g/new'])
  })
})
