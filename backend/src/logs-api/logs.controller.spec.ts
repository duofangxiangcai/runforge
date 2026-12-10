import {
  BadGatewayException,
  ForbiddenException,
  GatewayTimeoutException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common'
import type { AuthAccountStore } from '../core/governance/auth-account.store'
import type { AuthService } from '../core/governance/auth.service'
import { encodeCursor, toNs } from './log-time'
import { userRef } from '../core/logging/user-ref'
import { LogsController } from './logs.controller'
import { VictoriaLogsTimeoutError, type VictoriaLogsClient } from './victorialogs.client'

const range = { from: '2026-10-01T00:00:00.000Z', to: '2026-10-02T00:00:00.000Z' }

function setup(role = 'Admin', on = true, rows: Record<string, unknown>[] = []) {
  const client = {
    query: jest.fn(async () => rows),
    hits: jest.fn(async (_q: string, _from: string, _to: string, _step: string) => [
      { time: 't', count: 1 },
    ]),
  }
  const auth = {
    authenticate: () => ({ username: 'x', role, side: 'DE' }),
  } as unknown as AuthService
  const accounts = {
    listAccounts: async () => [{ username: 'alice', name: 'Alice' }],
  } as unknown as AuthAccountStore
  const ctl = new LogsController(
    auth,
    accounts,
    on ? (client as unknown as VictoriaLogsClient) : null,
  )
  return { ctl, client }
}

describe('LogsController', () => {
  it('switch off: status says so, the rest is 404', async () => {
    const { ctl } = setup('Admin', false)
    expect(ctl.status('Bearer t')).toEqual({ enabled: false })
    await expect(ctl.query(range, 'Bearer t')).rejects.toBeInstanceOf(NotFoundException)
    await expect(ctl.hits(range, 'Bearer t')).rejects.toBeInstanceOf(NotFoundException)
    await expect(ctl.users('Bearer t')).rejects.toBeInstanceOf(NotFoundException)
  })

  it('status answers any signed-in user when on', () => {
    expect(setup('Member').ctl.status('Bearer t')).toEqual({ enabled: true })
  })

  it('non-admin gets 403', async () => {
    const { ctl } = setup('Member')
    await expect(ctl.query(range, 'Bearer t')).rejects.toBeInstanceOf(ForbiddenException)
    await expect(ctl.hits(range, 'Bearer t')).rejects.toBeInstanceOf(ForbiddenException)
    await expect(ctl.users('Bearer t')).rejects.toBeInstanceOf(ForbiddenException)
  })

  it('maps username to its ref and resolves refs in the lines', async () => {
    const { ctl, client } = setup('Admin', true, [
      { _time: '2026-10-01T10:00:00Z', _msg: 'hi', level: 'info', userRef: userRef('alice') },
      { _time: '2026-10-01T09:00:00Z', _msg: 'yo', level: 'warn', userRef: 'deadbeef' },
    ])
    const res = await ctl.query({ ...range, username: 'alice', levels: 'warn,error' }, 'Bearer t')
    const q = (client.query.mock.calls[0] as unknown as [string, number])[0]
    expect(q).toContain(`userRef:="${userRef('alice')}"`)
    expect(q).toContain('level:in("warn","error")')
    expect(res.lines.map((l) => l.user)).toEqual(['alice', 'deadbeef'])
    expect(res.nextCursor).toBeNull()
  })

  it("shows a browser report under the failed request's id, other lines under their own", async () => {
    const { ctl } = setup('Admin', true, [
      {
        _time: '2026-10-01T10:00:02Z',
        _msg: 'api',
        source: 'client',
        reqId: 'post-1',
        'client.requestId': 'failed-1',
      },
      { _time: '2026-10-01T10:00:01Z', _msg: 'vue', source: 'client', reqId: 'post-2' },
      { _time: '2026-10-01T10:00:00Z', _msg: 'srv', reqId: 'srv-1', 'client.requestId': 'ignored' },
    ])
    const res = await ctl.query(range, 'Bearer t')
    expect(res.lines.map((l) => l.reqId)).toEqual(['failed-1', 'post-2', 'srv-1'])
  })

  it('pages: fetches limit + 1 and returns the oldest time as cursor', async () => {
    const { ctl, client } = setup('Admin', true, [
      { _time: '2026-10-01T10:00:00Z', _msg: 'a' },
      { _time: '2026-10-01T09:00:00Z', _msg: 'b' },
    ])
    const res = await ctl.query(
      { ...range, limit: '1', cursor: encodeCursor(toNs('2026-10-01T11:00:00Z')!, 0) },
      'Bearer t',
    )
    expect(res.lines).toHaveLength(1)
    expect(res.nextCursor).toEqual(expect.any(String))
    void client
  })

  it('shows 3 lines sharing one time across 2 pages of 2, none twice', async () => {
    const t = '2026-10-01T10:00:00.123Z'
    const all = [1, 2, 3].map((n) => ({ _time: t, _msg: `m${n}` }))
    const older = { _time: '2026-10-01T09:00:00Z', _msg: 'old' }
    const fake = [...all, older]
    const { ctl, client } = setup()
    // Emulates VictoriaLogs: end exclusive, offset skips the newest, limit caps.
    client.query.mockImplementation((async (_q: string, limit: number, end?: string, off = 0) =>
      fake.filter((r) => !end || toNs(r._time)! < toNs(end)!).slice(off, off + limit)) as never)
    const p1 = await ctl.query({ ...range, limit: '2' }, 'Bearer t')
    const p2 = await ctl.query({ ...range, limit: '2', cursor: p1.nextCursor }, 'Bearer t')
    expect([...p1.lines, ...p2.lines].map((l) => l.msg)).toEqual(['m1', 'm2', 'm3', 'old'])
    expect(p2.nextCursor).toBeNull()
    const [, , end, offset] = client.query.mock.calls[1] as unknown as [
      string,
      number,
      string,
      number,
    ]
    expect(end).toBe('2026-10-01T10:00:00.123000001Z')
    expect(offset).toBe(2)
  })

  it('refuses a malformed cursor with 400 naming cursor', async () => {
    await expect(setup().ctl.query({ ...range, cursor: 'nope' }, 'Bearer t')).rejects.toThrow(
      /^cursor:/,
    )
  })

  it('maps VictoriaLogs failures to 502 and 504 naming VictoriaLogs', async () => {
    const { ctl, client } = setup()
    client.query.mockRejectedValueOnce(new Error('VictoriaLogs answered 500'))
    await expect(ctl.query(range, 'Bearer t')).rejects.toBeInstanceOf(BadGatewayException)
    client.hits.mockRejectedValueOnce(new VictoriaLogsTimeoutError('VictoriaLogs did not answer'))
    const err = await ctl.hits(range, 'Bearer t').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GatewayTimeoutException)
    expect((err as Error).message).toMatch(/VictoriaLogs/)
  })

  it('answers 401 before 404 when the switch is off', async () => {
    const auth = {
      authenticate: () => {
        throw new UnauthorizedException()
      },
    } as unknown as AuthService
    const ctl = new LogsController(auth, {} as AuthAccountStore, null)
    await expect(ctl.query(range, undefined)).rejects.toBeInstanceOf(UnauthorizedException)
    expect(() => ctl.status(undefined)).toThrow(UnauthorizedException)
  })

  it('hits picks a step and returns buckets', async () => {
    const { ctl, client } = setup()
    expect(await ctl.hits(range, 'Bearer t')).toEqual({ buckets: [{ time: 't', count: 1 }] })
    expect(client.hits.mock.calls[0][3]).toBe('15m')
  })

  it('users lists username and name', async () => {
    expect(await setup().ctl.users('Bearer t')).toEqual([{ username: 'alice', name: 'Alice' }])
  })

  it('refuses an 8-day range naming "to"', async () => {
    const { ctl } = setup()
    await expect(
      ctl.query({ from: '2026-10-01T00:00:00Z', to: '2026-10-09T00:00:00Z' }, 'Bearer t'),
    ).rejects.toThrow(/^to:/)
  })
})
