import { BadRequestException } from '@nestjs/common'
import type { JiraConfig } from './jira-config'
import {
  adfToText,
  jiraIssueToParts,
  jiraIssueToTicket,
  jiraStatusToRelay,
  jiraUpdatedToModified,
  jiraUserId,
  relayStatusToJira,
  textToAdf,
  ticketCreateToJira,
  ticketUpdateToJira,
  JIRA_TICKET_FIELDS,
  jiraTicketFields,
} from './jira-issue-mapping'
import type { JiraIssue } from './jira-rest-client'

const cfg: JiraConfig = {
  baseUrl: 'https://x.atlassian.net',
  projectKeys: ['WB'],
  defaultProject: 'WB',
  fields: {
    repo: 'customfield_10066',
    requirementRef: 'customfield_10067',
    direction: 'customfield_10068',
    project: 'customfield_10069',
    line: 'customfield_10070',
  },
}
const bare: JiraConfig = {
  ...cfg,
  fields: { repo: '', requirementRef: '', direction: '', project: '', line: '' },
}

const issue: JiraIssue = {
  id: '10001',
  key: 'WB-1',
  fields: {
    summary: 'Hello',
    description: textToAdf('line one\nline two'),
    status: { name: 'To Do', statusCategory: { key: 'new' } },
    issuetype: { name: 'Task' },
    reporter: { accountId: 'acc1', emailAddress: 'r@x.de', displayName: 'Rep' },
    assignee: { accountId: 'acc2', displayName: 'Ass' },
    attachment: [
      {
        id: '77',
        filename: 'a.png',
        size: 5,
        mimeType: 'image/png',
        created: '2026-10-21T10:00:00.000+0200',
      },
      {
        id: '78',
        filename: 'b.pdf',
        size: 6,
        mimeType: 'application/pdf',
        created: '2026-10-21T10:00:00.000+0200',
      },
    ],
    updated: '2026-10-21T10:00:00.000+0200',
    customfield_10066: ' workbench-demo/ai-workbench ',
    customfield_10068: { value: 'DE→CN' },
  },
  changelog: {
    histories: [
      {
        id: 'h1',
        author: { accountId: 'bot', emailAddress: 'bot@x.de', displayName: 'Bot' },
        created: '2026-10-21T10:00:00.000+0200',
        items: [
          { field: 'status', toString: 'In Progress' },
          { field: 'assignee', toString: null },
        ],
      },
    ],
  },
}

describe('status mapping', () => {
  const table: Array<[string, string]> = [
    ['To Do', 'Open'],
    ['Accepted', 'Accepted'],
    ['In Progress', 'In Dev'],
    ['In Review', 'In Review'],
    ['Done', 'Done'],
    ['Cancelled', 'Cancelled'],
  ]
  it.each(table)('%s <-> %s', (jira, relay) => {
    expect(jiraStatusToRelay(jira)).toBe(relay)
    expect(relayStatusToJira(relay)).toBe(jira)
  })
  it('unknown name falls back by category, then Open', () => {
    expect(jiraStatusToRelay('Blocked', 'indeterminate')).toBe('In Dev')
    expect(jiraStatusToRelay('Weird', 'done')).toBe('Done')
    expect(jiraStatusToRelay('Weird', 'new')).toBe('Open')
    expect(jiraStatusToRelay('Weird', undefined)).toBe('Open')
  })
  it('relayStatusToJira returns unknown as-is', () => {
    expect(relayStatusToJira('Blocked')).toBe('Blocked')
  })
})

describe('ADF', () => {
  it('adfToText: paragraphs and bullet list', () => {
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'a' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'b' }] },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'c' }] }],
            },
          ],
        },
      ],
    }
    expect(adfToText(doc)).toBe('a\nb\n- c')
  })
  it('adfToText: hardBreak and non-ADF input', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'x' },
            { type: 'hardBreak' },
            { type: 'text', text: 'y' },
          ],
        },
      ],
    }
    expect(adfToText(doc)).toBe('x\ny')
    expect(adfToText(null)).toBe('')
    expect(adfToText('plain')).toBe('')
  })
  it('textToAdf: blank lines dropped, one paragraph per line', () => {
    const d = textToAdf('a\n\nb')
    expect(d.content).toHaveLength(2)
    expect(adfToText(d)).toBe('a\nb')
  })
})

