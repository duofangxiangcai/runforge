import { Logger, type INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gateFor } from '../../model-http/call-gate'
import { chatText } from '../../model-http/chat-stream'
import { startMockUpstream, type MockUpstream } from '../../testing/mock-upstream'
import { TOKEN_SECRET, gatewayHarness, provider } from '../__fixtures__/gateway-harness'
import { MODEL_GATEWAY, type GatewayService } from '../gateway.service'
import { TokenSlots } from '../passthrough'
import { mintToken, type TokenPayload } from '../tokens'
import { ModelGatewayController } from './model-gateway.controller'
import { itPosix } from '../../testing/posix'

// Task 3.4: the pass-through send. Per-token cap and FIFO, the shared per-origin gate, streaming
// with redaction across chunks, upstream errors as gateway errors, the mid-stream liveness re-check.
// Timings are scaled down through the gateway's `passthrough` deps (45 s wait -> 800 ms).

const KEY = 'SENTINEL-6a1f0c55-send-key-0123456789'
const CHAT = '/api/ai/v1/chat/completions'
const MAX_WAIT_MS = 800
const RECHECK_MS = 200

interface Reply {
  status: number
  text: string
  headers: Record<string, unknown>
  /** Set when the connection broke before the response ended. */
  broken?: boolean
}

