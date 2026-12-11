import { describe, expect, it } from 'vitest'
import type { RelayTicket } from './contract'
import { inMyInbox, isAssignedToMe, matchesQuery } from './scope'

function ticket(over: Partial<RelayTicket> = {}): RelayTicket {
  return {
    id: 'DECN-0001',
    source: 'erpnext',
    title: { en: 'SEPA export', de: 'SEPA-Export', zh: 'SEPA 导出' },
    description: '',
    direction: 'DE→CN',
    ticketType: 'Feature',
    status: 'Open',
    creator: 'becker',
    requirementRef: 'REQ-0042',
    repo: '',
    attachedDiagram: '',
    attachments: [],
    assignees: [],
    thread: [],
    comments: [],
    activity: [],
    linkedMrs: [],
    modified: 'm0',
    modifiedUtc: '',
    ...over,
  }
}

describe('relay scope — inMyInbox', () => {
  const me = { erpnext: 'alice@example.com' }

  it('holds a live ticket assigned to me in its own source, whatever its direction', () => {
    const t = ticket({ status: 'In Dev', assignees: ['alice@example.com'] })
    expect(inMyInbox(t, me)).toBe(true)
    expect(inMyInbox({ ...t, direction: 'CN→DE' }, me)).toBe(true)
    expect(inMyInbox({ ...t, assignees: ['carol@example.com'] }, me)).toBe(false)
    expect(inMyInbox(t, {})).toBe(false)
  })

  it('holds no terminal (Done/Cancelled) ticket', () => {
    expect(inMyInbox(ticket({ status: 'Done', assignees: ['alice@example.com'] }), me)).toBe(false)
    expect(inMyInbox(ticket({ status: 'Cancelled', assignees: ['alice@example.com'] }), me)).toBe(
      false,
    )
  })
})

describe('relay scope — trilingual search', () => {
  it('matches across id, ref and all three title languages', () => {
    const t = ticket()
    expect(matchesQuery(t, '')).toBe(true)
    expect(matchesQuery(t, 'sepa')).toBe(true) // en
    expect(matchesQuery(t, '导出')).toBe(true) // zh
    expect(matchesQuery(t, 'export')).toBe(true) // de substring
    expect(matchesQuery(t, 'DECN-0001')).toBe(true) // id
    expect(matchesQuery(t, 'REQ-0042')).toBe(true) // ref
    expect(matchesQuery(t, 'nope')).toBe(false)
  })

  // The tail of the ref plus the head of the English title is no phrase this ticket contains.
  it('does not match a phrase across the seam between two fields', () => {
    expect(matchesQuery(ticket(), '0042 sepa')).toBe(false)
  })
})

describe('relay scope: isAssignedToMe', () => {
  const me = { erpnext: 'alice@example.com', jira: 'acc-1' }

  it('matches by the identity of the ticket source', () => {
    expect(isAssignedToMe(ticket({ assignees: ['alice@example.com'] }), me)).toBe(true)
    expect(isAssignedToMe(ticket({ source: 'jira', assignees: ['alice@example.com'] }), me)).toBe(
      false,
    )
    expect(isAssignedToMe(ticket({ source: 'jira', assignees: ['acc-1'] }), me)).toBe(true)
  })

  it('matches nothing for a source whose identity is unknown', () => {
    expect(isAssignedToMe(ticket({ source: 'internal', assignees: ['wang'] }), me)).toBe(false)
  })
})
