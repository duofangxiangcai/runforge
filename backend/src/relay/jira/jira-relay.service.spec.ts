import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common'
import { jiraUpdatedToModified } from './jira-issue-mapping'
import { AuditStore } from '../../core/audit/audit.store'
import { GovernanceService } from '../../core/governance/governance.service'
import type { Identity } from '../../core/governance/identity'
import type { JiraConfig } from './jira-config'
import { JiraRelayService } from './jira-relay.service'
import { JiraHttpError, type JiraIssue } from './jira-rest-client'

const WANG: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }
const CFG: JiraConfig = {
  baseUrl: 'https://x.atlassian.net',
  projectKeys: ['WB'],
  defaultProject: 'WB',
  fields: { repo: 'customfield_1', requirementRef: '', direction: '', project: '', line: '' },
}

const titles = {
  translate: async (s: string) => ({ de: `D:${s}`, en: s, zh: `Z:${s}` }),
  cached: async (ss: string[]) =>
    new Map(ss.map((s) => [s, { de: `D:${s}`, en: s, zh: `Z:${s}` }])),
} as never

function issue(key = 'WB-1', over: Record<string, unknown> = {}): JiraIssue {
  return {
    id: '10001',
    key,
    fields: {
      summary: 'Fix it',
      status: { name: 'To Do', statusCategory: { key: 'new' } },
      issuetype: { name: 'Task' },
      updated: '2026-10-21T10:00:00.000+0000',
      customfield_1: 'workbench-demo/tv',
      attachment: [{ id: 'att-1', filename: 'a.png', size: 1 }],
      ...over,
    },
  }
}

const adf = (text: string) => ({
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
})

function setup(client: Record<string, unknown> = {}) {
  const calls: string[] = []
  const base = {
    getIssue: async (key: string) => issue(key),
    comments: async () => [],
    transitions: async () => [
      { id: '11', name: 'Start', to: { name: 'In Progress' } },
      { id: '12', name: 'Finish', to: { name: 'Done' } },
    ],
    doTransition: async (_k: string, id: string) => void calls.push(`transition:${id}`),
    ...client,
  }
  const gov = new GovernanceService(new AuditStore())
  gov.registerWrite(
    'relay.ticket.create',
    'relay.ticket.attach',
    'relay.ticket.assign',
    'relay.ticket.update',
    'relay.ticket.transition',
    'relay.ticket.status',
    'relay.thread.post',
    'relay.thread.attach',
  )
  const svc = new JiraRelayService({ forIdentity: async () => base } as never, gov, titles, CFG)
  let writes = 0
  svc.setOnWrite(() => void writes++)
  return { svc, calls, gov, writes: () => writes }
}

