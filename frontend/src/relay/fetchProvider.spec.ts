import { describe, expect, it, vi } from 'vitest'
import type { CreateTicketInput } from './contract'
import { createFetchRelayService } from './fetchProvider'

const CREATE: CreateTicketInput = {
  title: { de: '', en: 'Export crashes', zh: '' },
  direction: 'DE→CN',
  ticketType: 'Bug',
}

describe('createFetchRelayService.whoAmI', () => {
  // The body is an object, not a bare string. This mock used to answer `text: async () => JSON.stringify('<email>'`),
  // which no server can actually produce: a bare string is not JSON, so the real `res.json()` threw
  // and the identity was dropped. The mock has to speak the shape the route really sends.
  it('GETs /api/relay/whoami and returns the resolved ERPNext identity', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/api/relay/whoami')
      expect(init?.method).toBeUndefined() // plain GET, no method override
      return {
        ok: true,
        text: async () => JSON.stringify({ email: 'alice@example.com' }),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)

    const svc = createFetchRelayService(() => 'tok')
    expect(await svc.whoAmI()).toBe('alice@example.com')
    vi.unstubAllGlobals()
  })

  it('rejects when the backend rejects (e.g. no ERPNext credential configured)', async () => {
    const fetchMock = vi.fn(
      async () => ({ ok: false, status: 400, statusText: 'Bad Request' }) as Response,
    )
    vi.stubGlobal('fetch', fetchMock)

    const svc = createFetchRelayService(() => 'tok')
    await expect(svc.whoAmI()).rejects.toThrow()
    vi.unstubAllGlobals()
  })
})

// The status dropdown's data source and its writer. The vocabulary comes from ERPNext rather than a
// hard-coded union, and a write names the target status directly — there is no action verb left.
describe('createFetchRelayService status', () => {
  it('GETs the ERPNext status vocabulary', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe('/api/relay/statuses')
      return {
        ok: true,
        text: async () => JSON.stringify([{ name: 'In Review', category: 'Open' }]),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)

    const svc = createFetchRelayService(() => 'tok')
    expect(await svc.listStatuses()).toEqual([{ name: 'In Review', category: 'Open' }])
    vi.unstubAllGlobals()
  })

  it('POSTs the target status to the ticket, with the id encoded', async () => {
    let seen: { url?: string; body?: unknown } = {}
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      seen = { url, body: JSON.parse(String(init?.body)) }
      return {
        ok: true,
        text: async () => JSON.stringify({ id: 'ISS 1', status: 'In Review' }),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)

    const svc = createFetchRelayService(() => 'tok')
    await svc.setStatus({ id: 'ISS 1', status: 'In Review' })
    expect(seen.url).toBe('/api/relay/tickets/ISS%201/status')
    expect(seen.body).toEqual({ id: 'ISS 1', status: 'In Review' })
    vi.unstubAllGlobals()
  })
})

// Assignment on an existing ticket. The whole intended roster goes over the wire, not a delta — the
// server owns the diff, because it is the side that already knows who is assigned.
describe('createFetchRelayService.setAssignees', () => {
  it('POSTs the whole roster to the ticket, with the id encoded', async () => {
    let seen: { url?: string; body?: unknown } = {}
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      seen = { url, body: JSON.parse(String(init?.body)) }
      return {
        ok: true,
        text: async () => JSON.stringify({ id: 'ISS 1', assignees: ['a@x.de'] }),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)

    const svc = createFetchRelayService(() => 'tok')
    await svc.setAssignees({ id: 'ISS 1', assignees: ['a@x.de'] })

    expect(seen.url).toBe('/api/relay/tickets/ISS%201/assignees')
    expect(seen.body).toEqual({ id: 'ISS 1', assignees: ['a@x.de'] })
    vi.unstubAllGlobals()
  })

  // Unassigning everybody is a real instruction and must reach the server, not be optimised away.
  it('sends an empty roster rather than skipping the call', async () => {
    const fetchMock = vi.fn(
      async () =>
        ({
          ok: true,
          text: async () => JSON.stringify({ id: 'ISS-1', assignees: [] }),
        }) as Response,
    )
    vi.stubGlobal('fetch', fetchMock)

    await createFetchRelayService(() => 'tok').setAssignees({ id: 'ISS-1', assignees: [] })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })
})

