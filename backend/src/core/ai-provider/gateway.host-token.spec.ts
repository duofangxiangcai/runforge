import { Logger } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { startMockUpstream, type MockUpstream } from '../testing/mock-upstream'
import { TOKEN_SECRET, gatewayHarness, provider } from './__fixtures__/gateway-harness'
import { ModelGatewayController } from './api/model-gateway.controller'
import { MODEL_GATEWAY } from './gateway.service'
import type { HostLiveness } from './index'
import { GatewayRefusal } from './refusal'
import { mintToken, verifyToken, type TokenPayload } from './tokens'

// The session host's token (k 'host'): live only while the bound HostLiveness reports its host,
// scoped to its purposes like every token (I-10), booked as the host and never as an attempt.

const KEY = 'sk-spec-host-token-0123456789'
const HOST = 'spec-host-1'
const AUTHOR = 'attempt-agent:claude-code'
const RECHECK_MS = 200

/** A streamed chat request; `broken` when the connection was cut before the response ended. */
function streamChat(url: string, token: string, onData: () => void): Promise<{ broken: boolean }> {
  return new Promise((resolve) => {
    const messages = [{ role: 'user', content: 'hi' }]
    const body = { model: 'attempt-agent:opencode', stream: true, messages }
    const r = httpRequest(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        agent: false,
      },
      (res) => {
        res.on('data', onData)
        res.on('end', () => resolve({ broken: false }))
        res.on('error', () => resolve({ broken: true }))
        res.on('aborted', () => resolve({ broken: true }))
      },
    )
    r.on('error', () => resolve({ broken: true }))
    r.end(JSON.stringify(body))
  })
}

