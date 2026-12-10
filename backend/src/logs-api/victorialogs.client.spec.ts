import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { VictoriaLogsClient, VictoriaLogsTimeoutError } from './victorialogs.client'

let server: Server
let seen: IncomingMessage[]
let reply: (res: import('node:http').ServerResponse) => void

beforeEach(async () => {
  seen = []
  server = createServer((req, res) => {
    seen.push(req)
    reply(res)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
})
afterEach(async () => {
  server.closeAllConnections()
  await new Promise((r) => server.close(r))
})
const client = (timeoutMs?: number) =>
  new VictoriaLogsClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, timeoutMs)

describe('VictoriaLogsClient', () => {
  it('query sends query, limit and end, and returns the lines newest first', async () => {
    reply = (res) =>
      res.end(
        '{"_time":"2026-10-01T00:00:01Z","_msg":"a"}\n{"_time":"2026-10-01T00:00:03Z","_msg":"c"}\n',
      )
    const rows = await client().query('error', 2, '2026-10-02T00:00:00Z')
    const url = new URL(seen[0].url!, 'http://x')
    expect(url.pathname).toBe('/select/logsql/query')
    expect(url.searchParams.get('query')).toBe('error')
    expect(url.searchParams.get('limit')).toBe('2')
    expect(url.searchParams.get('end')).toBe('2026-10-02T00:00:00Z')
    expect(rows.map((r) => r._msg)).toEqual(['c', 'a'])
  })

  it('hits sends step and range and sums the groups per bucket', async () => {
    reply = (res) =>
      res.end(
        JSON.stringify({
          hits: [
            { fields: {}, timestamps: ['t1', 't2'], values: [1, 2], total: 3 },
            { fields: {}, timestamps: ['t2'], values: [5], total: 5 },
          ],
        }),
      )
    const buckets = await client().hits('q', 'f', 't', '1h')
    const url = new URL(seen[0].url!, 'http://x')
    expect(url.pathname).toBe('/select/logsql/hits')
    expect(url.searchParams.get('step')).toBe('1h')
    expect(url.searchParams.get('start')).toBe('f')
    expect(buckets).toEqual([
      { time: 't1', count: 1 },
      { time: 't2', count: 7 },
    ])
  })

  it('names VictoriaLogs on a non-2xx answer', async () => {
    reply = (res) => {
      res.statusCode = 500
      res.end('x')
    }
    await expect(client().query('q', 1)).rejects.toThrow(/VictoriaLogs answered 500/)
  })

  it('names VictoriaLogs when the connection fails', async () => {
    const c = client()
    await new Promise((r) => server.close(r))
    await expect(c.query('q', 1)).rejects.toThrow(/VictoriaLogs/)
  })

  it('times out with a VictoriaLogsTimeoutError naming VictoriaLogs', async () => {
    reply = () => undefined // never answers
    const err = await client(100)
      .query('q', 1)
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(VictoriaLogsTimeoutError)
    expect((err as Error).message).toMatch(/VictoriaLogs/)
  })

  it('sorts by nanosecond value, not by string, and sends offset', async () => {
    reply = (res) =>
      res.end(
        [
          '{"_time":"2026-10-01T10:00:00Z","_msg":"a"}',
          '{"_time":"2026-10-01T10:00:00.5Z","_msg":"b"}',
          '{"_time":"2026-10-01T10:00:00.12Z","_msg":"c"}',
          '{"_time":"2026-10-01T10:00:00.1Z","_msg":"d"}',
        ].join('\n'),
      )
    const rows = await client().query('q', 4, undefined, 3)
    expect(rows.map((r) => r._msg)).toEqual(['b', 'c', 'd', 'a'])
    expect(new URL(seen[0].url!, 'http://x').searchParams.get('offset')).toBe('3')
  })
})
