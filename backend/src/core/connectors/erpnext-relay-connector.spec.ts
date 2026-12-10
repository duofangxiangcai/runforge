import { BadRequestException, ForbiddenException, Logger } from '@nestjs/common'
import type { RelayTicket } from '../../relay/relay-contract'
import type { CallContext } from '../registry/spi'
import {
  ERPNEXT_RELAY_DESCRIPTOR,
  ErpNextRelayConnector,
  type RelayGateway,
} from './erpnext-relay-connector'

const t = (o: Partial<RelayTicket>): RelayTicket => ({
  id: '7',
  source: 'erpnext',
  title: { de: 's', en: 's', zh: 's' },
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

const relay = () => ({
  get: jest.fn(async (_i: unknown, id: string) => t({ id })),
  sources: jest.fn((): string[] => ['erpnext']),
  list: jest.fn(async (..._a: unknown[]) => [t({ id: '1' }), t({ id: '2', status: 'In Dev' })]),
  update: jest.fn(async (_i: unknown, input: { id: string }) => t({ id: input.id })),
  setStatus: jest.fn(async (_i: unknown, input: { id: string; status: string }) =>
    t({ id: input.id, status: input.status as RelayTicket['status'] }),
  ),
  postThread: jest.fn(async (_i: unknown, input: { id: string }) => ({
    ticket: t({ id: input.id }),
    failedAttachments: [],
  })),
})
const wang: CallContext = { identity: { username: 'wang', role: 'CN Developer', side: 'CN' } }
const agent: CallContext = {
  identity: { username: 'wang', role: 'CN Developer', side: 'CN', via: 'agent' },
  runId: 'run-9',
}
const build = (gw = relay()) => ({
  gw,
  c: new ErpNextRelayConnector(ERPNEXT_RELAY_DESCRIPTOR, gw as unknown as RelayGateway),
})

describe('ErpNextRelayConnector on HD Ticket', () => {
  it('rejects a non-native descriptor', () => {
    expect(
      () =>
        new ErpNextRelayConnector(
          { ...ERPNEXT_RELAY_DESCRIPTOR, mode: 'federated' },
          relay() as unknown as RelayGateway,
        ),
    ).toThrow(/native/)
  })

  it('exposes exactly the descriptor capabilities and no create', () => {
    const names = build()
      .c.tools()
      .map((x) => x.name)
      .sort()
    expect(names).toEqual([...ERPNEXT_RELAY_DESCRIPTOR.capabilities].sort())
    expect(names).not.toContain('erpnext.relay.create')
  })

  it('reads as the calling identity', async () => {
    const { gw, c } = build()
    const r = await c.invoke('erpnext.relay.read', { id: '7' }, wang)
    expect((r.data as RelayTicket).id).toBe('7')
    expect(gw.get).toHaveBeenCalledWith(wang.identity, '7')
  })

  it('refuses a blank or path-like id', async () => {
    const { gw, c } = build()
    for (const id of ['', '  ', '../x', 'a b', undefined]) {
      await expect(c.invoke('erpnext.relay.read', { id }, wang)).rejects.toBeInstanceOf(
        BadRequestException,
      )
    }
    expect(gw.get).not.toHaveBeenCalled()
  })

  it('searches with the filter applied to the scanned rows', async () => {
    const { c } = build()
    const r = await c.invoke('erpnext.relay.search', { status: 'In Dev' }, wang)
    expect((r.data as RelayTicket[]).map((x) => x.id)).toEqual(['2'])
  })

  // Every configured source by default; one source when the caller names it.
  describe('search across sources', () => {
    const multi = () => {
      const gw = relay()
      gw.sources.mockReturnValue(['erpnext', 'jira', 'internal'])
      gw.list.mockImplementation(async (_i: unknown, q: unknown) => {
        const source = (q as { source: string }).source
        // ERPNext's 10:00 is Europe/Berlin summer time, so 08:00 UTC: older than Jira's 09:00 UTC
        // although it is the larger string (L-0208).
        if (source === 'jira') {
          return [
            t({
              id: 'WB-1',
              source: 'jira',
              modified: '2026-10-21 09:00:00.000',
              modifiedUtc: '2026-10-21T09:00:00.000Z',
            }),
          ]
        }
        if (source === 'internal') {
          return [
            t({
              id: 'AIWB-1',
              source: 'internal',
              modified: '2026-10-21 11:00:00.000',
              modifiedUtc: '2026-10-21T11:00:00.000Z',
            }),
          ]
        }
        return [
          t({ id: '7', modified: '2026-10-21 10:00:00', modifiedUtc: '2026-10-21T08:00:00.000Z' }),
        ]
      })
      return gw
    }

    it('searches every configured source, newest first, when no source is named', async () => {
      const gw = multi()
      const r = await build(gw).c.invoke('erpnext.relay.search', { open: true }, wang)
      expect((r.data as RelayTicket[]).map((x) => x.id)).toEqual(['AIWB-1', 'WB-1', '7'])
      expect(gw.list.mock.calls.map((c) => c[1])).toEqual([
        { limit: 200, open: true, source: 'erpnext' },
        { limit: 200, open: true, source: 'jira' },
        { limit: 200, open: true, source: 'internal' },
      ])
    })

    it('searches only the named source', async () => {
      const gw = multi()
      const r = await build(gw).c.invoke('erpnext.relay.search', { source: 'jira' }, wang)
      expect((r.data as RelayTicket[]).map((x) => x.id)).toEqual(['WB-1'])
      expect(gw.list).toHaveBeenCalledTimes(1)
    })

    it('refuses an unknown source as a malformed call', async () => {
      const gw = multi()
      await expect(
        build(gw).c.invoke('erpnext.relay.search', { source: 'gitlab' }, wang),
      ).rejects.toBeInstanceOf(BadRequestException)
      expect(gw.list).not.toHaveBeenCalled()
    })

    it('leaves out a failing source, and fails only when every source fails', async () => {
      const gw = multi()
      const list = gw.list.getMockImplementation()!
      gw.list.mockImplementation(async (i: unknown, q: unknown) => {
        if ((q as { source: string }).source === 'jira') throw new Error('Jira unreachable')
        return list(i, q)
      })
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const r = await build(gw).c.invoke('erpnext.relay.search', {}, wang)
      expect((r.data as RelayTicket[]).map((x) => x.id)).toEqual(['AIWB-1', '7'])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toMatch(/jira.*Jira unreachable/)
      warn.mockRestore()
      gw.list.mockRejectedValue(new Error('all down'))
      await expect(build(gw).c.invoke('erpnext.relay.search', {}, wang)).rejects.toThrow('all down')
    })
  })

  it('advances one step and refuses a skip without writing', async () => {
    const { gw, c } = build()
    await c.invoke('erpnext.relay.advance', { id: '7', to: 'Accepted' }, wang)
    expect(gw.setStatus).toHaveBeenCalledWith(wang.identity, { id: '7', status: 'Accepted' })
    gw.setStatus.mockClear()
    await expect(c.invoke('erpnext.relay.advance', { id: '7', to: 'Done' }, wang)).rejects.toThrow(
      /Illegal relay transition/,
    )
    expect(gw.setStatus).not.toHaveBeenCalled()
  })

  it('refuses an unknown or missing advance target as a malformed call, before any read', async () => {
    const { gw, c } = build()
    for (const to of ['Bogus', 'done', '', undefined, 3]) {
      await expect(c.invoke('erpnext.relay.advance', { id: '7', to }, wang)).rejects.toThrow(
        /Unknown relay status|"to" is required/,
      )
    }
    expect(gw.get).not.toHaveBeenCalled()
    expect(gw.setStatus).not.toHaveBeenCalled()
  })

  it('refuses advance and update for an agent identity, before any read or write', async () => {
    const { gw, c } = build()
    await expect(
      c.invoke('erpnext.relay.advance', { id: '7', to: 'Accepted' }, agent),
    ).rejects.toBeInstanceOf(ForbiddenException)
    await expect(
      c.invoke('erpnext.relay.update', { id: '7', title: 'x' }, agent),
    ).rejects.toBeInstanceOf(ForbiddenException)
    const role: CallContext = { identity: { username: 'bot', role: 'Agent' } }
    await expect(
      c.invoke('erpnext.relay.advance', { id: '7', to: 'Accepted' }, role),
    ).rejects.toBeInstanceOf(ForbiddenException)
    expect(gw.get).not.toHaveBeenCalled()
    expect(gw.setStatus).not.toHaveBeenCalled()
    expect(gw.update).not.toHaveBeenCalled()
  })

  it('update ignores status and refuses an empty patch', async () => {
    const { gw, c } = build()
    await expect(
      c.invoke('erpnext.relay.update', { id: '7', status: 'Done' }, wang),
    ).rejects.toBeInstanceOf(BadRequestException)
    await c.invoke(
      'erpnext.relay.update',
      { id: '7', title: 'New', status: 'Done', modified: 'x' },
      wang,
    )
    expect(gw.update).toHaveBeenCalledWith(wang.identity, { id: '7', patch: { title: 'New' } })
    await expect(
      c.invoke('erpnext.relay.update', { id: '7', direction: 'sideways' }, wang),
    ).rejects.toBeInstanceOf(BadRequestException)
  })

  it('posts as the authenticated identity, never as input.by, and marks agent comments', async () => {
    const { gw, c } = build()
    await c.invoke('erpnext.thread.post', { id: '7', text: 'hello', by: 'mueller' }, wang)
    expect(gw.postThread).toHaveBeenLastCalledWith(wang.identity, {
      id: '7',
      side: 'CN',
      author: 'wang',
      source: 'user',
      lang: 'en',
      text: 'hello',
    })
    await c.invoke('erpnext.thread.post', { id: '7', text: 'draft' }, agent)
    expect(gw.postThread).toHaveBeenLastCalledWith(agent.identity, {
      id: '7',
      side: 'CN',
      author: 'wang',
      source: 'agent',
      lang: 'en',
      text: '[agent run run-9] draft',
    })
  })

  it('rejects a tool it does not expose', async () => {
    await expect(build().c.invoke('erpnext.relay.delete', { id: '7' }, wang)).rejects.toThrow(
      /not exposed/,
    )
  })
})
