import { RelayService } from './relay.service'
import { AuditStore } from '../core/audit/audit.store'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import type { FrappeDoc, ListDocsOptions } from '../core/connectors/frappe'

const id: Identity = { username: 'sweep', role: 'Admin' }

function make() {
  const calls: Array<{ dt: string; fields?: string[]; options?: ListDocsOptions }> = []
  let tickets: FrappeDoc[] = [
    { name: 'T-1', status: 'Open', modified: '2026-10-10 10:00:00.000000' },
    { name: 'T-2', status: 'Open', modified: '2026-10-10 10:05:00.000000' },
  ]
  let names = ['T-1', 'T-2']
  let failNames = false
  let gate: Promise<void> | null = null
  const client = {
    listDocs: async (dt: string, _f?: unknown, fields?: string[], options?: ListDocsOptions) => {
      calls.push({ dt, fields, options })
      if (dt === 'HD Ticket' && fields?.length === 1 && fields[0] === 'name') {
        if (failNames) throw new Error('names down')
        return names.map((name) => ({ name }))
      }
      if (gate && dt === 'HD Ticket') await gate
      return dt === 'HD Ticket' ? tickets : []
    },
  }
  const svc = new RelayService(
    { forIdentity: async () => client } as never,
    new GovernanceService(new AuditStore()),
    { cached: async () => new Map() } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  )
  return {
    svc,
    calls,
    setTickets: (t: FrappeDoc[]) => (tickets = t),
    setNames: (n: string[]) => (names = n),
    setFailNames: (f: boolean) => (failNames = f),
    setGate: (g: Promise<void> | null) => {
      gate = g
    },
  }
}

describe('RelayService.listStatuses incremental read', () => {
  afterEach(() => jest.useRealTimers())

  it('reads fully first, then with a modified filter, merging into the snapshot', async () => {
    const { svc, calls, setTickets } = make()
    expect((await svc.listStatuses(id)).map((r) => r.id)).toEqual(['T-1', 'T-2'])
    expect(calls[0].options).toBeUndefined()

    setTickets([{ name: 'T-2', status: 'Closed', modified: '2026-10-10 10:09:00.000000' }])
    const rows = await svc.listStatuses(id)
    // Watermark 10:05 minus the 2 minute overlap.
    expect(calls[1].options?.extraFilters).toEqual([['modified', '>=', '2026-10-10 10:03:00.000']])
    expect(rows.map((r) => [r.id, r.status])).toEqual([
      ['T-1', 'Open'],
      ['T-2', 'Cancelled'],
    ])
  })

  it('drops a ticket missing from the names read on the next pass', async () => {
    const { svc, setTickets, setNames } = make()
    await svc.listStatuses(id)
    setTickets([])
    setNames(['T-2'])
    expect((await svc.listStatuses(id)).map((r) => r.id)).toEqual(['T-2'])
  })

  it('a failed names read changes neither snapshot nor watermark', async () => {
    const { svc, calls, setTickets, setFailNames } = make()
    await svc.listStatuses(id)
    setTickets([{ name: 'T-3', status: 'Open', modified: '2026-10-10 11:00:00.000000' }])
    setFailNames(true)
    await expect(svc.listStatuses(id)).rejects.toThrow('names down')
    setFailNames(false)
    const rows = await svc.listStatuses(id)
    expect(rows.map((r) => r.id)).toEqual(['T-1', 'T-2', 'T-3'])
    const filters = calls.filter((c) => c.options?.extraFilters).map((c) => c.options?.extraFilters)
    expect(filters[1]).toEqual(filters[0])
  })

  it('does a full reconcile again after an hour', async () => {
    jest.useFakeTimers({ now: new Date('2026-10-10T10:00:00Z') })
    const { svc, calls } = make()
    await svc.listStatuses(id)
    await svc.listStatuses(id)
    expect(calls[1].options?.extraFilters).toHaveLength(1)
    jest.setSystemTime(new Date('2026-10-10T11:00:01Z'))
    await svc.listStatuses(id)
    expect(calls[2].options).toBeUndefined()
  })
})

describe('RelayService.list paging and cache', () => {
  afterEach(() => jest.useRealTimers())

  it('pages, filters open, and a hit within the TTL makes no ERPNext call', async () => {
    jest.useFakeTimers({ now: new Date('2026-10-10T10:00:00Z') })
    const { svc, calls } = make()
    await svc.list(id, { limit: 10, offset: 20, open: true })
    const ticketRead = calls.find((c) => c.dt === 'HD Ticket')
    expect(ticketRead?.fields).toContain('subject')
    expect(ticketRead?.options).toMatchObject({
      limit: 10,
      start: 20,
      orderBy: 'modified desc, name desc',
      extraFilters: [['status', 'not in', ['Done', 'Cancelled', 'Resolved', 'Closed']]],
    })
    const n = calls.length
    await svc.list(id, { limit: 10, offset: 20, open: true })
    expect(calls).toHaveLength(n)
    jest.setSystemTime(new Date('2026-10-10T10:00:21Z'))
    await svc.list(id, { limit: 10, offset: 20, open: true })
    expect(calls.length).toBeGreaterThan(n)
  })

  it('a write during an in-flight list() leaves the cache empty', async () => {
    const { svc, calls, setGate } = make()
    let open!: () => void
    setGate(new Promise<void>((res) => (open = res)))
    const inflight = svc.list(id)
    await new Promise((res) => setImmediate(res))
    await (
      svc as never as { governWrite: (r: unknown, f: () => Promise<void>) => Promise<void> }
    ).governWrite({ identity: id, action: 'relay.ticket.update' }, async () => undefined)
    open()
    await inflight
    setGate(null)
    const n = calls.length
    await svc.list(id)
    expect(calls.length).toBeGreaterThan(n)
  })
})