describe('misc', () => {
  it('jiraUpdatedToModified normalises to UTC', () => {
    expect(jiraUpdatedToModified('2026-10-21T10:00:00.000+0200')).toBe('2026-10-21 08:00:00.000')
  })
  it('jiraUserId prefers email, then accountId, then empty', () => {
    expect(jiraUserId({ accountId: 'a', emailAddress: 'e@x' })).toBe('e@x')
    expect(jiraUserId({ accountId: 'a' })).toBe('a')
    expect(jiraUserId(null)).toBe('')
  })
  it('jiraTicketFields adds only the configured custom field ids to the base list', () => {
    expect(JIRA_TICKET_FIELDS).toEqual(expect.arrayContaining(['summary', 'status', 'updated']))
    expect(jiraTicketFields(cfg)).toEqual(
      expect.arrayContaining([
        'summary',
        'status',
        'updated',
        'customfield_10066',
        'customfield_10068',
      ]),
    )
    expect(jiraTicketFields(bare)).toEqual(JIRA_TICKET_FIELDS)
  })
})

describe('jiraIssueToTicket', () => {
  it('maps a WB-1 shaped issue', () => {
    const t = jiraIssueToTicket(issue, cfg, { botIds: new Set(['bot@x.de']) })
    expect(t).toMatchObject({
      id: 'WB-1',
      source: 'jira',
      title: { de: 'Hello', en: 'Hello', zh: 'Hello' },
      description: '<p>line one</p><p>line two</p>',
      direction: 'DE→CN',
      ticketType: 'Task',
      status: 'Open',
      creator: 'r@x.de',
      repo: 'workbench-demo/ai-workbench',
      requirementRef: '',
      assignees: ['acc2'],
      thread: [],
      linkedMrs: [],
      attachedDiagram: '',
      modified: '2026-10-21 08:00:00.000',
      modifiedUtc: '2026-10-21T08:00:00.000Z',
    })
    expect(t.attachments[0]).toMatchObject({
      name: '77',
      fileName: 'a.png',
      size: 5,
      isImage: true,
    })
    expect(t.attachments[1].isImage).toBe(false)
    expect(t.activity.map((a) => a.action)).toEqual([
      'set status to In Progress',
      'cleared assignee',
    ])
    expect(t.activity[0]).toMatchObject({ actor: 'bot@x.de', actorName: 'Bot', bySystem: true })
  })
  // An item parsed from JSON without `toString` still inherits Object.prototype.toString, a function.
  it('reads a changelog item without toString as cleared', () => {
    const items = [JSON.parse('{"field":"labels"}')]
    const i = {
      ...issue,
      changelog: { histories: [{ ...issue.changelog!.histories[0], items }] },
    }
    expect(jiraIssueToTicket(i, cfg).activity.map((a) => a.action)).toEqual(['cleared labels'])
  })
  it('unknown direction falls back to DE→CN; unconfigured fields read empty', () => {
    const i = { ...issue, fields: { ...issue.fields, customfield_10068: { value: 'X→Y' } } }
    expect(jiraIssueToTicket(i, cfg).direction).toBe('DE→CN')
    expect(jiraIssueToTicket(issue, bare).repo).toBe('')
  })
  it('maps comments', () => {
    const t = jiraIssueToTicket(issue, cfg, {
      comments: [
        {
          id: 'c1',
          author: { accountId: 'a', displayName: 'A' },
          body: textToAdf('hi'),
          created: '2026-10-21T10:00:00.000+0200',
        },
      ],
    })
    expect(t.comments[0]).toMatchObject({
      id: 'c1',
      author: 'a',
      authorName: 'A',
      text: 'hi',
      pinned: false,
      attachments: [],
    })
    expect(t.thread).toEqual([])
  })
  it('jiraIssueToParts', () => {
    const p = jiraIssueToParts(
      issue,
      [
        {
          id: 'c',
          body: textToAdf('see https://e.com/x'),
          created: '2026-10-21T10:00:00.000+0200',
        },
      ],
      cfg,
    )
    expect(p.title).toBe('Hello')
    expect(p.description).toBe('line one\nline two')
    expect(p.comments).toEqual(['see https://e.com/x'])
    expect(p.links).toEqual(['https://e.com/x'])
  })
})

