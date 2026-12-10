import { Logger, NotFoundException, type INestApplication } from '@nestjs/common'
import { METHOD_METADATA } from '@nestjs/common/constants'
import { Test } from '@nestjs/testing'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PUBLIC_KIND_KEY } from '../../governance/public.decorator'
import { startMockUpstream, type MockUpstream } from '../../testing/mock-upstream'
import { TOKEN_SECRET, gatewayHarness, provider } from '../__fixtures__/gateway-harness'
import { MODEL_GATEWAY, type GatewayService } from '../gateway.service'
import { GatewayRefusal } from '../refusal'
import { mintToken, type TokenPayload } from '../tokens'
import { ModelGatewayController } from './model-gateway.controller'

// The two model routes over real HTTP. Task 3.1: token auth, purpose selection, error shapes per
// wire, drain. The 8 MiB body reader is `bootstrap.ts`'s and is pinned in bootstrap.spec.ts (this
// module may not import the bootstrap). A request that passes the entry is checked on the entry the
// controller got back; the send behind it (Task 3.4) is pinned in model-gateway.send.spec.ts. Every
// refusal here is asserted to leave the mock upstream untouched.

const KEY = 'SENTINEL-5d0b2e61-gateway-key'
const CHAT = '/api/ai/v1/chat/completions'
const MESSAGES = '/api/ai/v1/messages'
const COUNT_TOKENS = '/api/ai/v1/messages/count_tokens'

// Each request on its own connection: a 413 closes the socket without draining the body, and a
// pooled client would send the next request onto it (bootstrap.spec.ts documents the same trap).
function post(
  url: string,
  body: string | Buffer,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const r = httpRequest(
      url,
      { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, agent: false },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          }),
        )
      },
    )
    r.on('error', reject)
    r.end(body)
  })
}