function post(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  opts: { signal?: AbortSignal; onData?: (s: string) => void } = {},
): Promise<Reply> {
  return new Promise((resolve) => {
    const r = httpRequest(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        agent: false,
        signal: opts.signal,
      },
      (res) => {
        let text = ''
        const done = (broken: boolean) =>
          resolve({ status: res.statusCode ?? 0, text, headers: res.headers, broken })
        res.setEncoding('utf8')
        res.on('data', (c: string) => {
          text += c
          opts.onData?.(c)
        })
        res.on('end', () => done(false))
        res.on('error', () => done(true))
        res.on('aborted', () => done(true))
      },
    )
    r.on('error', () => resolve({ status: 0, text: '', headers: {}, broken: true }))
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

describe('model gateway pass-through send', () => {
  let app: INestApplication
  let base: string
  let a: MockUpstream
  let b: MockUpstream
  let g: GatewayService
  const h = gatewayHarness()
  const live = new Set([7, 9])
  const logged: string[] = []

  const token = (over: Partial<TokenPayload> = {}) =>
    mintToken(TOKEN_SECRET, {
      k: 'attempt',
      a: 7,
      p: ['attempt-agent:opencode'],
      exp: Date.now() + 600_000,
      ...over,
    })
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` })
  const chat = (t: string, extra: Record<string, unknown> = {}, opts = {}) =>
    post(
      `${base}${CHAT}`,
      { model: 'attempt-agent:opencode', messages: [{ role: 'user', content: 'hi' }], ...extra },
      bearer(t),
      opts,
    )
  const ledger = () => (g as unknown as { ledger: { flush(): Promise<void> } }).ledger

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      })
      jest.spyOn(Logger, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      })
    }
    a = await startMockUpstream({ key: KEY })
    b = await startMockUpstream({ key: KEY })
    await h.addProvider(provider('up1', `${a.url}/v1`), KEY)
    await h.addProvider(provider('upB', `${b.url}/v1`), KEY)
    await h.route('attempt-agent:opencode', 'up1')
    await h.route('textgen:relay', 'up1')
    await h.route('inner-review', 'upB')
    g = await h.start(true, TOKEN_SECRET, {
      maxWaitMs: MAX_WAIT_MS,
      recheckMs: RECHECK_MS,
      retryAfterS: 1,
    })
    g.registerAttemptLiveness({ isLive: async (x) => live.has(x), running: async () => live.size })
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
    await a.close()
    await b.close()
    jest.restoreAllMocks()
  })

  beforeEach(async () => {
    await a.mode('ok')
    await b.mode('ok')
    a.requests.length = 0
    b.requests.length = 0
  })

  it('forwards a stream and settles one ok row with the tapped usage', async () => {
    const res = await chat(token(), { stream: true })
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toContain('text/event-stream')
    expect(res.text).toContain('DONE-stub')
    expect(a.requests).toHaveLength(1)
    expect(a.requests[0].body).toMatchObject({ model: 'm1', stream: true })
    await until(() => h.ledger().some((r) => r.outcome === 'ok' && r.tokensIn === 42))
    expect(g.inFlightCounts().attempt).toBe(0)
  })

  it('forwards /messages to <base>/v1/messages with the beta query, Anthropic usage booked', async () => {
    await h.addProvider(provider('cl1', a.url, { providerType: 'claude' }), KEY)
    await g.reload()
    await g.putRoute('attempt-agent:claude-code', 'cl1', 'm1', 'spec')
    const res = await post(
      `${base}/api/ai/v1/messages?beta=true`,
      { model: 'claude-x', max_tokens: 100, stream: true, messages: [] },
      {
        'x-api-key': token({ p: ['attempt-agent:claude-code'] }),
        'anthropic-version': '2023-06-01',
      },
    )
    expect(res.status).toBe(200)
    expect(res.text).toContain('message_stop')
    expect(a.requests[0]).toMatchObject({ path: '/v1/messages', body: { model: 'm1' } })
    expect(a.requests[0].headers['x-api-key']).toBe(KEY)
    await until(() =>
      h
        .ledger()
        .some((r) => r.outcome === 'ok' && r.callerRef === 'attempt:7' && r.providerId === 'cl1'),
    )
  })

  it('E4-4-4: 1 000 refused bodies of one token (n: 4) -> one coalesced row, mock untouched', async () => {
    const t = token()
    for (let i = 0; i < 1_000; i += 100) {
      await Promise.all(Array.from({ length: 100 }, () => chat(t, { n: 4 })))
    }
    expect(a.requests).toHaveLength(0)
    await ledger().flush()
    const rows = h.ledger().filter((r) => r.reason === 'token-scope' && r.detail?.includes('n 4'))
    expect(rows.length).toBeLessThanOrEqual(2)
    const counts = rows.map((r) => (JSON.parse(r.detail ?? '{}') as { count: number }).count)
    expect(counts.reduce((x, y) => x + y, 0)).toBe(1_000)
  }, 30_000)

  itPosix(
    'I-04 (5): 500 requests of one token -> <= 32 in the gate, <= 32 waiting, the rest 429, coalesced; interactive admitted',
    async () => {
      await a.mode('slow', { gapMs: 200, totalMs: 3_000 })
      const t = token()
      const gate = gateFor(new URL(a.url).origin)
      const slots = (
        g as unknown as { slots: { tokens: Map<string, { held: number; queue: [] }> } }
      ).slots.tokens
      let maxInGate = 0
      let maxHeld = 0
      let maxWaiting = 0
      const poll = setInterval(() => {
        maxInGate = Math.max(maxInGate, gate.inFlightCount)
        for (const s of slots.values()) {
          maxHeld = Math.max(maxHeld, s.held)
          maxWaiting = Math.max(maxWaiting, s.queue.length)
        }
      }, 5)
      const replies: Reply[] = []
      const flood = Array.from({ length: 500 }, () =>
        chat(t, { stream: true }).then((r) => replies.push(r)),
      )
      // The overflow is answered at once, the waiters at the 45 s (scaled) deadline.
      await until(() => replies.length >= 400)
      const interactive = g.text({ purpose: 'textgen:relay' }, { system: 's', userText: 'u' })
      await Promise.all(flood)
      clearInterval(poll)
      const limited = replies.filter((r) => r.status === 429)
      expect(limited).toHaveLength(468)
      expect(replies.filter((r) => r.status === 200)).toHaveLength(32)
      for (const r of limited) {
        expect(r.headers['retry-after']).toBe('1')
        expect(JSON.parse(r.text).error.code).toBe('rate-limited')
      }
      // Most were turned away at once (the FIFO was full), the rest after waiting their 45 s.
      const overflow = limited.filter((r) => r.text.includes('32 wait')).length
      expect(overflow).toBeGreaterThanOrEqual(400)
      expect(limited.filter((r) => r.text.includes('waited'))).toHaveLength(468 - overflow)
      expect([maxHeld, maxWaiting]).toEqual([32, 32])
      // The token's 32 plus the interactive in-process call.
      expect(maxInGate).toBeLessThanOrEqual(33)
      expect(
        a.requests.filter((r) => r.body && (r.body as { stream?: boolean }).stream),
      ).toHaveLength(33)
      expect((await interactive).text).toContain('DONE-stub')
      await ledger().flush()
      const rows = h.ledger().filter((r) => r.reason === 'rate-limited')
      expect(rows.length).toBeLessThanOrEqual(1)
      const counts = rows.map((r) => (JSON.parse(r.detail ?? '{}') as { count: number }).count)
      expect(counts.reduce((x, y) => x + y, 0)).toBe(468)
    },
    30_000,
  )

  it('I-04 (6) / disconnect: a full gate -> 429 after the wait, the client retries and completes; a client gone while waiting reaches no upstream', async () => {
    const c = await startMockUpstream({ key: KEY })
    process.env.MODEL_HTTP_MAX_IN_FLIGHT = '2'
    try {
      gateFor(new URL(c.url).origin)
    } finally {
      delete process.env.MODEL_HTTP_MAX_IN_FLIGHT
    }
    await h.addProvider(provider('upC', `${c.url}/v1`), KEY)
    await g.reload()
    await g.putRoute('textgen:relay', 'upC', 'm1', 'spec')
    try {
      await c.mode('slow', { gapMs: 100, totalMs: 1_500 })
      const t = token({ p: ['textgen:relay'] })
      const relay = (opts = {}) =>
        post(
          `${base}${CHAT}`,
          { model: 'textgen:relay', messages: [], stream: true },
          bearer(t),
          opts,
        )
      const holders = [relay(), relay()]
      await until(() => c.requests.length === 2)
      const gone = new AbortController()
      const leaving = relay({ signal: gone.signal })
      setTimeout(() => gone.abort(), 100)
      const waited = Date.now()
      const late = await relay()
      expect(late.status).toBe(429)
      expect(Date.now() - waited).toBeGreaterThanOrEqual(MAX_WAIT_MS - 50)
      expect(late.headers['retry-after']).toBe('1')
      await leaving
      // The client retries the 429 (chat-stream's rate-limit rule) and gets through once a slot is free.
      const retried = await chatText(
        { providerId: 'gw', baseUrl: `${base}/api/ai/v1`, apiModel: 'textgen:relay', apiKey: t },
        { system: 's', userText: 'u' },
        { callClass: 'batch', fetchFn: fetch },
      )
      expect(retried.text).toContain('DONE-stub')
      await Promise.all(holders)
      // Two holders, the retry; neither the disconnected nor the timed-out request was sent.
      expect(c.requests).toHaveLength(3)
    } finally {
      await g.putRoute('textgen:relay', 'up1', 'm1', 'spec')
      await c.close()
    }
  }, 30_000)

  it('R-80: a pass-through call and an in-process call hold slots of one gate', async () => {
    await a.mode('slow', { gapMs: 100, totalMs: 1_000 })
    const gate = gateFor(new URL(a.url).origin)
    const before = gate.inFlightCount
    const pass = chat(token(), { stream: true })
    await until(() => gate.inFlightCount === before + 1)
    const inproc = g.text({ purpose: 'textgen:relay' }, { system: 's', userText: 'u' })
    await until(() => gate.inFlightCount === before + 2)
    await Promise.all([pass, inproc])
    expect(gate.inFlightCount).toBe(before)
  })

  describe('K8: an upstream that echoes its key never shows it to the client', () => {
    let echo: Server
    beforeAll(async () => {
      echo = createServer((req, res) => {
        req.resume()
        req.on('end', () => {
          res.writeHead(401, { 'content-type': 'application/json', 'x-request-id': `id ${KEY}` })
          res.end(JSON.stringify({ error: { message: `invalid key ${KEY}` } }))
        })
      })
      await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r))
      const port = (echo.address() as AddressInfo).port
      await h.addProvider(provider('up401', `http://127.0.0.1:${port}/v1`), KEY)
      await g.reload()
    })
    afterAll(() => new Promise<void>((r) => echo.close(() => r())))

    it('a key split across SSE chunks, in an error event and in a header is redacted', async () => {
      await a.mode('key-echo')
      const res = await chat(token(), { stream: true })
      expect(res.status).toBe(200)
      expect(res.text).toContain('[REDACTED]')
      expect(res.text).toContain('data: [DONE]')
      expect(res.text + JSON.stringify(res.headers)).not.toContain(KEY)
      expect(res.text).not.toContain(KEY.slice(0, 12))
    })

    it('an upstream 401 echoing the key -> gateway error JSON, no key, provider blocked', async () => {
      await g.putRoute('textgen:relay', 'up401', 'm1', 'spec')
      try {
        const res = await post(
          `${base}${CHAT}`,
          { model: 'textgen:relay', messages: [] },
          bearer(token({ p: ['textgen:relay'] })),
        )
        expect(res.status).toBe(502)
        expect(JSON.parse(res.text).error.code).toBe('upstream-credential-rejected')
        expect(res.text + JSON.stringify(res.headers)).not.toContain(KEY)
        await until(() => h.ledger().some((r) => r.reason === 'status-401'))
        const row = h.ledger().find((r) => r.reason === 'status-401')!
        expect(row.outcome).toBe('error')
        expect(row.detail ?? '').not.toContain(KEY)
        expect(logged.join('\n')).not.toContain(KEY)
      } finally {
        await g.putRoute('textgen:relay', 'up1', 'm1', 'spec')
      }
    })
  })

  it('an attempt that ends mid-stream loses its stream within the re-check, row aborted', async () => {
    await a.mode('slow', { gapMs: 100, totalMs: 5_000 })
    let first = 0
    const started = Date.now()
    const pending = chat(
      token({ a: 9 }),
      { stream: true },
      { onData: () => (first ||= Date.now()) },
    )
    await until(() => first > 0)
    live.delete(9)
    try {
      const res = await pending
      expect(res.broken).toBe(true)
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(Date.now() - first).toBeLessThan(RECHECK_MS * 3 + 500)
      await until(() => h.ledger().some((r) => r.reason === 'attempt-ended'))
      expect(h.ledger().find((r) => r.reason === 'attempt-ended')!.outcome).toBe('aborted')
    } finally {
      live.add(9)
    }
  })

  it('I-09 (Pod): one token, route changed between two calls -> the second reaches B', async () => {
    const t = token({ p: ['textgen:relay'] })
    const relay = () => post(`${base}${CHAT}`, { model: 'textgen:relay', messages: [] }, bearer(t))
    expect((await relay()).status).toBe(200)
    await g.putRoute('textgen:relay', 'upB', 'm1', 'spec')
    try {
      expect((await relay()).status).toBe(200)
      expect([a.requests.length, b.requests.length]).toEqual([1, 1])
    } finally {
      await g.putRoute('textgen:relay', 'up1', 'm1', 'spec')
    }
  })

  it('Review Focus 4: the author moved onto the reviewer upstream -> not-independent 400, B never reached, booked', async () => {
    const reviewer = token({ r: 'review', p: ['inner-review'], ap: 'attempt-agent:opencode' })
    const lane = () =>
      post(`${base}${CHAT}`, { model: 'inner-review', messages: [] }, bearer(reviewer))
    expect((await lane()).status).toBe(200)
    expect(b.requests).toHaveLength(1)
    // The author's provider row is edited to point at the reviewer's upstream (the page's route
    // check cannot see a provider edit).
    const up1 = (await h.repo.list()).find((p) => p.id === 'up1')!
    await h.repo.upsert({ ...up1, baseUrl: `${b.url}/v1` })
    await g.reload()
    try {
      const res = await lane()
      expect(res.status).toBe(400)
      expect(JSON.parse(res.text).error.code).toBe('not-independent')
      expect(b.requests).toHaveLength(1)
      expect(h.ledger().at(-1)).toMatchObject({ outcome: 'refused', reason: 'not-independent' })
    } finally {
      await h.repo.upsert(up1)
      await g.reload()
    }
  })

  it('Review Focus 5 (scaled): 19 lanes on a slow bridge that only heartbeats stay alive under a short client idle bound', async () => {
    const lanes = 19
    const bridge = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.flushHeaders()
        const beat = setInterval(
          () =>
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: '.' } }] })}\n\n`),
          100,
        )
        setTimeout(() => {
          clearInterval(beat)
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'lane done' } }] })}\n\n`,
          )
          res.end('data: [DONE]\n\n')
        }, 1_200)
      })
    })
    await new Promise<void>((r) => bridge.listen(0, '127.0.0.1', r))
    const port = (bridge.address() as AddressInfo).port
    await h.addProvider(provider('brx', `http://127.0.0.1:${port}/v1`), KEY)
    await g.reload()
    await g.putRoute('inner-review', 'brx', 'm1', 'spec')
    try {
      const t = token({ r: 'review', p: ['inner-review'], ap: 'attempt-agent:opencode' })
      const out = await Promise.all(
        Array.from({ length: lanes }, () =>
          chatText(
            { providerId: 'gw', baseUrl: `${base}/api/ai/v1`, apiModel: 'inner-review', apiKey: t },
            { system: 's', userText: 'u' },
            { callClass: 'batch', fetchFn: fetch, idleMs: 400 },
          ),
        ),
      )
      expect(out.map((r) => r.text)).toEqual(Array.from({ length: lanes }, () => 'lane done'))
    } finally {
      await g.putRoute('inner-review', 'upB', 'm1', 'spec')
      await new Promise<void>((r) => bridge.close(() => r()))
    }
  }, 20_000)
})

describe('TokenSlots', () => {
  it('holds 32, queues 32 in order, overflows the rest; an aborted waiter leaves the queue', async () => {
    const slots = new TokenSlots()
    const held = await Promise.all(Array.from({ length: 32 }, () => slots.enter('t')))
    const order: number[] = []
    const gone = new AbortController()
    const waiting = Array.from({ length: 32 }, (_, i) =>
      slots.enter('t', i === 0 ? gone.signal : undefined).then((leave) => {
        order.push(i)
        return leave
      }),
    )
    await expect(slots.enter('t')).resolves.toBe('overflow')
    gone.abort()
    await expect(waiting[0]).rejects.toThrow()
    for (const leave of held) (leave as () => void)()
    const leaves = await Promise.all(waiting.slice(1))
    expect(order).toEqual(Array.from({ length: 31 }, (_, i) => i + 1))
    for (const leave of leaves) (leave as () => void)()
    expect(slots.size()).toBe(0)
  })
})
