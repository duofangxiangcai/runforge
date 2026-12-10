import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import pino from 'pino'
import pinoHttp from 'pino-http'
import { buildPinoHttpOptions } from './pino-options'

type Line = Record<string, any>

async function run(requests: { url: string; status: number; headers?: Record<string, string> }[]) {
  const lines: Line[] = []
  const stream = { write: (s: string) => void lines.push(JSON.parse(s)) }
  const opts = buildPinoHttpOptions({ enabled: false, level: 'info' }, stream)
  const mw = pinoHttp(opts.pinoHttp as never)
  const status = new Map(requests.map((r) => [r.url, r.status]))
  const server = http.createServer((req, res) =>
    mw(req, res, () => {
      res.statusCode = status.get(req.url ?? '') ?? 200
      if (req.url === '/api/err2') {
        class Hdrs {
          Authorization = 'S3NT1NEL-cls'
        }
        ;(res as any).err = Object.assign(new Error('kaboom2'), { config: { headers: new Hdrs() } })
      }
      if (req.url === '/api/err')
        (res as any).err = Object.assign(new Error('kaboom'), {
          config: { headers: { Authorization: 'S3NT1NEL-axios' } },
        })
      res.end('x')
    }),
  )
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const headers: Record<string, string>[] = []
  for (const r of requests) {
    const res = await fetch(base + r.url, { headers: r.headers })
    headers.push(Object.fromEntries(res.headers))
  }
  await new Promise((r) => server.close(r))
  return { lines, headers }
}

describe('buildPinoHttpOptions', () => {
  it('writes one structured access line with request id, redacted url, no peer address', async () => {
    const { lines, headers } = await run([{ url: '/api/x?token=abc&page=2', status: 200 }])
    expect(lines).toHaveLength(1)
    const l = lines[0]
    expect(l.level).toBe('info')
    expect(new Date(l.time).toISOString()).toBe(l.time)
    expect(l).toMatchObject({ service: 'example-workbench-backend' })
    expect(l).toHaveProperty('role')
    expect(l).toHaveProperty('env')
    expect(l.reqId).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers[0]['x-request-id']).toBe(l.reqId)
    expect(l.req.url).toBe('/api/x?token=[Redacted]&page=2')
    expect(JSON.stringify(l)).not.toMatch(/remoteAddress|remotePort/)
  })

  it('keeps res.statusCode and the redacted err on the access line', async () => {
    const { lines } = await run([
      { url: '/api/err', status: 500 },
      { url: '/api/gone', status: 404 },
    ])
    expect(lines[0].res.statusCode).toBe(500)
    expect(lines[0].err.message).toBe('kaboom')
    expect(lines[0].err.config.headers.Authorization).toBe('[Redacted]')
    expect(JSON.stringify(lines)).not.toContain('S3NT1NEL')
    expect(lines[1].res.statusCode).toBe(404)
  })

  it('redacts a class-instance headers object under err', async () => {
    const { lines } = await run([{ url: '/api/err2', status: 500 }])
    expect(lines[0].err.config.headers.Authorization).toBe('[Redacted]')
    expect(lines[0].res.statusCode).toBe(500)
  })

  it('keeps a valid incoming request id', async () => {
    const id = '3f0c9c0e-5b7a-4c1e-9d3a-2b6f1c8e4a10'
    const { lines } = await run([{ url: '/api/y', status: 200, headers: { 'x-request-id': id } }])
    expect(lines[0].reqId).toBe(id)
  })

  it('skips health and metrics, and maps 5xx to error and 4xx to warn', async () => {
    const { lines } = await run([
      { url: '/api/health', status: 200 },
      { url: '/api/health/db', status: 200 },
      { url: '/metrics', status: 200 },
      { url: '/api/boom', status: 500 },
      { url: '/api/missing', status: 404 },
    ])
    expect(lines.map((l) => [l.req.url, l.level])).toEqual([
      ['/api/boom', 'error'],
      ['/api/missing', 'warn'],
    ])
  })

  describe('direct logging', () => {
    function logOnce(obj: object): string {
      let out = ''
      const opts = buildPinoHttpOptions({ enabled: false, level: 'info' }, { write: () => 0 })
      pino(opts.pinoHttp as never, { write: (s: string) => void (out += s) }).info(obj)
      return out
    }

    it('redacts nested capitalised headers, deep secrets and snake_case, leaving the input intact', () => {
      const input = {
        request: { headers: { Authorization: 'Bearer S3NT1NEL-1' } },
        a: { b: { c: { d: { e: { clientSecret: 'S3NT1NEL-2' } } } } },
        body: { access_token: 'S3NT1NEL-3' },
        err: Object.assign(new Error('boom'), {
          config: { headers: { Authorization: 'S3NT1NEL-4' } },
        }),
      }
      const out = logOnce(input)
      expect(out).not.toContain('S3NT1NEL')
      expect(out).toContain('boom')
      expect(input.request.headers.Authorization).toBe('Bearer S3NT1NEL-1')
    })

    it('logs a cyclic object without throwing', () => {
      const cyc: Record<string, unknown> = { token: 'S3NT1NEL-c' }
      cyc.self = cyc
      expect(logOnce(cyc)).not.toContain('S3NT1NEL')
    })

    it('falls back to env unknown', () => {
      const saved = [process.env.APP_ENV, process.env.NODE_ENV]
      delete process.env.APP_ENV
      delete process.env.NODE_ENV
      try {
        expect(JSON.parse(logOnce({ a: 1 })).env).toBe('unknown')
      } finally {
        if (saved[0] !== undefined) process.env.APP_ENV = saved[0]
        if (saved[1] !== undefined) process.env.NODE_ENV = saved[1]
      }
    })
  })
})