describe('ModelGatewayController', () => {
  let app: INestApplication
  let base: string
  let mock: MockUpstream
  let g: GatewayService
  const h = gatewayHarness()
  const live = new Set([7])
  const logged: string[] = []

  const exp = () => Date.now() + 60_000
  const token = (over: Partial<TokenPayload> = {}) =>
    mintToken(TOKEN_SECRET, {
      k: 'attempt',
      a: 7,
      p: ['attempt-agent:opencode'],
      exp: exp(),
      ...over,
    })
  const send = (path: string, model: string, auth: Record<string, string>, extra = {}) =>
    post(`${base}${path}`, JSON.stringify({ model, messages: [], ...extra }), auth)
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` })

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      })
      jest.spyOn(Logger, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      })
    }
    mock = await startMockUpstream({ key: KEY })
    await h.addProvider(provider('up1', `${mock.url}/v1`), KEY)
    await h.addProvider(provider('cl1', mock.url, { providerType: 'claude' }), KEY)
    await h.route('attempt-agent:opencode', 'up1')
    await h.route('textgen:relay', 'up1')
    await h.route('attempt-agent:claude-code', 'cl1')
    g = await h.start()
    g.registerAttemptLiveness({ isLive: async (a) => live.has(a), running: async () => live.size })
    const moduleRef = await Test.createTestingModule({
      controllers: [ModelGatewayController],
      providers: [{ provide: MODEL_GATEWAY, useValue: g }],
    }).compile()
    app = moduleRef.createNestApplication({ logger: false })
    app.setGlobalPrefix('api')
    await app.listen(0, '127.0.0.1')
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await app.close()
    await h.stopAll()
    await mock.close()
    jest.restoreAllMocks()
  })

  beforeEach(() => {
    mock.requests.length = 0
  })

  /** The entry each request got from the gateway (the send that follows is Task 3.4). */
  function entries() {
    const spy = jest.spyOn(g, 'openPassthrough')
    return async () => {
      const out = await Promise.all(spy.mock.results.map((r) => r.value as Promise<unknown>))
      spy.mockRestore()
      return out
    }
  }

  it('takes the token from Bearer or x-api-key on both wires and hands a valid one to the entry', async () => {
    const got = entries()
    await send(CHAT, 'attempt-agent:opencode', bearer(token()))
    await send(CHAT, 'attempt-agent:opencode', { 'x-api-key': token() })
    const claude = token({ p: ['attempt-agent:claude-code'] })
    await send(MESSAGES, 'claude-sonnet-x', { 'x-api-key': claude })
    await send(MESSAGES, 'claude-sonnet-x', bearer(claude))
    const out = (await got()) as { ctx: { purpose: string; attemptId: number } }[]
    expect(out.map((e) => e.ctx.purpose)).toEqual([
      'attempt-agent:opencode',
      'attempt-agent:opencode',
      'attempt-agent:claude-code',
      'attempt-agent:claude-code',
    ])
    expect(out.every((e) => !(e instanceof GatewayRefusal) && e.ctx.attemptId === 7)).toBe(true)
  })

  it('purpose = model when it is a purpose in scope, else the token first purpose', async () => {
    const got = entries()
    const t = token({ p: ['attempt-agent:opencode', 'textgen:relay'] })
    await send(CHAT, 'textgen:relay', bearer(t))
    await send(CHAT, 'vendor/some-model', bearer(t))
    const out = (await got()) as { ctx: { purpose: string } }[]
    expect(out.map((e) => e.ctx.purpose)).toEqual(['textgen:relay', 'attempt-agent:opencode'])
  })

  describe('I-10: only valid, live, in-scope tokens reach the entry', () => {
    it('expired, forged, missing, ended attempt -> 401 token-invalid, no row', async () => {
      const rows = h.ledger().length
      const got = entries()
      const cases = [
        bearer(token({ exp: Date.now() - 1 })),
        bearer(`${token().slice(0, -2)}00`),
        {},
        bearer('sk-not-a-gateway-token'),
        bearer(token({ a: 8 })), // liveness says ended
      ]
      for (const auth of cases) {
        const res = await send(CHAT, 'attempt-agent:opencode', auth)
        expect(res.status).toBe(401)
        expect(JSON.parse(res.text)).toEqual({
          error: {
            message: expect.stringMatching(/^\[token-invalid\] /),
            type: 'gateway_refusal',
            code: 'token-invalid',
          },
        })
      }
      expect(await got()).toHaveLength(0)
      expect(h.ledger()).toHaveLength(rows)
      expect(mock.requests).toHaveLength(0)
    })

    it('another attempt purpose -> 403 token-scope, booked', async () => {
      const res = await send(CHAT, 'inner-review', bearer(token()))
      expect(res.status).toBe(403)
      expect(JSON.parse(res.text).error.code).toBe('token-scope')
      expect(h.ledger().at(-1)).toMatchObject({
        outcome: 'refused',
        reason: 'token-scope',
        callerRef: 'attempt:7',
      })
      expect(mock.requests).toHaveLength(0)
    })

    it('a token with no purposes -> 403 token-scope, booked under the requested model', async () => {
      const res = await send(CHAT, 'vendor/x', bearer(token({ p: [] })))
      expect(res.status).toBe(403)
      expect(h.ledger().at(-1)).toMatchObject({ outcome: 'refused', reason: 'token-scope' })
    })

    it('count_tokens: 401 without a token, an estimate with one, nothing booked or forwarded', async () => {
      const rows = h.ledger().length
      const body = JSON.stringify({
        model: 'claude-sonnet-x',
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect((await post(`${base}${COUNT_TOKENS}`, body)).status).toBe(401)
      const ok = await post(`${base}${COUNT_TOKENS}`, body, bearer(token()))
      expect(ok.status).toBe(200)
      expect(JSON.parse(ok.text)).toEqual({ input_tokens: Math.ceil(body.length / 4) })
      expect(h.ledger()).toHaveLength(rows)
      expect(mock.requests).toHaveLength(0)
    })

    it('checks the token before the body: a bad body without a token is 401, with one 400', async () => {
      expect((await post(`${base}${CHAT}`, '{"model":5}')).status).toBe(401)
      expect((await post(`${base}${CHAT}`, '{"model":5}', bearer(token()))).status).toBe(400)
    })

    it('1 000 bad requests: 0 rows, the state counter +1 000, at most one warn line', async () => {
      const rows = h.ledger().length
      const before = (await g.state()).invalidTokensLastHour
      const warns = logged.length
      const bad = bearer(token({ exp: Date.now() - 1 }))
      for (let i = 0; i < 1_000; i += 50) {
        await Promise.all(
          Array.from({ length: 50 }, () => send(CHAT, 'attempt-agent:opencode', bad)),
        )
      }
      expect(h.ledger()).toHaveLength(rows)
      expect((await g.state()).invalidTokensLastHour - before).toBe(1_000)
      expect(logged.length - warns).toBeLessThanOrEqual(1)
    })
  })

  it('I-11: an attempt or client token is batch whatever x-call-class or purpose says', async () => {
    const got = entries()
    const headers = { 'x-call-class': 'interactive' }
    for (const k of ['attempt', 'client'] as const) {
      const t = token({ k, p: ['textgen:relay'] })
      await send(CHAT, 'textgen:relay', { ...bearer(t), ...headers })
    }
    const out = (await got()) as { callClass: string; row: { callClass: string } }[]
    expect(out).toHaveLength(2)
    for (const e of out) expect([e.callClass, e.row.callClass]).toEqual(['batch', 'batch'])
  })

  describe('R-116: refusals in the caller wire', () => {
    it('OpenAI shape on /chat/completions, Anthropic shape on /messages', async () => {
      const chat = await send(CHAT, 'inner-review', bearer(token()))
      expect(JSON.parse(chat.text)).toEqual({
        error: {
          message: expect.stringMatching(/^\[token-scope\] /),
          type: 'gateway_refusal',
          code: 'token-scope',
        },
      })
      const msg = await send(MESSAGES, 'inner-review', { 'x-api-key': token() })
      expect(msg.status).toBe(403)
      expect(JSON.parse(msg.text)).toEqual({
        type: 'error',
        error: { type: 'permission_error', message: expect.stringMatching(/^\[token-scope\] /) },
      })
      const bad = await post(`${base}${MESSAGES}`, '{}', { 'x-api-key': 'nope' })
      expect(bad.status).toBe(401)
      expect(JSON.parse(bad.text).error.type).toBe('authentication_error')
      expect(mock.requests).toHaveLength(0)
    })

    it('a route on the other wire -> 400 wire-mismatch, booked', async () => {
      const res = await send(MESSAGES, 'attempt-agent:opencode', { 'x-api-key': token() })
      expect(res.status).toBe(400)
      expect(JSON.parse(res.text).error).toMatchObject({ type: 'invalid_request_error' })
      expect(h.ledger().at(-1)).toMatchObject({ outcome: 'refused', reason: 'wire-mismatch' })
      expect(mock.requests).toHaveLength(0)
    })
  })

  it('K9 / I-19: no response and no log line carries the key or a token', async () => {
    // The routes that take a gateway token; `readiness` takes none (loopback only, own tests below).
    const routes = Object.getOwnPropertyNames(ModelGatewayController.prototype).filter(
      (n) =>
        n !== 'readiness' &&
        Reflect.hasMetadata(METHOD_METADATA, (ModelGatewayController.prototype as never)[n]),
    )
    for (const name of routes) {
      const fn = (ModelGatewayController.prototype as never)[name] as object
      expect(Reflect.getMetadata(PUBLIC_KIND_KEY, fn)).toBe('webhook-secret')
    }
    expect(routes.sort()).toEqual(['chatCompletions', 'countTokens', 'messages'])
    const t = token({ p: ['attempt-agent:opencode', 'attempt-agent:claude-code'] })
    const texts: string[] = []
    for (const path of [CHAT, MESSAGES]) {
      for (const model of [
        'attempt-agent:opencode',
        'attempt-agent:claude-code',
        'inner-review',
        t,
      ]) {
        for (const auth of [bearer(t), { 'x-api-key': t }, bearer(`${t}x`)]) {
          const res = await send(path, model, auth)
          texts.push(res.text, JSON.stringify(res.headers))
        }
      }
    }
    const all = [...texts, ...logged, JSON.stringify(h.ledger()), JSON.stringify(await g.state())]
    for (const s of all) {
      expect(s).not.toContain(KEY)
      expect(s).not.toContain('aiw1.')
    }
  })

  // Last: it ends the gateway's life.
  it('I-22: after onModuleDestroy -> 503 + retry-after 30, row refused/shutting-down', async () => {
    await g.onModuleDestroy()
    const res = await send(CHAT, 'attempt-agent:opencode', bearer(token()))
    expect(res.status).toBe(503)
    expect(res.headers['retry-after']).toBe('30')
    expect(JSON.parse(res.text).error.code).toBe('shutting-down')
    expect(h.ledger().at(-1)).toMatchObject({ outcome: 'refused', reason: 'shutting-down' })
    const msg = await send(
      MESSAGES,
      'claude-x',
      bearer(token({ p: ['attempt-agent:claude-code'] })),
    )
    expect([msg.status, msg.headers['retry-after']]).toEqual([503, '30'])
    expect(JSON.parse(msg.text).type).toBe('error')
    expect(mock.requests).toHaveLength(0)
  })

  describe('GET /api/ai/readiness', () => {
    const get = (headers: Record<string, string> = {}) =>
      new Promise<{ status: number; text: string }>((resolve, reject) => {
        const r = httpRequest(`${base}/api/ai/readiness`, { headers, agent: false }, (res) => {
          let text = ''
          res.on('data', (c: Buffer) => (text += c))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
        })
        r.on('error', reject)
        r.end()
      })

    it('answers a loopback caller with the counts, the running attempts and the holder role', async () => {
      const r = await get()
      expect(r.status).toBe(200)
      expect(JSON.parse(r.text)).toEqual({
        inFlight: { backend: 0, attempt: 0, hostCli: 0, client: 0, host: 0, run: 0 },
        runningAttempts: live.size,
        gateway: expect.stringMatching(/^(holder|secondary)$/),
      })
    })

    it('answers 404 to a request that came through a proxy', async () => {
      expect((await get({ 'x-forwarded-for': '10.1.2.3' })).status).toBe(404)
    })

    it('answers 404 to a non-loopback socket address, an IPv4-compatible ::10.x one included', () => {
      const c = new ModelGatewayController({ readiness: async () => ({}) } as never)
      const from = (remoteAddress: string) =>
        ({ socket: { remoteAddress }, headers: {} }) as unknown as IncomingMessage
      for (const addr of ['10.1.2.3', '::10.1.2.3', '::ffff:10.1.2.3', '::1:2', '']) {
        expect(() => c.readiness(from(addr))).toThrow(NotFoundException)
      }
      for (const addr of ['::1', '127.0.0.1', '::ffff:127.0.0.1']) {
        expect(() => c.readiness(from(addr))).not.toThrow()
      }
    })
  })
})