describe('write payloads', () => {
  const input = {
    title: { de: '', en: 'T', zh: '' },
    description: 'd',
    direction: 'CN→DE' as const,
    ticketType: 'Bug',
    repo: 'g/p',
    requirementRef: 'R1',
  }
  it('create with configured fields', () => {
    expect(ticketCreateToJira(input, cfg)).toEqual({
      project: { key: 'WB' },
      summary: 'T',
      issuetype: { name: 'Bug' },
      description: textToAdf('d'),
      customfield_10068: { value: 'CN→DE' },
      customfield_10066: 'g/p',
      customfield_10067: 'R1',
    })
  })
  it('a field id that names an Object.prototype member stays an own key on both payloads', () => {
    const odd = { ...cfg, fields: { ...cfg.fields, repo: '__proto__' } }
    const created = ticketCreateToJira(input, odd)
    expect(Object.hasOwn(created, '__proto__')).toBe(true)
    expect(Object.getPrototypeOf(created)).toBe(Object.prototype)
    expect(Object.hasOwn(ticketUpdateToJira({ repo: 'x' }, odd), '__proto__')).toBe(true)
  })
  it('create with unconfigured fields omits them', () => {
    const f = ticketCreateToJira(input, bare)
    expect(Object.keys(f).sort()).toEqual(['description', 'issuetype', 'project', 'summary'])
  })
  // Review round 3: without JIRA_FIELD_PROJECT / JIRA_FIELD_LINE a named project or line was
  // dropped silently, and a switch from repository to project erased the repository while the
  // project went nowhere. Such a write is refused (400) before anything is sent.
  it('refuses a project or line the deployment keeps no Jira field for', () => {
    expect(() => ticketCreateToJira({ ...input, repo: undefined, project: 'WEB' }, bare)).toThrow(
      BadRequestException,
    )
    expect(() => ticketUpdateToJira({ project: 'WEB' }, bare)).toThrow(/JIRA_FIELD_PROJECT/)
    expect(() => ticketUpdateToJira({ repo: '', project: 'WEB' }, bare)).toThrow(
      /JIRA_FIELD_PROJECT/,
    )
    const projectOnly = { ...cfg, fields: { ...cfg.fields, line: '' } }
    expect(() => ticketUpdateToJira({ project: 'WEB', line: 'v5' }, projectOnly)).toThrow(
      /JIRA_FIELD_LINE/,
    )
    expect(ticketUpdateToJira({ project: 'WEB' }, projectOnly)).toEqual({
      customfield_10069: 'WEB',
    })
  })

  // The workbench project and its line (design record 2026-11-04, §5.1), plain text fields.
  it('reads and writes the workbench project and line where configured', () => {
    const named = {
      ...issue,
      fields: { ...issue.fields, customfield_10069: ' WEB ', customfield_10070: 'v5' },
    }
    expect(jiraIssueToTicket(named, cfg)).toMatchObject({ project: 'WEB', line: 'v5' })
    expect(jiraIssueToTicket(named, bare)).toMatchObject({ project: '', line: '' })
    expect(
      ticketCreateToJira({ ...input, repo: undefined, project: 'WEB', line: 'v5' }, cfg),
    ).toMatchObject({
      customfield_10069: 'WEB',
      customfield_10070: 'v5',
    })
    expect(ticketUpdateToJira({ project: '', line: '' }, cfg)).toEqual({
      customfield_10069: '',
      customfield_10070: '',
    })
    // Clearing a field the deployment does not keep writes nothing, as before.
    expect(ticketUpdateToJira({ project: '', line: '' }, bare)).toEqual({})
    expect(jiraTicketFields(cfg)).toEqual(
      expect.arrayContaining(['customfield_10069', 'customfield_10070']),
    )
  })
  it('update sends only what the patch names; empty repo is an instruction', () => {
    expect(ticketUpdateToJira({ repo: '' }, cfg)).toEqual({ customfield_10066: '' })
    expect(ticketUpdateToJira({ title: 'N', description: 'x', ticketType: 'Task' }, cfg)).toEqual({
      summary: 'N',
      description: textToAdf('x'),
      issuetype: { name: 'Task' },
    })
    expect(ticketUpdateToJira({ repo: 'a', direction: 'DE→CN' }, bare)).toEqual({})
  })
})
