import type { InternalTicketRow } from './internal-ticket.store'
import { internalRowToTicket } from './internal-ticket-mapping'

const ROW: InternalTicketRow = {
  seq: '3',
  subject: 'Fix it',
  description: 'line one\nR&D <b>',
  direction: 'CN→DE',
  ticketType: 'Bug',
  status: 'In Dev',
  creator: 'wang',
  requirementRef: 'REQ-1',
  repo: 'workbench-demo/tv',
  project: '',
  line: '',
  createdAt: '2026-10-21 09:00:00.000',
  modified: '2026-10-21 10:00:00.000',
  assignees: ['li', 'wang'],
}

describe('internalRowToTicket', () => {
  it('maps the workbench project and line', () => {
    expect(internalRowToTicket({ ...ROW, repo: '', project: 'WEB', line: 'v5' })).toMatchObject({
      repo: '',
      project: 'WEB',
      line: 'v5',
    })
  })

  it('maps a row to the relay shape', () => {
    const t = internalRowToTicket(ROW)
    expect(t).toMatchObject({
      id: 'AIWB-3',
      source: 'internal',
      title: { de: 'Fix it', en: 'Fix it', zh: 'Fix it' },
      description: '<p>line one</p><p>R&amp;D &lt;b&gt;</p>',
      direction: 'CN→DE',
      ticketType: 'Bug',
      status: 'In Dev',
      creator: 'wang',
      requirementRef: 'REQ-1',
      repo: 'workbench-demo/tv',
      attachedDiagram: '',
      assignees: ['li', 'wang'],
      thread: [],
      comments: [],
      activity: [],
      linkedMrs: [],
      attachments: [],
      modified: '2026-10-21 10:00:00.000',
      modifiedUtc: '2026-10-21T10:00:00.000Z',
    })
  })

  it('falls back to DE→CN and Open for values the engine does not know', () => {
    const t = internalRowToTicket({ ...ROW, direction: 'x', status: 'y' })
    expect(t.direction).toBe('DE→CN')
    expect(t.status).toBe('Open')
  })

  it('maps comments, attachments and activity with display names', () => {
    const t = internalRowToTicket(ROW, {
      names: new Map([['wang', 'Wang Wei']]),
      comments: [
        {
          id: '5',
          author: 'wang',
          text: 'hi',
          at: 'T1',
          attachments: [
            { id: '9', fileName: 'a.png', size: 4, contentType: null, commentId: '5', at: 'T1' },
          ],
        },
      ],
      attachments: [
        { id: '8', fileName: 'b.txt', size: 2, contentType: null, commentId: null, at: 'T0' },
      ],
      activity: [
        { id: '1', actor: 'wang', action: 'created the ticket', at: 'T0' },
        { id: '2', actor: 'workflow-sweep-bot', action: 'set status to Done', at: 'T2' },
        { id: '3', actor: 'mcp-service', action: 'x', at: 'T3' },
      ],
    })
    expect(t.comments).toEqual([
      {
        id: '5',
        author: 'wang',
        authorName: 'Wang Wei',
        text: 'hi',
        at: 'T1',
        pinned: false,
        attachments: [{ name: '9', fileName: 'a.png', size: 4, isImage: true, at: 'T1' }],
      },
    ])
    expect(t.attachments).toEqual([
      { name: '8', fileName: 'b.txt', size: 2, isImage: false, at: 'T0' },
    ])
    expect(t.activity.map((a) => [a.actorName, a.bySystem])).toEqual([
      ['Wang Wei', false],
      ['workflow-sweep-bot', true],
      ['mcp-service', true],
    ])
  })
})
