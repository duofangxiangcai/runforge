import { Logger, type INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import type Anthropic from '@anthropic-ai/sdk'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, sep } from 'node:path'
import { startMockUpstream, type MockUpstream } from '../testing/mock-upstream'
import { TOKEN_SECRET, gatewayHarness, provider, settled } from './__fixtures__/gateway-harness'
import { anthropicText } from './anthropic-text'
import { ModelGatewayController } from './api/model-gateway.controller'
import { MODEL_GATEWAY, type GatewayService } from './gateway.service'
import { GatewayRefusal } from './refusal'
import type { TokenPayload } from './tokens'

// Task 3.5: in-process text on a `claude` route. The gateway's own Anthropic SDK client calls the
// loopback pass-through with a per-request internal token, so gate, budget and ledger row are the
// pass-through's; the token dies when the call ends.

const KEY = 'SENTINEL-3e5b-claude-key-0123456789abcdef'
const KEY2 = 'SENTINEL-3e5b-pinned-key-0123456789abcdef'
const MESSAGES = '/api/ai/v1/messages'

const payloadOf = (token: string): TokenPayload =>
  JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as TokenPayload

async function drain(it: AsyncIterable<string>): Promise<string> {
  let out = ''
  for await (const d of it) out += d
  return out
}

describe('in-process text on a claude route (anthropic-text over the loopback)', () => {
  let app: INestApplication
  let a: MockUpstream
  let g: GatewayService
  const h = gatewayHarness()

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined)
    }
    a = await startMockUpstream({ key: KEY })
    await h.addProvider(provider('claude1', a.url, { providerType: 'claude' }), KEY)
    await h.addProvider(provider('claude2', a.url, { providerType: 'claude' }), KEY2)
    await h.route('textgen:relay', 'claude1')
    let port = 0
    g = await h.start(true, TOKEN_SECRET, undefined, () => `http://127.0.0.1:${port}/api/ai`)
    const moduleRef = await Test.createTestingModule({
      controllers: [ModelGatewayController],
      providers: [{ provide: MODEL_GATEWAY, useValue: g }],
    }).compile()
    app = moduleRef.createNestApplication({ logger: false })
    app.setGlobalPrefix('api')
    await app.listen(0, '127.0.0.1')
    port = (app.getHttpServer().address() as AddressInfo).port
  })

  afterEach(async () => {
    await settled()
    a.requests.length = 0
    h.db.rows.clear()
    await a.mode('ok')
  })

  afterAll(async () => {
    await app.close()
    await h.stopAll()
    await a.close()
    jest.restoreAllMocks()
  })

  it('a streamer call reaches the mock /v1/messages through the loopback, one row', async () => {
    const text = await drain(
      g.streamer({ purpose: 'textgen:relay', ref: 'relay:1' })({ system: 'sys', userText: 'hi' }),
    )
    await settled()
    expect(text).toBe('DONE-stub')
    expect(a.requests).toHaveLength(1)
    const req = a.requests[0]
    expect(req.path).toBe('/v1/messages')
    expect(req.headers['x-api-key']).toBe(KEY)
    expect(req.body).toMatchObject({
      model: 'm1',
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    })
    expect(JSON.stringify(req)).not.toContain('aiw1.')
    const rows = h.ledger()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ providerId: 'claude1', outcome: 'ok', callerRef: 'relay:1' })
  })

  it('text() answers on a claude route instead of booking wire-mismatch', async () => {
    const r = await g.text({ purpose: 'textgen:relay' }, { system: '', userText: 'hi' })
    await settled()
    expect(r.text).toBe('DONE-stub')
    expect(a.requests[0].body).not.toHaveProperty('system')
    expect(h.ledger().map((x) => x.outcome)).toEqual(['ok'])
  })

  it('mints one internal token per request: one purpose, the ctx fields, exp = deadline + 5 min', async () => {
    const spy = jest.spyOn(g, 'authenticate')
    const before = Date.now()
    await drain(
      g.stream(
        { purpose: 'textgen:relay', ticketId: 'T-9', attemptId: 4, jobRunId: 2 },
        { system: 's', userText: 'u' },
      ),
    )
    expect(spy).toHaveBeenCalledTimes(1)
    const token = spy.mock.calls[0][0]
    spy.mockRestore()
    expect(token.startsWith('aiw1.')).toBe(true)
    const p = payloadOf(token)
    expect(p).toMatchObject({ k: 'internal', p: ['textgen:relay'], t: 'T-9', a: 4, j: 2 })
    expect(typeof p.s).toBe('string')
    // The SDK's own deadline (10 min) plus 5 min.
    expect(p.exp).toBeGreaterThanOrEqual(before + 15 * 60_000)
    expect(p.exp).toBeLessThanOrEqual(Date.now() + 15 * 60_000)
  })

  it('the internal token dies with the call: replayed afterwards it is token-invalid (401)', async () => {
    const spy = jest.spyOn(g, 'authenticate')
    await drain(g.stream({ purpose: 'textgen:relay' }, { system: 's', userText: 'u' }))
    const token = spy.mock.calls[0][0]
    spy.mockRestore()
    await settled()
    const r = await g.authenticate(token)
    expect(r).toBeInstanceOf(GatewayRefusal)
    expect((r as GatewayRefusal).code).toBe('token-invalid')
    const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`
    const res = await fetch(`${base}${MESSAGES}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': token },
      body: JSON.stringify({ model: 'textgen:relay', max_tokens: 5, messages: [] }),
    })
    expect(res.status).toBe(401)
    expect(a.requests).toHaveLength(1)
    expect((g as unknown as { spawnCtx: Map<string, unknown> }).spawnCtx.size).toBe(0)
  })

  it('a pinned in-process context keeps its pin across the loopback', async () => {
    const ctx = { purpose: 'textgen:relay', pin: { providerId: 'claude2', modelId: 'm1' } }
    await drain(g.stream(ctx, { system: 's', userText: 'u' }))
    await settled()
    expect(a.requests.map((r) => r.headers['x-api-key'])).toEqual([KEY2])
    expect(h.ledger()[0]).toMatchObject({ providerId: 'claude2', outcome: 'ok' })
  })

  it('a refusal on the loopback reaches the caller as a typed GatewayRefusal, booked once', async () => {
    await a.mode('status-403')
    const err = await g
      .text({ purpose: 'textgen:relay' }, { system: 's', userText: 'u' })
      .catch((e: unknown) => e)
    await settled()
    expect(err).toBeInstanceOf(GatewayRefusal)
    expect((err as GatewayRefusal).code).toBe('upstream-refused')
    expect(h.ledger()).toHaveLength(1)
  })

  it('loads no kb answer module and no harness module (the resolver kb imports are cut)', () => {
    // The file registry of this spec, after the calls above ran. Plain kb config parsers arrive via
    // SecretStore -> settings catalogue and are not the streamer path; nothing under kb/answer is.
    // Native paths, forward-slashed so the checks below match on every OS rather than pass vacuously.
    const loaded = Object.keys(require.cache).map((f) => f.split(sep).join('/'))
    expect(loaded.some((f) => f.endsWith('/ai-provider/anthropic-text.ts'))).toBe(true)
    expect(loaded.filter((f) => f.includes('/core/kb/answer/'))).toEqual([])
    expect(loaded.filter((f) => f.includes('/src/harness/'))).toEqual([])
    expect(loaded.filter((f) => f.endsWith('/ai-provider.resolver.ts'))).toEqual([])
  })
})

