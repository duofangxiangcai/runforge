import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common'
import type { Identity } from '../../core/governance/identity'
import type { InternalTicketRow } from './internal-ticket.store'
import { InternalRelayService } from './internal-relay.service'

const WANG: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }

const ROW: InternalTicketRow = {
  seq: '3',
  subject: 'Fix it',
  description: 'text',
  direction: 'DE→CN',
  ticketType: 'Bug',
  status: 'Open',
  creator: 'wang',
  requirementRef: '',
  repo: 'workbench-demo/tv',
  project: '',
  line: '',
  createdAt: 'T0',
  modified: 'T1',
  assignees: [],
}

const ACCOUNTS = [
  { username: 'alice', name: 'Alice A', role: 'CN Developer' },
  { username: 'alan', name: 'Al B', role: 'Agent' },
  { username: 'workflow-sweep-bot', name: 'Al sweep', role: 'system' },
  { username: 'mcp-service', name: 'Al mcp', role: 'system' },
  ...Array.from({ length: 12 }, (_, i) => ({
    username: `al${i}`,
    name: `Pal ${i}`,
    role: 'CN Developer',
  })),
  { username: 'zed', name: 'Zed', role: 'CN Developer', email: 'zed@Corp.example' },
]

function setup(store: Record<string, unknown> = {}) {
  const calls: unknown[][] = []
  const rec =
    (name: string, ret: unknown) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args])
      return ret
    }
  const base = {
    get: async (seq: string) => (seq === '3' ? ROW : null),
    comments: async () => [],
    activity: async () => [],
    attachments: async () => [],
    create: rec('create', ROW),
    update: rec('update', ROW),
    setStatus: rec('setStatus', ROW),
    setAssignees: rec('setAssignees', ROW),
    addComment: rec('addComment', { id: '7', author: 'wang', text: 't', at: 'T', attachments: [] }),
    addAttachment: rec('addAttachment', {}),
    readAttachment: async () => null,
    ...store,
  }
  const actions: string[] = []
  const gov = {
    govern: async (req: { action: string }, fn: () => Promise<unknown>) => {
      actions.push(req.action)
      return fn()
    },
  }
  const titles = {
    translate: async (s: string) => ({ de: s, en: s, zh: s }),
    cached: async () => new Map(),
  }
  const accounts = { membershipAccounts: async () => ACCOUNTS }
  const svc = new InternalRelayService(
    base as never,
    accounts as never,
    gov as never,
    titles as never,
  )
  return { svc, calls, actions }
}

const NEW = {
  title: { de: 'x', en: 'New', zh: 'x' },
  description: 'd',
  direction: 'DE→CN' as const,
  ticketType: 'Bug',
}