const until = async (cond: () => boolean, ms = 5_000): Promise<void> => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('GatewayService host tokens', () => {
  let mock: MockUpstream
  let h: ReturnType<typeof gatewayHarness>
  const logged: string[] = []
  const live = new Set<string>()
  const port: HostLiveness = { isLive: (host) => live.has(host) }

  const hostToken = (over: Partial<TokenPayload> = {}) =>
    mintToken(TOKEN_SECRET, { k: 'host', h: HOST, p: [AUTHOR], exp: Date.now() + 60_000, ...over })

  beforeAll(() => {
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      })
      jest.spyOn(Logger, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      })
    }
  })
  beforeEach(async () => {
    live.clear()
    live.add(HOST)
    mock = await startMockUpstream({ key: KEY })
    h = gatewayHarness()
    await h.addProvider(provider('cl1', mock.url, { providerType: 'claude' }), KEY)
    await h.route(AUTHOR, 'cl1')
  })
  afterEach(async () => {
    await h.stopAll()
    await mock.close()
  })
  afterAll(() => {
    jest.restoreAllMocks()
    for (const line of logged) expect(line).not.toContain('aiw1.')
  })

  it('grantHost mints a live host token over its purposes, on the Pod base URL', async () => {
    const g = await h.start()
    g.bindHostLiveness(port)
    const access = g.grantHost(HOST, [AUTHOR], 60_000, 'http://backend.ns:3000/')
    expect(access.anthropicBaseUrl).toBe('http://backend.ns:3000/api/ai')
    expect(verifyToken(TOKEN_SECRET, access.token, Date.now())).toEqual({
      k: 'host',
      h: HOST,
      p: [AUTHOR],
      exp: expect.any(Number),
    })
    expect(await g.authenticate(access.token, AUTHOR)).toMatchObject({ k: 'host', h: HOST })
  })

  it('grantHost refuses without a bound HostLiveness or without the token secret', async () => {
    const g = await h.start()
    expect(() => g.grantHost(HOST, [AUTHOR], 60_000, 'http://pod')).toThrow(
      expect.objectContaining({ code: 'liveness-unbound' }),
    )
    const keyless = await h.start(true, null)
    keyless.bindHostLiveness(port)
    expect(() => keyless.grantHost(HOST, [AUTHOR], 60_000, 'http://pod')).toThrow(
      expect.objectContaining({ code: 'gateway-secret-missing' }),
    )
  })

  it('grantHost refuses a reviewer purpose: the token names no author to check', async () => {
    const g = await h.start()
    g.bindHostLiveness(port)
    expect(() => g.grantHost(HOST, ['inner-review'], 60_000, 'http://pod')).toThrow(/reviewer/)
    for (const reviewer of ['inner-review:opencode', 'outer-review:strong', 'eval-judge']) {
      expect(() => g.grantHost(HOST, [AUTHOR, reviewer], 60_000, 'http://pod')).toThrow(/reviewer/)
    }
    expect(g.grantHost(HOST, [AUTHOR], 60_000, 'http://pod').token).toMatch(/^aiw1\./)
  })

  it('a host token is refused once its host is not live', async () => {
    const g = await h.start()
    g.bindHostLiveness({ isLive: () => false })
    expect(await g.authenticate(hostToken(), AUTHOR)).toMatchObject({ code: 'token-invalid' })
    // Live for another host only, and a port that throws: both fail closed.
    g.bindHostLiveness({ isLive: (host) => host === 'spec-host-2' })
    expect(await g.authenticate(hostToken(), AUTHOR)).toMatchObject({ code: 'token-invalid' })
    g.bindHostLiveness({
      isLive: () => {
        throw new Error('registry gone')
      },
    })
    expect(await g.authenticate(hostToken(), AUTHOR)).toMatchObject({ code: 'token-invalid' })
  })

  it('a host token is refused without a bound HostLiveness', async () => {
    const g = await h.start()
    // An attempt liveness that reports everything live does not stand in for the host port.
    g.registerAttemptLiveness({ isLive: async () => true, running: async () => 0 })
    expect(await g.authenticate(hostToken(), AUTHOR)).toMatchObject({ code: 'token-invalid' })
  })

  it('a host token outside its purposes is refused', async () => {
    const g = await h.start()
    g.bindHostLiveness(port)
    const t = hostToken()
    expect(await g.authenticate(t, `${AUTHOR}:strong`)).toMatchObject({ k: 'host' })
    for (const purpose of ['inner-review', 'attempt-agent:opencode']) {
      const r = await g.authenticate(t, purpose)
      expect(r).toMatchObject({ code: 'token-scope', httpStatus: 403 })
      expect((r as GatewayRefusal).message).not.toContain('aiw1.')
    }
  })

  it("the ledger records callerKind 'host' and no attemptId", async () => {
    const g = await h.start()
    g.bindHostLiveness(port)
    const token = await g.authenticate(hostToken())
    if (token instanceof GatewayRefusal) throw token
    expect(token.a).toBeUndefined()

    const entry = await g.openPassthrough('anthropic', token, AUTHOR)
    if (entry instanceof GatewayRefusal) throw entry
    const row = entry.row
    expect(row).toMatchObject({ callerKind: 'host', callerRef: `host:${HOST}` })
    expect(row.attemptId).toBeUndefined()
    expect(entry.ctx.attemptId).toBeUndefined()

    // A booked refusal of the same token: the INSERT names the host and no attempt.
    type Query = { query: (sql: string, params?: unknown[]) => Promise<unknown> }
    const query = jest.spyOn(h.db.pool as Query, 'query')
    expect(await g.openPassthrough('anthropic', token, 'inner-review')).toMatchObject({
      code: 'token-scope',
    })
    const insert = query.mock.calls.find(([sql]) => sql.includes('insert into ai_call'))
    const params = insert?.[1] ?? []
    expect(params[1]).toBe('host') // caller_kind
    expect(params[2]).toBe(`host:${HOST}`) // caller_ref
    expect(params[5]).toBeNull() // attempt_id
    expect(h.ledger().at(-1)).toMatchObject({
      callerKind: 'host',
      outcome: 'refused',
      reason: 'token-scope',
    })
  })

  it('a host deregistered mid-stream loses its stream within the re-check', async () => {
    await h.addProvider(provider('up1', `${mock.url}/v1`), KEY)
    await h.route('attempt-agent:opencode', 'up1')
    const g = await h.start(true, TOKEN_SECRET, { recheckMs: RECHECK_MS })
    g.bindHostLiveness(port)
    const moduleRef = await Test.createTestingModule({
      controllers: [ModelGatewayController],
      providers: [{ provide: MODEL_GATEWAY, useValue: g }],
    }).compile()
    const app = moduleRef.createNestApplication({ logger: false })
    app.setGlobalPrefix('api')
    await app.listen(0, '127.0.0.1')
    try {
      const { port: httpPort } = app.getHttpServer().address() as AddressInfo
      await mock.mode('slow', { gapMs: 100, totalMs: 5_000 })
      let first = 0
      const pending = streamChat(
        `http://127.0.0.1:${httpPort}/api/ai/v1/chat/completions`,
        hostToken({ p: ['attempt-agent:opencode'] }),
        () => (first ||= Date.now()),
      )
      await until(() => first > 0)
      live.delete(HOST)
      expect((await pending).broken).toBe(true)
      expect(Date.now() - first).toBeLessThan(RECHECK_MS * 3 + 500)
      // The pass-through's stop reason `ended` is booked as `attempt-ended` for every token kind.
      await until(() => h.ledger().some((r) => r.reason === 'attempt-ended'))
      expect(h.ledger().find((r) => r.reason === 'attempt-ended')).toMatchObject({
        callerKind: 'host',
        callerRef: `host:${HOST}`,
        outcome: 'aborted',
      })
    } finally {
      await app.close()
    }
  })
})