describe('JiraRelayService', () => {
  it('owns only ids of configured projects', () => {
    const { svc } = setup()
    expect(svc.owns('WB-1')).toBe(true)
    expect(svc.owns('ABC-1')).toBe(false)
    expect(svc.owns('42')).toBe(false)
  })

  it('update is a 409 when modified differs from the issue, and writes nothing', async () => {
    const updated: string[] = []
    const { svc } = setup({ updateIssue: async (k: string) => void updated.push(k) })
    const err = await svc
      .update(WANG, { id: 'WB-1', modified: 'stale', patch: { description: 'x' } })
      .catch((e) => e)
    expect(err).toBeInstanceOf(ConflictException)
    expect(updated).toEqual([])
    await svc.update(WANG, {
      id: 'WB-1',
      modified: jiraUpdatedToModified('2026-10-21T10:00:00.000+0000'),
      patch: { description: 'x' },
    })
    expect(updated).toEqual(['WB-1'])
  })

  it('setStatus posts the transition whose target is the mapped Jira name', async () => {
    const { svc, calls, writes } = setup()
    await svc.setStatus(WANG, { id: 'WB-1', status: 'In Dev' })
    expect(calls).toEqual(['transition:11'])
    expect(writes()).toBe(1)
  })

  it('setStatus with no matching transition is a 409 naming the target, nothing written', async () => {
    const { svc, calls } = setup()
    const err = await svc.setStatus(WANG, { id: 'WB-1', status: 'In Review' }).catch((e) => e)
    expect(err).toBeInstanceOf(ConflictException)
    expect(err.message).toContain('In Review')
    expect(calls).toEqual([])
  })

  it('moving to the status the issue already has writes nothing', async () => {
    const { svc, calls } = setup({
      getIssue: async (key: string) =>
        issue(key, { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } }),
    })
    await svc.setStatus(WANG, { id: 'WB-1', status: 'In Dev' })
    await svc.transition(WANG, { id: 'WB-1', action: 'Start Dev' })
    expect(calls).toEqual([])
  })

  it('transition refuses an action outside the vocabulary, inherited names included', async () => {
    const { svc, calls } = setup()
    for (const action of ['constructor', 'toString', 'Nope']) {
      await expect(
        svc.transition(WANG, { id: 'WB-1', action: action as 'Accept' }),
      ).rejects.toMatchObject({ status: 400 })
    }
    expect(calls).toEqual([])
  })

  it('transition maps the action to its status', async () => {
    const { svc, calls } = setup()
    await svc.transition(WANG, { id: 'WB-1', action: 'Mark Done' })
    expect(calls).toEqual(['transition:12'])
  })

  describe('setAssignees', () => {
    it('resolves an email to an accountId', async () => {
      const assigned: unknown[][] = []
      const { svc } = setup({
        findUser: async () => [{ accountId: 'acc-1', emailAddress: 'a@b.c' }],
        setAssignee: async (...a: unknown[]) => void assigned.push(a),
      })
      await svc.setAssignees(WANG, { id: 'WB-1', assignees: ['a@b.c'] })
      expect(assigned).toEqual([['WB-1', 'acc-1']])
    })

    it('refuses zero matches and several non-exact matches, accepts one non-exact match', async () => {
      const assigned: unknown[][] = []
      let found: { accountId: string }[] = []
      const { svc } = setup({
        findUser: async () => found,
        setAssignee: async (...a: unknown[]) => void assigned.push(a),
      })
      const run = () => svc.setAssignees(WANG, { id: 'WB-1', assignees: ['a@b.c'] })
      await expect(run()).rejects.toThrow(BadRequestException)
      found = [{ accountId: 'x' }, { accountId: 'y' }]
      await expect(run()).rejects.toThrow(BadRequestException)
      expect(assigned).toEqual([])
      found = [{ accountId: 'x' }]
      await run()
      expect(assigned).toEqual([['WB-1', 'x']])
    })

    it('uses a value without @ as the accountId', async () => {
      const assigned: unknown[][] = []
      const { svc } = setup({ setAssignee: async (...a: unknown[]) => void assigned.push(a) })
      await svc.setAssignees(WANG, { id: 'WB-1', assignees: ['acc-9'] })
      expect(assigned).toEqual([['WB-1', 'acc-9']])
    })

    it('refuses two assignees', async () => {
      const { svc } = setup({ setAssignee: async () => undefined })
      await expect(svc.setAssignees(WANG, { id: 'WB-1', assignees: ['a', 'b'] })).rejects.toThrow(
        BadRequestException,
      )
    })

    it('unassigns on an empty roster', async () => {
      const assigned: unknown[][] = []
      const { svc } = setup({ setAssignee: async (...a: unknown[]) => void assigned.push(a) })
      await svc.setAssignees(WANG, { id: 'WB-1', assignees: [] })
      expect(assigned).toEqual([['WB-1', null]])
    })
  })

  it('postThread names the files that landed and reports the one that failed', async () => {
    const bodies: unknown[] = []
    const { svc } = setup({
      addAttachment: async (_k: string, f: { fileName: string }) => {
        if (f.fileName === 'b.pdf') throw new Error('too big')
        return { id: 'x', filename: f.fileName, size: 1 }
      },
      addComment: async (_k: string, body: unknown) => void bodies.push(body),
    })
    const files = [
      { fileName: 'a.png', content: Buffer.from('1') },
      { fileName: 'b.pdf', content: Buffer.from('2') },
    ]
    const res = await svc.postThread(
      WANG,
      { id: 'WB-1', side: 'CN', author: 'wang', source: 'user', lang: 'en', text: 'hello' },
      files as never,
    )
    const paragraphs = (bodies[0] as { content: { content: { text: string }[] }[] }).content.map(
      (p) => p.content[0].text,
    )
    expect(paragraphs).toEqual(['hello', 'Attachments: a.png'])
    expect(res.failedAttachments).toEqual([{ fileName: 'b.pdf', reason: 'too big' }])
  })

  // A file posted with a comment is audited as ERPNext audits it: relay.thread.attach.
  it('audits a file posted with a comment as relay.thread.attach', async () => {
    const { svc, gov } = setup({
      addAttachment: async (_k: string, f: { fileName: string }) => ({
        id: 'x',
        filename: f.fileName,
      }),
      addComment: async () => undefined,
    })
    const govern = jest.spyOn(gov, 'govern')
    await svc.postThread(
      WANG,
      { id: 'WB-1', side: 'CN', author: 'wang', source: 'user', lang: 'en', text: 'hello' },
      [{ fileName: 'a.png', content: Buffer.from('1') }] as never,
    )
    const actions = govern.mock.calls.map(([req]) => req.action)
    expect(actions).toContain('relay.thread.attach')
    expect(actions).not.toContain('relay.ticket.attach')
  })

  // Jira has no comment search: the issues updated since that day are read, then their comments,
  // keeping those created on the day (UTC).
  it('repliesForDay reads the comments created that day on recently updated issues', async () => {
    const jqls: string[] = []
    const { svc } = setup({
      search: async (jql: string) => {
        jqls.push(jql)
        return [issue('WB-1'), issue('WB-2', { summary: 'Other' })]
      },
      comments: async (key: string) =>
        key === 'WB-1'
          ? [
              {
                id: '1',
                author: { accountId: 'a', emailAddress: 'a@x.de' },
                body: adf('old'),
                created: '2026-10-20T23:00:00.000+0000',
              },
              {
                id: '2',
                author: { accountId: 'b' },
                body: adf('new'),
                created: '2026-10-21T10:00:00.000+0200',
              },
            ]
          : [],
    })
    expect(await svc.repliesForDay(WANG, '2026-10-21')).toEqual([
      {
        ticketId: 'WB-1',
        subject: 'Fix it',
        text: 'new',
        author: 'b',
        at: '2026-10-21 08:00:00.000',
        atUtc: '2026-10-21T08:00:00.000Z',
      },
    ])
    expect(jqls).toEqual(['project in (WB) AND updated >= "2026-10-21" ORDER BY updated DESC'])
  })

  it('readAttachment refuses an id that is not on the issue', async () => {
    const { svc } = setup({ attachment: async () => ({ id: 'att-2', filename: 'z', size: 1 }) })
    await expect(svc.readAttachment(WANG, 'WB-1', 'att-2')).rejects.toThrow(NotFoundException)
  })

  it('readAttachment downloads an attachment of the issue', async () => {
    const { svc } = setup({
      attachment: async () => ({ id: 'att-1', filename: 'a.png', size: 1, content: '/c/1' }),
      download: async () => ({ content: new Uint8Array([1]), contentType: 'image/png' }),
    })
    const file = await svc.readAttachment(WANG, 'WB-1', 'att-1')
    expect(file.fileName).toBe('a.png')
    expect(file.contentType).toBe('image/png')
  })

  describe('probeTicket', () => {
    it('answers gone on 404', async () => {
      const { svc } = setup({
        getIssue: async () => {
          throw new JiraHttpError(404, 'nope')
        },
      })
      await expect(svc.probeTicket(WANG, 'WB-1')).resolves.toBe('gone')
    })
    it('rejects on 500', async () => {
      const { svc } = setup({
        getIssue: async () => {
          throw new JiraHttpError(500, 'boom')
        },
      })
      await expect(svc.probeTicket(WANG, 'WB-1')).rejects.toThrow('boom')
    })
  })

  it('get maps a 404 to NotFoundException', async () => {
    const { svc } = setup({
      getIssue: async () => {
        throw new JiraHttpError(404, 'nope')
      },
    })
    await expect(svc.get(WANG, 'WB-1')).rejects.toThrow(NotFoundException)
  })

  it('listStatuses maps each issue to a status row', async () => {
    const { svc } = setup({ search: async () => [issue('WB-1')] })
    await expect(svc.listStatuses(WANG)).resolves.toEqual([
      {
        id: 'WB-1',
        status: 'Open',
        ticketType: 'Task',
        repo: 'workbench-demo/tv',
        // No project field is configured in this setup: the ticket names no project.
        project: '',
        line: '',
        modified: '2026-10-21 10:00:00.000',
      },
    ])
  })

  it('list filters open tickets in JQL and translates titles from cache', async () => {
    const jqls: string[] = []
    const { svc } = setup({
      search: async (jql: string) => {
        jqls.push(jql)
        return [issue('WB-1')]
      },
    })
    const rows = await svc.list(WANG, { open: true })
    expect(jqls).toEqual(['project in (WB) AND statusCategory != Done ORDER BY updated DESC'])
    expect(rows[0].title.zh).toBe('Z:Fix it')
  })

  it('refuses Chinese prose on create', async () => {
    const { svc } = setup()
    await expect(
      svc.create(WANG, {
        title: { de: '', en: '\u6807\u9898', zh: '' },
        description: '',
        direction: 'DE→CN',
        ticketType: 'Task',
      } as never),
    ).rejects.toThrow(BadRequestException)
  })

  it('searchAgents returns the id as value and the name as description', async () => {
    const { svc } = setup({
      searchAssignable: async () => [
        { accountId: 'acc-1', emailAddress: 'a@b.c', displayName: 'Ann' },
      ],
    })
    await expect(svc.searchAgents(WANG, 'a')).resolves.toEqual([
      { value: 'a@b.c', description: 'Ann' },
    ])
  })

  it('lists ticket types without sub-tasks and Epic', async () => {
    const { svc } = setup({
      issueTypes: async () => [
        { id: '1', name: 'Task', subtask: false },
        { id: '2', name: 'Epic', subtask: false },
        { id: '3', name: 'Sub-task', subtask: true },
      ],
    })
    await expect(svc.listTicketTypeOptions(WANG)).resolves.toEqual([{ name: 'Task' }])
  })
})
