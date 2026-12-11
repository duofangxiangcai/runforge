import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common'
import { AuthService } from '../core/governance/auth.service'
import { MAX_FILES, MAX_FILE_BYTES } from './attachment-rules'
import { INTERCEPTORS_METADATA } from '@nestjs/common/constants'
import { ErpnextCredentialRejectedInterceptor } from './erpnext-credential-rejected.interceptor'
import { RelayController } from './relay.controller'

function make(
  downloadName = 'crash.png',
  ticketLink: (id: string) => string | null = (id) => `https://erp.example.com/app/hd-ticket/${id}`,
) {
  const auth = new AuthService()
  auth.register('demo-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
  auth.register('demo-agent', { username: 'bot', role: 'Agent', via: 'agent' })
  const calls: string[] = []
  const svc = {
    list: async (id: { username: string }) => {
      calls.push(`list:${id.username}`)
      return []
    },
    get: async () => ({ id: 'ISS-1' }),
    ticketProjects: async () => {
      calls.push('ticketProjects')
      return [
        { key: 'WEB', name: 'Web', intake: true, lines: [{ line: 'default', label: 'Default' }] },
      ]
    },
    digestTicket: async (id: { username: string }, ticketId: string, lang: string) => {
      calls.push(`digestTicket:${id.username}:${ticketId}:${lang}`)
      return { headline: 'h', todos: ['t'] }
    },
    translateDraft: async (
      id: { username: string },
      texts: Record<string, string>,
      lang: string,
    ) => {
      calls.push(`translateDraft:${id.username}:${lang}:${Object.keys(texts).join(',')}`)
      return Object.fromEntries(Object.entries(texts).map(([k, v]) => [k, `${lang}:${v}`]))
    },
    create: async (id: { username: string }, input: { direction: string }) => {
      calls.push(`create:${id.username}:${input.direction}`)
      return { id: 'ISS-2' }
    },
    update: async (id: { username: string }, input: { id: string; patch: unknown }) => {
      calls.push(`update:${id.username}:${input.id}:${JSON.stringify(input.patch)}`)
      return { id: input.id }
    },
    transition: async () => ({ id: 'ISS-1' }),
    listStatusOptions: async (id: { username: string }) => {
      calls.push(`listStatusOptions:${id.username}`)
      return [{ name: 'Open', category: 'Open' }]
    },
    listTicketTypeOptions: async (id: { username: string }) => {
      calls.push(`listTicketTypeOptions:${id.username}`)
      return [{ name: 'Bug' }]
    },
    setStatus: async (id: { username: string }, input: { id: string; status: string }) => {
      calls.push(`setStatus:${id.username}:${input.id}:${input.status}`)
      return { id: input.id, status: input.status }
    },
    setAssignees: async (id: { username: string }, input: { id: string; assignees: string[] }) => {
      calls.push(`setAssignees:${id.username}:${input.id}:${input.assignees.join('|')}`)
      return { id: input.id, assignees: input.assignees }
    },
    postThread: async (
      id: { username: string },
      input: { id: string; text: string },
      files: { fileName: string; size: number }[] = [],
    ) => {
      calls.push(
        `postThread:${id.username}:${input.id}:${input.text}:${files
          .map((f) => `${f.fileName}/${f.size}`)
          .join(',')}`,
      )
      return { ticket: { id: input.id }, failedAttachments: [] }
    },
    clarifyRound: async () => ({ phase: 'done', clarifiedText: 'x', consistencyCheck: null }),
    whoAmI: async (id: { username: string }) => {
      calls.push(`whoami:${id.username}`)
      return 'wang@de.example.com'
    },
    createWithAttachments: async (
      id: { username: string },
      input: { title: { en: string } },
      files: { fileName: string; size: number; content: Uint8Array; contentType?: string }[],
      assignees: string[],
    ) => {
      calls.push(
        `createWithAttachments:${id.username}:${input.title.en}:${files
          .map((f) => `${f.fileName}/${f.size}/${f.content.length}/${f.contentType}`)
          .join(',')}:${(assignees ?? []).join('|')}`,
      )
      return { ticket: { id: 'ISS-2' }, failedAttachments: [], failedAssignees: [] }
    },
    searchAgents: async (id: { username: string }, txt: string) => {
      calls.push(`searchAgents:${id.username}:${txt}`)
      return [{ value: 'wang@cn.example.com', label: 'Wang Wei' }]
    },
    readAttachment: async (id: { username: string }, ticketId: string, name: string) => {
      calls.push(`readAttachment:${id.username}:${ticketId}:${name}`)
      return {
        fileName: downloadName,
        content: new Uint8Array([1, 2, 3]),
        contentType: 'image/png',
      }
    },
    sources: () => ['erpnext', 'jira'],
    projectSources: () => ['erpnext'],
  }
  // The repository picker's feed. A different upstream (GitLab, on the deployment's own read
  // token) than everything else this controller serves, hence its own collaborator.
  const repos = {
    search: async (q: string) => {
      calls.push(`searchRepos:${q}`)
      return {
        configured: true,
        projects: [{ path: 'workbench-demo/ai-workbench', name: 'Workbench / AI Workbench' }],
      }
    },
  }
  return {
    ctrl: new RelayController(auth, svc as never, repos as never, ticketLink),
    calls,
    svc,
  }
}

const BEARER = 'Bearer demo-wang'

const TICKET_JSON = JSON.stringify({
  title: { en: 'Broken export', de: '', zh: '' },
  direction: 'DE→CN',
  ticketType: 'Bug',
})

// The four fields the controller reads off a multer file. Mirrors the local interface in
// relay.controller.ts (`@types/multer` is deliberately not a dependency).
const upload = (originalname: string, size: number, mimetype = 'image/png') => ({
  originalname,
  size,
  buffer: Buffer.alloc(size, 1),
  mimetype,
})

const attachCalls = (calls: string[]) => calls.filter((c) => c.startsWith('createWithAttachments:'))

describe('RelayController', () => {
  it('answers a refused ERPNext credential on every route as a coded 400', () => {
    expect(Reflect.getMetadata(INTERCEPTORS_METADATA, RelayController)).toContain(
      ErpnextCredentialRejectedInterceptor,
    )
  })

  it('lists with the resolved principal', async () => {
    const { ctrl, calls } = make()
    await ctrl.list(BEARER)
    expect(calls).toContain('list:wang')
  })

  it('rejects a malformed paging query with a 400', () => {
    const { ctrl } = make()
    expect(() => ctrl.list(BEARER, { limit: '0' })).toThrow(BadRequestException)
    expect(() => ctrl.list(BEARER, { offset: 'x' })).toThrow(BadRequestException)
    expect(() => ctrl.list(BEARER, { open: 'maybe' })).toThrow(BadRequestException)
  })

  it('answers where a ticket opens in its tracker', () => {
    const { ctrl } = make()
    expect(ctrl.link('DECN-7', BEARER)).toEqual({
      url: 'https://erp.example.com/app/hd-ticket/DECN-7',
    })
  })

  it('answers a null link when the tracker has none, rather than omitting the field', () => {
    const { ctrl } = make('crash.png', () => null)
    expect(ctrl.link('AIWB-3', BEARER)).toEqual({ url: null })
  })

  it('rejects an unauthenticated link read', () => {
    const { ctrl } = make()
    expect(() => ctrl.link('DECN-7', undefined)).toThrow(UnauthorizedException)
  })

  it('serves the ERPNext status vocabulary for the resolved principal', async () => {
    const { ctrl, calls } = make()
    expect(await ctrl.statuses(BEARER)).toEqual([{ name: 'Open', category: 'Open' }])
    expect(calls).toContain('listStatusOptions:wang')
  })

  it('rejects an unauthenticated status-vocabulary read', () => {
    const { ctrl } = make()
    expect(() => ctrl.statuses(undefined)).toThrow(UnauthorizedException)
  })

  it('serves the ERPNext ticket-type vocabulary for the resolved principal', async () => {
    const { ctrl, calls } = make()
    expect(await ctrl.ticketTypes(BEARER)).toEqual([{ name: 'Bug' }])
    expect(calls).toContain('listTicketTypeOptions:wang')
  })

  it('rejects an unauthenticated ticket-type read', () => {
    const { ctrl } = make()
    expect(() => ctrl.ticketTypes(undefined)).toThrow(UnauthorizedException)
  })

  it('sets a status by name, taking the ticket id from the path', async () => {
    const { ctrl, calls } = make()
    await ctrl.setStatus('ISS-7', { id: 'ignored', status: 'In Review' }, BEARER)
    expect(calls).toContain('setStatus:wang:ISS-7:In Review')
  })

  it('rejects an unauthenticated request', () => {
    const { ctrl } = make()
    expect(() => ctrl.list(undefined)).toThrow(UnauthorizedException)
  })

  it('sets the assignment roster, taking the ticket id from the path', async () => {
    const { ctrl, calls } = make()
    await ctrl.setAssignees('ISS-7', { id: 'ignored', assignees: ['a@x.de', 'b@x.de'] }, BEARER)
    expect(calls).toContain('setAssignees:wang:ISS-7:a@x.de|b@x.de')
  })

  // An empty roster is "assigned to nobody" — a real instruction, and the only way to unassign.
  it('passes an empty roster through rather than treating it as nothing to do', async () => {
    const { ctrl, calls } = make()
    await ctrl.setAssignees('ISS-7', { id: 'ISS-7', assignees: [] }, BEARER)
    expect(calls).toContain('setAssignees:wang:ISS-7:')
  })

  it('rejects an unauthenticated assignment write', () => {
    const { ctrl } = make()
    expect(() => ctrl.setAssignees('ISS-7', { id: 'ISS-7', assignees: [] }, undefined)).toThrow(
      UnauthorizedException,
    )
  })

  it('runs a clarify round with the resolved principal', async () => {
    const { ctrl } = make()
    const result = await ctrl.clarifyRound({ transcript: [{ role: 'draft', text: 'hi' }] }, BEARER)
    expect(result).toEqual({ phase: 'done', clarifiedText: 'x', consistencyCheck: null })
  })

  it('rejects a clarify round whose transcript does not start with a non-empty draft', () => {
    const { ctrl } = make()
    expect(() => ctrl.clarifyRound({ transcript: [] }, BEARER)).toThrow(BadRequestException)
    expect(() =>
      ctrl.clarifyRound({ transcript: [{ role: 'answer', text: 'x' }] }, BEARER),
    ).toThrow(BadRequestException)
    expect(() =>
      ctrl.clarifyRound({ transcript: [{ role: 'draft', text: '   ' }] }, BEARER),
    ).toThrow(BadRequestException)
  })

  describe('create ticket', () => {
    const VALID_TICKET = {
      title: { en: 'Broken export', de: '', zh: '' },
      direction: 'DE→CN' as const,
      ticketType: 'Bug',
    }

    it('creates with a valid direction', async () => {
      const { ctrl, calls } = make()
      await ctrl.create(VALID_TICKET, BEARER)
      expect(calls).toContain('create:wang:DE→CN')
    })

    it('rejects an unrecognized direction with 400 instead of reaching the service', async () => {
      const { ctrl, calls } = make()
      expect(() => ctrl.create({ ...VALID_TICKET, direction: 'DE->CN' as never }, BEARER)).toThrow(
        BadRequestException,
      )
      expect(calls).toEqual([])
    })

    it.each([{}, [], { title: null }])(
      'rejects a body without a title object (%p) with 400 instead of a 500 in the service',
      (body) => {
        const { ctrl, calls } = make()
        expect(() => ctrl.create(body as never, BEARER)).toThrow(BadRequestException)
        expect(calls).toEqual([])
      },
    )

    it('checks the direction on the multipart create door too', () => {
      const { ctrl, calls } = make()
      const ticket = JSON.stringify({ ...VALID_TICKET, direction: 'DE->CN' })
      expect(() => ctrl.createWithAttachments(undefined, ticket, undefined, BEARER)).toThrow(
        BadRequestException,
      )
      expect(calls).toEqual([])
    })

    it.each(['null', '[]', '"text"'])(
      'rejects a multipart ticket field that is valid JSON but not an object (%s)',
      (ticket) => {
        const { ctrl, calls } = make()
        expect(() => ctrl.createWithAttachments(undefined, ticket, undefined, BEARER)).toThrow(
          BadRequestException,
        )
        expect(calls).toEqual([])
      },
    )
  })

  describe('requirement ref length', () => {
    const TICKET = {
      title: { en: 'Broken export', de: '', zh: '' },
      direction: 'DE→CN' as const,
      ticketType: 'Bug',
    }

    it('rejects a requirementRef over the ERPNext limit with a readable 400', () => {
      const { ctrl, calls } = make()
      expect(() => ctrl.create({ ...TICKET, requirementRef: 'R'.repeat(141) }, BEARER)).toThrow(
        /requirementRef is too long: 141 characters as stored, at most 140/,
      )
      expect(calls).toEqual([])
    })

    // ERPNext holds the escaped form, so a `<` counts as the four characters `&lt;`.
    it('measures the length as stored, escapes included', () => {
      const { ctrl, calls } = make()
      expect(() =>
        ctrl.create({ ...TICKET, requirementRef: 'R'.repeat(137) + '<' }, BEARER),
      ).toThrow(/requirementRef is too long: 141 characters as stored/)
      expect(calls).toEqual([])
    })

    it('accepts one at the limit', async () => {
      const { ctrl, calls } = make()
      await ctrl.create({ ...TICKET, requirementRef: 'R'.repeat(140) }, BEARER)
      expect(calls).toContain('create:wang:DE→CN')
    })
  })

  describe('update ticket', () => {
    it('updates with a valid patch', async () => {
      const { ctrl, calls } = make()
      await ctrl.update('ISS-7', { id: 'ignored', patch: { description: 'new text' } }, BEARER)
      expect(calls).toContain('update:wang:ISS-7:{"description":"new text"}')
    })

    it('rejects a flat body missing the `patch` wrapper instead of silently degrading to a no-op read', async () => {
      const { ctrl, calls } = make()
      expect(() => ctrl.update('ISS-7', { description: 'new text' } as never, BEARER)).toThrow(
        BadRequestException,
      )
      expect(calls).toEqual([])
    })

    it('rejects a null or non-object patch the same way', async () => {
      const { ctrl } = make()
      expect(() => ctrl.update('ISS-7', { id: 'ISS-7', patch: null } as never, BEARER)).toThrow(
        BadRequestException,
      )
      expect(() => ctrl.update('ISS-7', { id: 'ISS-7', patch: 'x' } as never, BEARER)).toThrow(
        BadRequestException,
      )
    })

    it('rejects an unrecognized direction inside the patch', async () => {
      const { ctrl, calls } = make()
      expect(() =>
        ctrl.update('ISS-7', { id: 'ISS-7', patch: { direction: 'CN->DE' } } as never, BEARER),
      ).toThrow(BadRequestException)
      expect(calls).toEqual([])
    })
  })

  it('resolves the ERPNext identity with the resolved principal', async () => {
    const { ctrl, calls } = make()
    const body = await ctrl.whoami(BEARER)
    expect(calls).toContain('whoami:wang')
    // An object, not a bare string — see the handler's comment and relay-whoami.e2e.spec.ts.
    expect(body).toEqual({ email: 'wang@de.example.com' })
  })

  // Replying with files. Same multipart shape as creating a ticket with them, for the same reason: a
  // browser cannot put bytes and JSON in one body any other way.
  describe('reply with attachments (multipart)', () => {
    const MESSAGE = JSON.stringify({
      side: 'CN',
      author: 'wang',
      source: 'user',
      lang: 'en',
      text: 'trace attached',
    })

    it('maps each multer file onto the service upload shape, with the id from the path', async () => {
      const { ctrl, calls } = make()

      const result = await ctrl.threadWithAttachments(
        'ISS-9',
        [upload('trace.log', 7, 'text/plain')],
        MESSAGE,
        BEARER,
      )

      expect(calls).toContain('postThread:wang:ISS-9:trace attached:trace.log/7')
      expect(result).toEqual({ ticket: { id: 'ISS-9' }, failedAttachments: [] })
    })

    it('accepts a reply with no files at all', async () => {
      const { ctrl, calls } = make()
      await ctrl.threadWithAttachments('ISS-9', undefined, MESSAGE, BEARER)
      expect(calls).toContain('postThread:wang:ISS-9:trace attached:')
    })

    // The text is the point of a reply — unlike the assignee field, a message that cannot be read is
    // not something to shrug off and post as empty.
    it('refuses a reply whose message field is missing or unreadable', () => {
      const { ctrl } = make()

      // Thrown while binding the request, before any promise exists — the same shape the clarify
      // guards above take.
      expect(() => ctrl.threadWithAttachments('ISS-9', [], undefined, BEARER)).toThrow(
        BadRequestException,
      )
      expect(() => ctrl.threadWithAttachments('ISS-9', [], '{not json', BEARER)).toThrow(
        BadRequestException,
      )
    })
  })

  describe('create with attachments (multipart)', () => {
    it('maps each multer file onto the service upload shape', async () => {
      const { ctrl, calls } = make()
      const result = await ctrl.createWithAttachments(
        [upload('shot.png', 12), upload('log.txt', 5, 'text/plain')],
        TICKET_JSON,
        undefined,
        BEARER,
      )
      expect(calls).toContain(
        'createWithAttachments:wang:Broken export:shot.png/12/12/image/png,log.txt/5/5/text/plain:',
      )
      expect(result).toEqual({
        ticket: { id: 'ISS-2' },
        failedAttachments: [],
        failedAssignees: [],
      })
    })

    it('accepts a submission with no files at all', async () => {
      const { ctrl, calls } = make()
      await ctrl.createWithAttachments(undefined, TICKET_JSON, undefined, BEARER)
      expect(calls).toContain('createWithAttachments:wang:Broken export::')
    })

    // Assignees ride as their own multipart text field rather than inside `ticket`: assignment is not
    // a column on the ticket, it is a separate ERPNext mechanism applied after the insert, and the
    // service signature keeps them apart for the same reason.
    it('passes the picked assignees through to the service', async () => {
      const { ctrl, calls } = make()

      await ctrl.createWithAttachments(
        [],
        TICKET_JSON,
        JSON.stringify(['wang@cn.example.com', 'becker@de.example.com']),
        BEARER,
      )

      expect(calls).toContain(
        'createWithAttachments:wang:Broken export::wang@cn.example.com|becker@de.example.com',
      )
    })

    // A picker that sent nothing, or a hand-made request with junk in the field, must not take the
    // ticket down with it — assignment is optional, so an unreadable list means "nobody".
    it('treats a missing or unparseable assignees field as nobody', async () => {
      const { ctrl, calls } = make()

      await ctrl.createWithAttachments([], TICKET_JSON, '{not json', BEARER)
      await ctrl.createWithAttachments(
        [],
        TICKET_JSON,
        JSON.stringify('wang@cn.example.com'),
        BEARER,
      )

      expect(attachCalls(calls)).toEqual([
        'createWithAttachments:wang:Broken export::',
        'createWithAttachments:wang:Broken export::',
      ])
    })

    it('refuses a blocked file type without creating the ticket', () => {
      const { ctrl, calls } = make()
      expect(() =>
        ctrl.createWithAttachments([upload('payload.exe', 10)], TICKET_JSON, undefined, BEARER),
      ).toThrow(BadRequestException)
      expect(attachCalls(calls)).toEqual([])
    })

    it('refuses an oversized file without creating the ticket', () => {
      const { ctrl, calls } = make()
      // Report the over-limit size without allocating the bytes: the size is what the rule reads.
      const tooBig = { ...upload('huge.png', 1), size: MAX_FILE_BYTES + 1 }
      expect(() => ctrl.createWithAttachments([tooBig], TICKET_JSON, undefined, BEARER)).toThrow(
        BadRequestException,
      )
      expect(attachCalls(calls)).toEqual([])
    })

    it('refuses more files than the per-ticket limit without creating the ticket', () => {
      const { ctrl, calls } = make()
      const files = Array.from({ length: MAX_FILES + 1 }, (_, i) => upload(`f${i}.png`, 1))
      expect(() => ctrl.createWithAttachments(files, TICKET_JSON, undefined, BEARER)).toThrow(
        BadRequestException,
      )
      expect(attachCalls(calls)).toEqual([])
    })

    it('reports every rejected file, not just the first', () => {
      const { ctrl } = make()
      try {
        void ctrl.createWithAttachments(
          [upload('a.exe', 1), upload('b.sh', 1)],
          TICKET_JSON,
          undefined,
          BEARER,
        )
        throw new Error('expected a BadRequestException')
      } catch (err) {
        const body = (err as BadRequestException).getResponse() as { problems?: unknown[] }
        expect(body.problems).toHaveLength(2)
      }
    })

    it('refuses a malformed or missing ticket payload', () => {
      const { ctrl, calls } = make()
      expect(() => ctrl.createWithAttachments([], '{not json', undefined, BEARER)).toThrow(
        BadRequestException,
      )
      expect(() => ctrl.createWithAttachments([], undefined, undefined, BEARER)).toThrow(
        BadRequestException,
      )
      expect(attachCalls(calls)).toEqual([])
    })

    it('rejects an unauthenticated multipart create', () => {
      const { ctrl, calls } = make()
      expect(() =>
        ctrl.createWithAttachments([upload('shot.png', 1)], TICKET_JSON, undefined, undefined),
      ).toThrow(UnauthorizedException)
      expect(attachCalls(calls)).toEqual([])
    })
  })

  describe('agent search', () => {
    it('searches with the resolved principal and passes the query through', async () => {
      const { ctrl, calls } = make()

      const agents = await ctrl.agents('wa', BEARER)

      expect(calls).toContain('searchAgents:wang:wa')
      expect(agents).toEqual([{ value: 'wang@cn.example.com', label: 'Wang Wei' }])
    })

    // Opening the picker before typing asks for the first page rather than nothing — the same thing
    // Helpdesk's own agent dropdown does.
    it('treats a missing query as an empty search', async () => {
      const { ctrl, calls } = make()
      await ctrl.agents(undefined, BEARER)
      expect(calls).toContain('searchAgents:wang:')
    })

    it('rejects an unauthenticated search', () => {
      const { ctrl, calls } = make()
      expect(() => ctrl.agents('wa', undefined)).toThrow(UnauthorizedException)
      expect(calls).toEqual([])
    })
  })

  describe('repository picker', () => {
    it('passes the query through to the GitLab project search', async () => {
      const { ctrl, calls } = make()

      const result = await ctrl.repos('work', BEARER)

      expect(calls).toContain('searchRepos:work')
      expect(result).toEqual({
        configured: true,
        projects: [{ path: 'workbench-demo/ai-workbench', name: 'Workbench / AI Workbench' }],
      })
    })

    // Opening the picker before typing asks for the first page, exactly like the agent picker.
    it('treats a missing query as an empty search', async () => {
      const { ctrl, calls } = make()
      await ctrl.repos(undefined, BEARER)
      expect(calls).toContain('searchRepos:')
    })

    // The list of a company's projects is not public. Same gate as every other route here, and it
    // has to be checked BEFORE the upstream call — a rejected caller must cost nothing.
    it('rejects an unauthenticated search', () => {
      const { ctrl, calls } = make()
      expect(() => ctrl.repos('work', undefined)).toThrow(UnauthorizedException)
      expect(calls).toEqual([])
    })
  })

  // The create dialog's project picker (design record 2026-11-04, §5.1).
  describe('project picker', () => {
    it('serves the workbench projects that take tickets', async () => {
      const { ctrl, calls } = make()
      await expect(ctrl.projects(BEARER)).resolves.toMatchObject([{ key: 'WEB' }])
      expect(calls).toContain('ticketProjects')
    })

    it('rejects an unauthenticated read before reading anything', () => {
      const { ctrl, calls } = make()
      expect(() => ctrl.projects(undefined)).toThrow(UnauthorizedException)
      expect(calls).toEqual([])
    })
  })

  describe('attachment download', () => {
    it('streams the file for the resolved principal, scoped to the ticket', async () => {
      const { ctrl, calls } = make()

      const streamed = await ctrl.attachment('HD-7', 'f1', BEARER)

      expect(calls).toContain('readAttachment:wang:HD-7:f1')
      const headers = streamed.getHeaders()
      expect(headers.type).toBe('image/png')
      expect(headers.length).toBe(3)
    })

    // Never `inline`: an attachment is arbitrary bytes uploaded by another team, and serving one
    // inline from our own origin would let an HTML or SVG upload execute on it.
    it('always answers as a download, never inline', async () => {
      const { ctrl } = make()

      const streamed = await ctrl.attachment('HD-7', 'f1', BEARER)

      expect(streamed.getHeaders().disposition).toMatch(/^attachment;/)
      expect(streamed.getHeaders().disposition).not.toContain('inline')
    })

    // The name is ERPNext data, so it reaches a response header as untrusted text. Two things make it
    // safe, and only these two: no CR/LF survives (so the header cannot be split and a header of the
    // uploader's choosing appended), and no bare quote survives (so the value cannot escape the quoted
    // filename). Whatever else the name says stays inert text inside that quoted value.
    it('neutralizes a file name that would break out of the header', async () => {
      const { ctrl } = make('evil".png\r\nX-Injected: yes')

      // Nest 11 types the header as `string | string[] | undefined`; anything but the one string
      // this controller sets fails the assertions below once stringified.
      const disposition = String(
        (await ctrl.attachment('HD-7', 'f1', BEARER)).getHeaders().disposition,
      )

      expect(disposition).not.toMatch(/[\r\n]/)
      // Exactly one quoted run: the filename parameter's own. A surviving quote would produce more.
      expect(disposition.match(/"/g)).toHaveLength(2)
      expect(disposition).toMatch(/^attachment; filename="[^"]*"; filename\*=UTF-8''\S*$/)
    })

    it('keeps a non-ASCII file name readable via the encoded parameter', async () => {
      const { ctrl } = make('στιγμιότυπο.png')

      const disposition = (await ctrl.attachment('HD-7', 'f1', BEARER)).getHeaders().disposition

      expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent('στιγμιότυπο.png')}`)
    })

    // `encodeURIComponent` leaves `'()*` unescaped; `'` is the delimiter of the `UTF-8''` form.
    it('percent-encodes the characters encodeURIComponent leaves alone in filename*', async () => {
      const { ctrl } = make("it's (final)*.png")

      const disposition = String(
        (await ctrl.attachment('HD-7', 'f1', BEARER)).getHeaders().disposition,
      )

      expect(disposition).toContain("filename*=UTF-8''it%27s%20%28final%29%2A.png")
    })

    it('rejects an unauthenticated download', () => {
      const { ctrl, calls } = make()
      expect(() => ctrl.attachment('HD-7', 'f1', undefined)).toThrow(UnauthorizedException)
      expect(calls.filter((c) => c.startsWith('readAttachment:'))).toEqual([])
    })
  })
})

// The draft route carries no ticket id: the create dialog uses it before a ticket exists, and it
// changes nothing about one in either case.
describe('RelayController draft translation', () => {
  it('renders every draft field in the language asked for', async () => {
    const { ctrl, calls } = make()

    const out = await ctrl.translateDraft(
      { texts: { title: '登录失败', description: '偶尔出现' }, lang: 'de' },
      'Bearer demo-wang',
    )

    expect(calls).toContain('translateDraft:wang:de:title,description')
    expect(out).toEqual({ title: 'de:登录失败', description: 'de:偶尔出现' })
  })

  it('rejects an unauthenticated draft translation', () => {
    const { ctrl } = make()
    expect(() => ctrl.translateDraft({ texts: { title: 'x' }, lang: 'en' })).toThrow(
      UnauthorizedException,
    )
  })
})

describe('RelayController digest', () => {
  it('digests the ticket named in the path, in the language asked for', async () => {
    const { ctrl, calls } = make()

    const d = await ctrl.digest('ISS-7', { lang: 'zh' }, 'Bearer demo-wang')

    expect(calls).toContain('digestTicket:wang:ISS-7:zh')
    expect(d).toEqual({ headline: 'h', todos: ['t'] })
  })

  // A reader who never picked a language is reading the app's default, and that is what the digest
  // should come back in — not a refusal.
  it('falls back to English when the body names no language', async () => {
    const { ctrl, calls } = make()

    await ctrl.digest('ISS-7', {}, 'Bearer demo-wang')

    expect(calls).toContain('digestTicket:wang:ISS-7:en')
  })

  it('rejects an unauthenticated digest', () => {
    const { ctrl } = make()
    expect(() => ctrl.digest('ISS-7', { lang: 'en' })).toThrow(UnauthorizedException)
  })
})

// Jira as a second source: `source` picks it on the reads that carry no ticket id.
describe('RelayController ticket source', () => {
  it('rejects an unknown source with a 400 instead of reaching the service', async () => {
    const { ctrl, calls } = make()
    expect(() => ctrl.list(BEARER, { source: 'foo' })).toThrow(BadRequestException)
    expect(() => ctrl.statuses(BEARER, 'foo')).toThrow(BadRequestException)
    expect(() => ctrl.ticketTypes(BEARER, 'foo')).toThrow(BadRequestException)
    expect(() => ctrl.agents('a', BEARER, 'foo')).toThrow(BadRequestException)
    await expect(ctrl.whoami(BEARER, 'foo')).rejects.toThrow(BadRequestException)
    expect(() => ctrl.create({ ...JSON.parse(TICKET_JSON), source: 'foo' }, BEARER)).toThrow(
      BadRequestException,
    )
    expect(calls).toEqual([])
  })

  it('passes the parsed source through, ERPNext when absent', async () => {
    const { ctrl, svc } = make()
    const list = jest.spyOn(svc, 'list')
    const statuses = jest.spyOn(svc, 'listStatusOptions')
    const types = jest.spyOn(svc, 'listTicketTypeOptions')
    const agents = jest.spyOn(svc, 'searchAgents')
    const who = jest.spyOn(svc, 'whoAmI')
    await ctrl.list(BEARER, { source: 'jira' })
    await ctrl.list(BEARER)
    await ctrl.statuses(BEARER, 'jira')
    await ctrl.ticketTypes(BEARER)
    await ctrl.agents('a', BEARER, 'jira')
    await ctrl.whoami(BEARER, 'jira')
    // The fake's own signatures omit the source, so read the recorded arguments untyped.
    const arg = (spy: { mock: { calls: unknown[] } }, call: number, i: number) =>
      (spy.mock.calls[call] as unknown[])[i]
    expect((arg(list, 0, 1) as { source: string }).source).toBe('jira')
    expect((arg(list, 1, 1) as { source: string }).source).toBe('erpnext')
    expect(arg(statuses, 0, 1)).toBe('jira')
    expect(arg(types, 0, 1)).toBe('erpnext')
    expect(arg(agents, 0, 2)).toBe('jira')
    expect(arg(who, 0, 1)).toBe('jira')
  })

  // The internal source parses like the others; whether it is switched on is the service's call
  // (RelayService answers a 400 for source=internal while it is off).
  it('accepts source=internal on every entry point and passes it through', async () => {
    const { ctrl, svc } = make()
    const list = jest.spyOn(svc, 'list')
    const spies = [
      jest.spyOn(svc, 'listStatusOptions'),
      jest.spyOn(svc, 'listTicketTypeOptions'),
      jest.spyOn(svc, 'whoAmI'),
    ]
    const agents = jest.spyOn(svc, 'searchAgents')
    const create = jest.spyOn(svc, 'create')
    await ctrl.list(BEARER, { source: 'internal' })
    await ctrl.statuses(BEARER, 'internal')
    await ctrl.ticketTypes(BEARER, 'internal')
    await ctrl.whoami(BEARER, 'internal')
    await ctrl.agents('a', BEARER, 'internal')
    await ctrl.create({ ...JSON.parse(TICKET_JSON), source: 'internal' }, BEARER)
    const arg = (spy: { mock: { calls: unknown[] } }, i: number) =>
      (spy.mock.calls[0] as unknown[])[i]
    expect((arg(list, 1) as { source: string }).source).toBe('internal')
    for (const spy of spies) expect(arg(spy, 1)).toBe('internal')
    expect(arg(agents, 2)).toBe('internal')
    expect((arg(create, 1) as { source: string }).source).toBe('internal')
  })

  it('serves the configured sources', () => {
    const { ctrl } = make()
    expect(ctrl.sources(BEARER)).toEqual(['erpnext', 'jira'])
    expect(() => ctrl.sources(undefined)).toThrow(UnauthorizedException)
  })

  it('serves the sources whose tickets can carry a workbench project', () => {
    const { ctrl } = make()
    expect(ctrl.projectSources(BEARER)).toEqual(['erpnext'])
    expect(() => ctrl.projectSources(undefined)).toThrow(UnauthorizedException)
  })
})

// An agent principal may not change an internal ticket's fields, status or assignees through
// /api/relay (the rule the MCP relay connector already applies); it may still read and comment.
describe('RelayController agent writes on internal tickets', () => {
  const AGENT = 'Bearer demo-agent'
  const setup = () => make()

  it('refuses update, setStatus and setAssignees on an AIWB ticket with a 403', () => {
    const { ctrl, calls } = setup()
    expect(() => ctrl.update('AIWB-3', { id: 'AIWB-3', patch: { title: 'x' } }, AGENT)).toThrow(
      ForbiddenException,
    )
    expect(() => ctrl.setStatus('AIWB-3', { id: 'AIWB-3', status: 'Done' }, AGENT)).toThrow(
      /agent identity may not change internal ticket AIWB-3/,
    )
    expect(() => ctrl.setAssignees('AIWB-3', { id: 'AIWB-3', assignees: [] }, AGENT)).toThrow(
      ForbiddenException,
    )
    expect(calls.filter((c) => !c.startsWith('whoami'))).toEqual([])
  })

  it('lets a person make the same writes', async () => {
    const { ctrl, calls } = setup()
    await ctrl.setStatus('AIWB-3', { id: 'AIWB-3', status: 'Done' }, BEARER)
    await ctrl.setAssignees('AIWB-3', { id: 'AIWB-3', assignees: ['alice'] }, BEARER)
    expect(calls).toEqual(['setStatus:wang:AIWB-3:Done', 'setAssignees:wang:AIWB-3:alice'])
  })

  it('lets an agent comment on an AIWB ticket', async () => {
    const { ctrl, calls } = setup()
    await ctrl.thread('AIWB-3', { id: 'AIWB-3', text: 'note' } as never, AGENT)
    expect(calls).toContain('postThread:bot:AIWB-3:note:')
  })
})