// The agent picker's data source. A plain authenticated GET — the interesting part is that the query
// is encoded, since a search term is user input and can contain anything.
describe('createFetchRelayService.searchAgents', () => {
  it('GETs the agents route with the query encoded and the bearer attached', async () => {
    let seen: { url?: string; init?: RequestInit } = {}
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      seen = { url, init }
      return {
        ok: true,
        text: async () =>
          JSON.stringify([
            {
              value: 'alice@example.com',
              description: 'Alice Example',
              label: 'alice@example.com',
            },
          ]),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)

    const agents = await createFetchRelayService(() => 'tok').searchAgents('wang wei')

    expect(agents).toEqual([
      { value: 'alice@example.com', description: 'Alice Example', label: 'alice@example.com' },
    ])
    expect(seen.url).toBe('/api/relay/agents?q=wang%20wei')
    expect((seen.init?.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    vi.unstubAllGlobals()
  })
})

describe('createFetchRelayService.createWithAttachments', () => {
  it('POSTs multipart with the ticket as a JSON field and one part per file', async () => {
    let seen: { url?: string; init?: RequestInit } = {}
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      seen = { url, init }
      return {
        ok: true,
        text: async () => JSON.stringify({ ticket: { id: 'HD-9' }, failedAttachments: [] }),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)

    const svc = createFetchRelayService(() => 'tok')
    const result = await svc.createWithAttachments(
      CREATE,
      [
        new File(['hello'], 'notes.txt', { type: 'text/plain' }),
        new File(['PNG'], 'shot.png', { type: 'image/png' }),
      ],
      [],
    )

    expect(result).toEqual({ ticket: { id: 'HD-9' }, failedAttachments: [] })
    expect(seen.url).toBe('/api/relay/tickets/with-attachments')
    expect(seen.init?.method).toBe('POST')
    const body = seen.init?.body as FormData
    expect(JSON.parse(String(body.get('ticket')))).toEqual(CREATE)
    expect((body.getAll('files') as File[]).map((f) => f.name)).toEqual(['notes.txt', 'shot.png'])
    vi.unstubAllGlobals()
  })

  // `fetch` writes the multipart Content-Type itself, including the boundary it generated. Setting the
  // header here — as the JSON calls do — would send a boundary-less value the backend cannot parse.
  it('lets fetch set the multipart Content-Type, and still sends the bearer', async () => {
    let seen: RequestInit | undefined
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      seen = init
      return {
        ok: true,
        text: async () => JSON.stringify({ ticket: {}, failedAttachments: [] }),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)

    await createFetchRelayService(() => 'tok').createWithAttachments(CREATE, [], [])

    const headers = seen?.headers as Record<string, string>
    expect(headers['Content-Type']).toBeUndefined()
    expect(headers.Authorization).toBe('Bearer tok')
    vi.unstubAllGlobals()
  })

  // Assignment is not a column on the ticket — it is applied after the insert — so the picked people
  // ride as their own multipart field rather than inside the ticket JSON.
  it('sends the picked assignees as their own JSON field', async () => {
    let seen: RequestInit | undefined
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      seen = init
      return {
        ok: true,
        text: async () =>
          JSON.stringify({ ticket: {}, failedAttachments: [], failedAssignees: [] }),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)

    await createFetchRelayService(() => 'tok').createWithAttachments(
      CREATE,
      [],
      ['alice@example.com', 'bob@example.com'],
    )

    const body = seen?.body as FormData
    expect(JSON.parse(String(body.get('assignees')))).toEqual([
      'alice@example.com',
      'bob@example.com',
    ])
    // The ticket payload stays exactly what a plain create sends.
    expect(JSON.parse(String(body.get('ticket')))).toEqual(CREATE)
    vi.unstubAllGlobals()
  })

  it('rejects when the backend refuses the upload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 400, statusText: 'Bad Request' }) as Response),
    )

    await expect(
      createFetchRelayService(() => 'tok').createWithAttachments(CREATE, [], []),
    ).rejects.toThrow()
    vi.unstubAllGlobals()
  })
})