describe('anthropicText', () => {
  const clientOf = (events: () => AsyncIterable<unknown>) =>
    ({ messages: { stream: () => events() } }) as unknown as Anthropic

  it('aborts a stream that produces nothing for idleMs', async () => {
    const never = () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<unknown>>(() => {}),
      }),
    })
    const started = Date.now()
    await expect(
      drain(anthropicText(clientOf(never), 'm', 100)({ system: '', userText: 'u' })),
    ).rejects.toThrow(/idle/)
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('fails on an in-band error event instead of ending as if complete', async () => {
    async function* events() {
      yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'par' } }
      yield { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }
    }
    const got: string[] = []
    await expect(
      (async () => {
        for await (const d of anthropicText(
          clientOf(events),
          'm',
          1_000,
        )({
          system: '',
          userText: 'u',
        }))
          got.push(d)
      })(),
    ).rejects.toThrow(/overloaded_error/)
    expect(got).toEqual(['par'])
  })
})

// Jest's realm cannot see a dispatcher Node's built-in fetch uses (core/testing/no-network.setup.ts),
// so the proxy case runs in a fresh Node process, like core/net/outbound-proxy.spec.ts.
const CHILD = `
const { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } = require('undici')
setGlobalDispatcher(new EnvHttpProxyAgent({ httpProxy: process.env.P, httpsProxy: process.env.P, noProxy: '' }))
const { loopbackClient } = require('./src/core/ai-provider/anthropic-text')
loopbackClient(process.env.BASE, () => ({ token: 'aiw1.internal-token', end() {} }))
  .messages.create({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] })
  .then((m) => process.stdout.write(JSON.stringify(m.content)), (e) => { process.stderr.write(String(e)); process.exitCode = 1 })
  .finally(() => getGlobalDispatcher().close())
`

describe('loopbackClient', () => {
  const servers: Server[] = []
  const listen = async (
    answer: (headers: IncomingHttpHeaders, res: ServerResponse) => void,
  ): Promise<string> => {
    const server = createServer((req, res) => {
      req.resume()
      req.on('end', () => answer(req.headers, res))
    })
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  afterAll(async () => {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))))
  })

  it('goes direct even when the process proxy would take loopback (NO_PROXY without 127.0.0.1)', async () => {
    const atProxy: IncomingHttpHeaders[] = []
    const proxy = await listen((headers, res) => {
      atProxy.push(headers)
      res.writeHead(502).end()
    })
    // undici's proxy agent tunnels with CONNECT; a plain-HTTP tunnel shows the token to the proxy.
    servers[servers.length - 1].on('connect', (req: { headers: IncomingHttpHeaders }, sock) => {
      atProxy.push(req.headers)
      sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    })
    const seen: IncomingHttpHeaders[] = []
    const base = await listen((headers, res) => {
      seen.push(headers)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'm',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      )
    })
    const child = spawn(process.execPath, ['-r', 'ts-node/register', '-e', CHILD], {
      cwd: join(__dirname, '..', '..', '..'),
      env: { ...process.env, NODE_NO_WARNINGS: '1', P: proxy, BASE: `${base}/api/ai` },
    })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8').on('data', (c: string) => (out += c))
    child.stderr.setEncoding('utf8').on('data', (c: string) => (err += c))
    const [code] = (await once(child, 'close')) as [number]
    expect({ code, err }).toEqual({ code: 0, err: '' })
    expect(JSON.parse(out)).toEqual([{ type: 'text', text: 'ok' }])
    expect(atProxy).toEqual([])
    expect(seen).toHaveLength(1)
    expect(seen[0]['x-api-key']).toBe('aiw1.internal-token')
  }, 60_000)
})