describe('InternalRelayService', () => {
  it('owns AIWB ids only', () => {
    const { svc } = setup()
    expect(svc.owns('AIWB-3')).toBe(true)
    expect(svc.owns('WB-3')).toBe(false)
    expect(svc.owns('12')).toBe(false)
  })

  it('get maps a row to an internal ticket; unknown seq is 404', async () => {
    const { svc } = setup()
    expect(await svc.get(WANG, 'AIWB-3')).toMatchObject({ id: 'AIWB-3', source: 'internal' })
    await expect(svc.get(WANG, 'AIWB-99')).rejects.toBeInstanceOf(NotFoundException)
  })

  it('update is a 409 when modified differs from the row, and writes nothing', async () => {
    const { svc, calls } = setup()
    const patch = { description: 'x' }
    await expect(
      svc.update(WANG, { id: 'AIWB-3', modified: 'stale', patch }),
    ).rejects.toBeInstanceOf(ConflictException)
    expect(calls).toEqual([])
    await svc.update(WANG, { id: 'AIWB-3', modified: 'T1', patch })
    expect(calls.map((c) => c[0])).toEqual(['update'])
  })

  it('setStatus writes through the store as the acting user', async () => {
    const { svc, calls } = setup()
    await svc.setStatus(WANG, { id: 'AIWB-3', status: 'In Dev' })
    expect(calls).toContainEqual(['setStatus', 'wang', '3', 'In Dev'])
  })

  it('setStatus refuses a status outside the six', async () => {
    const { svc } = setup()
    await expect(svc.setStatus(WANG, { id: 'AIWB-3', status: 'Replied' })).rejects.toBeInstanceOf(
      BadRequestException,
    )
  })

  it('transition maps the action to its status', async () => {
    const { svc, calls } = setup()
    await svc.transition(WANG, { id: 'AIWB-3', action: 'Mark Done' })
    expect(calls).toContainEqual(['setStatus', 'wang', '3', 'Done'])
    await svc.transition(WANG, { id: 'AIWB-3', action: 'Reopen' })
    expect(calls).toContainEqual(['setStatus', 'wang', '3', 'Open'])
  })

  it('readAttachment is 404 when the store finds nothing for this ticket', async () => {
    const { svc } = setup()
    await expect(svc.readAttachment(WANG, 'AIWB-3', '9')).rejects.toBeInstanceOf(NotFoundException)
  })

  it('readAttachment returns the bytes the store gives', async () => {
    const { svc } = setup({
      readAttachment: async (seq: string, id: string) =>
        seq === '3' && id === '9' ? { fileName: 'a.txt', content: new Uint8Array([1]) } : null,
    })
    expect(await svc.readAttachment(WANG, 'AIWB-3', '9')).toMatchObject({ fileName: 'a.txt' })
  })

  it('searchAgents skips Agent role and system identities and caps at 10', async () => {
    const { svc } = setup()
    const hits = await svc.searchAgents(WANG, 'AL')
    expect(hits).toHaveLength(10)
    const values = hits.map((h) => h.value)
    expect(values).not.toContain('alan')
    expect(values).not.toContain('workflow-sweep-bot')
    expect(values).not.toContain('mcp-service')
    expect(hits[0]).toEqual({ value: 'alice', description: 'Alice A' })
  })

  it('searchAgents finds an account by its email alone', async () => {
    const { svc } = setup()
    expect(await svc.searchAgents(WANG, 'CORP.example')).toEqual([
      { value: 'zed', description: 'Zed' },
    ])
  })

  it('create refuses an unknown type, a bad direction and a long requirement ref', async () => {
    const { svc, calls } = setup()
    await expect(svc.create(WANG, { ...NEW, ticketType: 'Epic' })).rejects.toBeInstanceOf(
      BadRequestException,
    )
    await expect(svc.create(WANG, { ...NEW, direction: 'EN→FR' as never })).rejects.toBeInstanceOf(
      BadRequestException,
    )
    await expect(
      svc.create(WANG, { ...NEW, requirementRef: 'x'.repeat(141) }),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(calls).toHaveLength(0)
  })

  it('create stores the English title as the subject', async () => {
    const { svc, calls } = setup()
    await svc.create(WANG, { ...NEW, repo: 'workbench-demo/tv' })
    expect(calls[0]).toEqual([
      'create',
      'wang',
      {
        subject: 'New',
        description: 'd',
        direction: 'DE→CN',
        ticketType: 'Bug',
        requirementRef: '',
        repo: 'workbench-demo/tv',
        project: '',
        line: '',
      },
    ])
  })

  it('create and update store the workbench project and its line', async () => {
    const { svc, calls } = setup()
    await svc.create(WANG, { ...NEW, project: 'WEB', line: 'v5' })
    expect(calls[0][2]).toMatchObject({ repo: '', project: 'WEB', line: 'v5' })
    await svc.update(WANG, { id: 'AIWB-3', patch: { project: '', line: '' } })
    expect(calls[1]).toEqual([
      'update',
      'wang',
      '3',
      expect.objectContaining({ project: '', line: '' }),
    ])
  })

  it('listStatuses carries the project and line of each row', async () => {
    const { svc } = setup({
      statusRows: async () => [
        {
          seq: '3',
          status: 'Open',
          ticketType: 'Bug',
          repo: '',
          project: 'WEB',
          line: 'v5',
          modified: 'T',
        },
      ],
    })
    await expect(svc.listStatuses(WANG)).resolves.toEqual([
      {
        id: 'AIWB-3',
        status: 'Open',
        ticketType: 'Bug',
        repo: '',
        project: 'WEB',
        line: 'v5',
        modified: 'T',
      },
    ])
  })

  it('postThread refuses Chinese text before anything is written', async () => {
    const { svc, calls } = setup()
    await expect(
      svc.postThread(WANG, {
        id: 'AIWB-3',
        side: 'CN',
        author: 'wang',
        source: 'user',
        lang: 'en',
        text: '\u4f60\u597d',
      }),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(calls).toHaveLength(0)
  })

  it('postThread attaches files to the comment and collects failures', async () => {
    const { svc, calls, actions } = setup({
      addAttachment: async (_a: string, _s: string, f: { fileName: string }) => {
        if (f.fileName === 'bad.exe') throw new BadRequestException('refused')
        return {}
      },
    })
    const file = (fileName: string) => ({ fileName, size: 1, content: new Uint8Array([1]) })
    const out = await svc.postThread(
      WANG,
      { id: 'AIWB-3', side: 'CN', author: 'wang', source: 'user', lang: 'en', text: 'hi' },
      [file('ok.txt'), file('bad.exe')],
    )
    expect(calls[0]).toEqual(['addComment', 'wang', '3', 'hi'])
    expect(out.failedAttachments).toEqual([{ fileName: 'bad.exe', reason: 'refused' }])
    // Audited as ERPNext audits a file posted with a comment.
    expect(actions.filter((a) => a.endsWith('.attach'))).toEqual([
      'relay.thread.attach',
      'relay.thread.attach',
    ])
  })

  it('setAssignees passes the whole roster', async () => {
    const { svc, calls } = setup()
    await svc.setAssignees(WANG, { id: 'AIWB-3', assignees: ['alice', 'zed'] })
    expect(calls).toContainEqual(['setAssignees', 'wang', '3', ['alice', 'zed']])
  })

  it('setAssignees refuses usernames that are no login account, naming them', async () => {
    const { svc, calls } = setup()
    const err = await svc
      .setAssignees(WANG, { id: 'AIWB-3', assignees: ['alice', 'li', 'nobody'] })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BadRequestException)
    expect((err as Error).message).toBe('Unknown assignees: li, nobody')
    expect(calls).toHaveLength(0)
  })

  it('createWithAttachments refuses unknown assignees before creating anything', async () => {
    const { svc, calls } = setup()
    await expect(svc.createWithAttachments(WANG, NEW, [], ['ghost'])).rejects.toThrow(
      'Unknown assignees: ghost',
    )
    expect(calls).toHaveLength(0)
  })

  it('create refuses a missing ticketType with a 400, not a database error', async () => {
    const { svc, calls } = setup()
    await expect(
      svc.create(WANG, { ...NEW, ticketType: undefined } as never),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(calls).toHaveLength(0)
  })

  it('create without a direction stores the default every source reads a missing one as', async () => {
    const { svc, calls } = setup()
    await svc.create(WANG, { ...NEW, direction: undefined })
    expect(JSON.stringify(calls)).toContain('DE→CN')
  })

  it('answers the vocabulary and who-am-I without a store', async () => {
    const { svc } = setup()
    expect(svc.listStatusOptions().map((s) => s.category)).toEqual([
      'Open',
      'Open',
      'Open',
      'Open',
      'Resolved',
      'Resolved',
    ])
    expect((await svc.listTicketTypeOptions(WANG)).map((t) => t.name)).toEqual([
      'Feature',
      'Bug',
      'Question',
      'Spec',
    ])
    expect(await svc.whoAmI(WANG)).toBe('wang')
  })

  it('repliesForDay maps the store rows to AIWB replies', async () => {
    const days: string[] = []
    const { svc } = setup({
      commentsOnDay: async (day: string) => {
        days.push(day)
        return [
          {
            seq: '3',
            subject: 'Fix it',
            author: 'alice',
            text: 'done',
            at: '2026-10-21 08:00:00.000',
          },
        ]
      },
    })
    expect(await svc.repliesForDay(WANG, '2026-10-21')).toEqual([
      {
        ticketId: 'AIWB-3',
        subject: 'Fix it',
        text: 'done',
        author: 'alice',
        at: '2026-10-21 08:00:00.000',
        atUtc: '2026-10-21T08:00:00.000Z',
      },
    ])
    expect(days).toEqual(['2026-10-21'])
  })

  it('probeTicket is present for a row and gone for none', async () => {
    const { svc } = setup()
    expect(await svc.probeTicket(WANG, 'AIWB-3')).toBe('present')
    expect(await svc.probeTicket(WANG, 'AIWB-99')).toBe('gone')
  })
})