describe('createFetchRelayService.downloadAttachment', () => {
  it('GETs the ticket-scoped proxy path with the bearer and returns the bytes', async () => {
    let seen: { url?: string; init?: RequestInit } = {}
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      seen = { url, init }
      return { ok: true, blob: async () => new Blob(['bytes']) } as Response
    })
    vi.stubGlobal('fetch', fetchMock)

    const blob = await createFetchRelayService(() => 'tok').downloadAttachment('HD-7', 'f1')

    expect(await blob.text()).toBe('bytes')
    expect(seen.url).toBe('/api/relay/tickets/HD-7/attachments/f1')
    expect((seen.init?.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    vi.unstubAllGlobals()
  })

  // A Frappe docname can contain characters that are not path-safe, so both segments are encoded.
  it('encodes ids that are not path-safe', async () => {
    let seenUrl = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        seenUrl = url
        return { ok: true, blob: async () => new Blob([]) } as Response
      }),
    )

    await createFetchRelayService(() => 'tok').downloadAttachment('HD/7', 'a b.png')

    expect(seenUrl).toBe('/api/relay/tickets/HD%2F7/attachments/a%20b.png')
    vi.unstubAllGlobals()
  })

  it('rejects when the file is not available', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 404, statusText: 'Not Found' }) as Response),
    )

    await expect(
      createFetchRelayService(() => 'tok').downloadAttachment('HD-7', 'nope'),
    ).rejects.toThrow()
    vi.unstubAllGlobals()
  })
})

describe('createFetchRelayService list', () => {
  it('sends only the paging options it was given', async () => {
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url)
        return { ok: true, text: async () => '[]' } as Response
      }),
    )
    const svc = createFetchRelayService(() => 'tok')
    await svc.list()
    await svc.list({ open: true, limit: 100 })
    expect(urls).toEqual(['/api/relay/tickets', '/api/relay/tickets?limit=100&open=true'])
    vi.unstubAllGlobals()
  })
})

describe('createFetchRelayService sources', () => {
  function stub(expected: string) {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe(expected)
      return { ok: true, text: async () => JSON.stringify(['erpnext', 'jira']) } as Response
    })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('GETs the configured sources', async () => {
    const fetchMock = stub('/api/relay/sources')
    expect(await createFetchRelayService(() => 'tok').listSources()).toEqual(['erpnext', 'jira'])
    expect(fetchMock).toHaveBeenCalledOnce()
    vi.unstubAllGlobals()
  })

  it('lists one source with ?source=', async () => {
    const fetchMock = stub('/api/relay/tickets?source=jira')
    await createFetchRelayService(() => 'tok').list({ source: 'jira' })
    expect(fetchMock).toHaveBeenCalledOnce()
    vi.unstubAllGlobals()
  })

  it('names the source on the vocabulary, agent and identity reads, and only when given', async () => {
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url)
        return { ok: true, text: async () => JSON.stringify({ email: 'a@b.c' }) } as Response
      }),
    )
    const svc = createFetchRelayService(() => 'tok')
    await svc.listStatuses('jira')
    await svc.listTicketTypes('jira')
    await svc.searchAgents('ann', 'jira')
    await svc.whoAmI('jira')
    await svc.listStatuses()
    expect(urls).toEqual([
      '/api/relay/statuses?source=jira',
      '/api/relay/ticket-types?source=jira',
      '/api/relay/agents?q=ann&source=jira',
      '/api/relay/whoami?source=jira',
      '/api/relay/statuses',
    ])
    vi.unstubAllGlobals()
  })
})

// Where a ticket opens in its own tracker. The route answers `{ url }`, unwrapped here like whoAmI.
describe('createFetchRelayService.ticketLink', () => {
  it('GETs the link route with the id encoded and returns the url', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe('/api/relay/tickets/A%2FB-1/link')
      return {
        ok: true,
        text: async () => JSON.stringify({ url: 'https://erp.example.com/app/hd-ticket/A%2FB-1' }),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)

    const svc = createFetchRelayService(() => 'tok')
    expect(await svc.ticketLink('A/B-1')).toBe('https://erp.example.com/app/hd-ticket/A%2FB-1')
    vi.unstubAllGlobals()
  })

  it('passes a null link through', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => ({ ok: true, text: async () => JSON.stringify({ url: null }) }) as Response,
      ),
    )
    const svc = createFetchRelayService(() => 'tok')
    expect(await svc.ticketLink('AIWB-1')).toBeNull()
    vi.unstubAllGlobals()
  })
})
