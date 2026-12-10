import { Logger, type INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as realWait } from 'node:timers/promises'
import { gateFor } from '../model-http/call-gate'
import { chatText, DEFAULT_IDLE_MS, type ModelCallError } from '../model-http/chat-stream'
import { startBridgeMock, startBridgeRoute } from '../testing/bridge-mock'
import { startMockUpstream, type MockUpstream } from '../testing/mock-upstream'
import { tempDir } from '../testing/temp-dir'
import { TOKEN_SECRET, gatewayHarness, provider } from './__fixtures__/gateway-harness'
import { ModelGatewayController } from './api/model-gateway.controller'
import { MODEL_GATEWAY, type GatewayService } from './gateway.service'
import { mintToken, type TokenPayload } from './tokens'

// Task 3.7: the gateway scenario specs of the design (I-04 1-4, R-84, R-85, R-86). Slow by nature
// (about three minutes); run alone with --maxWorkers=1. The minute-long scenarios run on a virtual
// clock at 1:1 scale: every constant at its production value (bridge heartbeat 15 s, client idle
// 60 s, first output 180 s, gateway idle 60/120 s), jest's fake timers advanced in 100 ms steps
// while real loopback I/O drains between the steps. The others run in real time against the
// loopback mock upstream with the gateway's production timings.

const KEY = 'SENTINEL-37aa0c55-scenario-key-0123456789'
const BRIDGE_TOKEN = 'SENTINEL-bridge-token-37c0ffee'
const CHAT = '/api/ai/v1/chat/completions'

const quiet = () => {
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined)
    jest.spyOn(Logger, level).mockImplementation(() => undefined)
  }
}

async function listen(g: GatewayService): Promise<{ app: INestApplication; base: string }> {
  const moduleRef = await Test.createTestingModule({
    controllers: [ModelGatewayController],
    providers: [{ provide: MODEL_GATEWAY, useValue: g }],
  }).compile()
  const app = moduleRef.createNestApplication({ logger: false })
  app.setGlobalPrefix('api')
  await app.listen(0, '127.0.0.1')
  return { app, base: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}` }
}

const attemptToken = (over: Partial<TokenPayload> = {}) =>
  mintToken(TOKEN_SECRET, {
    k: 'attempt',
    a: 1,
    p: ['attempt-agent:opencode'],
    exp: Date.now() + 3_600_000,
    ...over,
  })

/** The reviewer token of attempt 7: the inner panel's lanes all share it. */
const reviewerToken = () =>
  attemptToken({ a: 7, r: 'review', p: ['inner-review'], ap: 'attempt-agent:opencode' })

const pct = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]
}

/**
 * Advances the fake clock in `stepMs` steps until `done()` or `maxMs` of virtual time passed,
 * letting real I/O (sockets, the bridge's files) settle for a real millisecond after every step.
 */
async function runClock(done: () => boolean, maxMs: number, stepMs = 100): Promise<number> {
  let t = 0
  while (!done() && t < maxMs) {
    await jest.advanceTimersByTimeAsync(stepMs)
    await realWait(1)
    t += stepMs
  }
  return t
}

/** Awaits `p` while the virtual clock runs; the fake-timer variant of a plain `await`. */
async function clocked<T>(p: Promise<T>, maxMs: number): Promise<T> {
  let done = false
  void p.then(
    () => (done = true),
    () => (done = true),
  )
  await runClock(() => done, maxMs)
  return p
}

/** A fetch that records, in clock time, the longest stretch its caller went without a byte. */
function byteWatch(): { fetchFn: typeof fetch; maxGapMs: () => number } {
  let maxGap = 0
  const fetchFn: typeof fetch = async (url, init) => {
    let last = Date.now()
    const tick = () => {
      const now = Date.now()
      maxGap = Math.max(maxGap, now - last)
      last = now
    }
    const res = await fetch(url, init)
    tick()
    const body = res.body!.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, c) {
          tick()
          c.enqueue(chunk)
        },
      }),
    )
    return new Response(body, { status: res.status, headers: res.headers })
  }
  return { fetchFn, maxGapMs: () => maxGap }
}

interface Reply {
  status: number
  text: string
  headers: Record<string, unknown>
  /** Clock time from sending to the first body byte. */
  ttfbMs: number
  /** The longest stretch without a byte, from sending to the end. */
  maxGapMs: number
  /** Clock time from sending to the end of the body. */
  totalMs: number
  broken: boolean
}

/** A raw POST, the way a Pod CLI streams: the body as it comes, with arrival times. */
function post(url: string, body: unknown, headers: Record<string, string>): Promise<Reply> {
  return new Promise((resolve) => {
    const sent = Date.now()
    let last = sent
    let ttfbMs = -1
    let maxGapMs = 0
    const r = httpRequest(
      url,
      { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, agent: false },
      (res) => {
        let text = ''
        const done = (broken: boolean) =>
          resolve({
            status: res.statusCode ?? 0,
            text,
            headers: res.headers,
            ttfbMs,
            maxGapMs,
            totalMs: Date.now() - sent,
            broken,
          })
        res.setEncoding('utf8')
        res.on('data', (c: string) => {
          const now = Date.now()
          if (ttfbMs < 0) ttfbMs = now - sent
          maxGapMs = Math.max(maxGapMs, now - last)
          last = now
          text += c
        })
        res.on('end', () => done(false))
        res.on('error', () => done(true))
        res.on('aborted', () => done(true))
      },
    )
    r.on('error', () =>
      resolve({
        status: 0,
        text: '',
        headers: {},
        ttfbMs,
        maxGapMs,
        totalMs: Date.now() - sent,
        broken: true,
      }),
    )
    r.end(JSON.stringify(body))
  })
}

const until = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('gateway scenarios on a 1:1 virtual clock', () => {
  let app: INestApplication
  let base: string
  let g: GatewayService
  const h = gatewayHarness()

  beforeAll(async () => {
    quiet()
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    g = await h.start(true, TOKEN_SECRET)
    g.registerAttemptLiveness({ isLive: async () => true, running: async () => 1 })
    ;({ app, base } = await listen(g))
  })

  afterAll(async () => {
    await app.close()
    await h.stopAll()
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  // I-04 (4), Review Focus 5. A round's 19 lanes under one reviewer token, each a Pod-side
  // `chatText` with its default timing (60 s idle, 180 s first output, no deadline), through the
  // pass-through to the real `ModelBridgeController` over a queue directory whose serving loop
  // answers 5 at a time, each `answerMs` after it took the request.
  const laneRound = async (answerMs: number) => {
    const dir = tempDir()
    const serving = startBridgeMock(dir, {
      concurrency: 5,
      delayMs: answerMs,
      answer: (r) => JSON.stringify({ verdict: 'pass', lane: r.user }),
    })
    const route = await startBridgeRoute(dir, BRIDGE_TOKEN)
    await h.addProvider(
      provider('bridge', route.url, {
        billing: 'free',
        toolsSupported: false,
        defaultModelId: 'sonnet',
        models: [{ modelId: 'sonnet', displayName: 'sonnet', enabled: true }],
      }),
      BRIDGE_TOKEN,
    )
    await g.reload()
    await g.putRoute('inner-review', 'bridge', 'sonnet', 'spec')
    const token = reviewerToken()
    const started = Date.now()
    const lanes = Array.from({ length: 19 }, (_, i) => {
      const watch = byteWatch()
      // Lanes differ in their prompt, as a real round's do (the bridge shares identical ones).
      const call = chatText(
        { providerId: 'gw', baseUrl: `${base}/api/ai/v1`, apiModel: 'inner-review', apiKey: token },
        { system: 'review', userText: `lane ${i}` },
        {
          callClass: 'batch',
          responseFormat: { name: 'verdict', schema: { type: 'object' } },
          fetchFn: watch.fetchFn,
        },
      ).then(
        (r) => ({ ok: true as const, text: r.text, at: Date.now() - started }),
        (e: ModelCallError) => ({
          ok: false as const,
          error: e.message,
          idle: e.idle === true,
          stalled: e.stalled === true,
          at: Date.now() - started,
        }),
      )
      return { call, watch }
    })
    let settled = 0
    for (const l of lanes) void l.call.then(() => settled++)
    await runClock(() => settled === 19, 4 * answerMs + 300_000)
    const out = await Promise.all(lanes.map((l) => l.call))
    serving.stop()
    await route.close()
    const rows = h.ledger().filter((r) => r.providerId === 'bridge')
    h.db.rows.clear()
    return {
      out,
      gaps: lanes.map((l) => l.watch.maxGapMs()),
      peak: serving.peak(),
      bridgeRequests: serving.requests.length,
      rows,
    }
  }

  it('I-04 (4): 19 lanes, the bridge answering 5 at a time after 145 s each -> all 19 complete, none idle or stalled, no 60 s without a byte', async () => {
    const r = await laneRound(145_000)
    expect(r.out.filter((o) => !o.ok)).toEqual([])
    expect(r.out.map((o) => (o.ok ? JSON.parse(o.text).lane : null)).sort()).toEqual(
      Array.from({ length: 19 }, (_, i) => `lane ${i}`).sort(),
    )
    // Four serving rounds: the last lanes finish after almost ten minutes.
    expect(Math.max(...r.out.map((o) => o.at))).toBeGreaterThanOrEqual(4 * 145_000)
    // The bridge's 15 s heartbeat reaches every client through the gateway.
    expect(Math.max(...r.gaps)).toBeLessThanOrEqual(15_000 + 500)
    expect(Math.max(...r.gaps)).toBeLessThan(DEFAULT_IDLE_MS)
    expect([r.peak, r.bridgeRequests]).toEqual([5, 19])
    expect(r.rows).toHaveLength(19)
    expect(r.rows.every((row) => row.outcome === 'ok')).toBe(true)
  }, 120_000)

  // The design's exact figure: 4 rounds x 150 s = 600 s, which is the bridge's own request deadline
  // (MODEL_BRIDGE_TIMEOUT_MS, unchanged by the gateway). Whether the fourth round's answers beat it
  // is decided by the bridge's 500 ms poll, so only what the gateway owns is asserted here: nothing
  // ends idle or stalled, no client goes 60 s without a byte, and a lane that does not complete
  // ends on the bridge's deadline.
  it('I-04 (4) at 150 s per answer: none idle or stalled; a lane that fails, fails on the bridge deadline', async () => {
    const r = await laneRound(150_000)
    console.log(
      `I-04 (4) at 150 s: ${r.out.filter((o) => o.ok).length}/19 complete, last at ` +
        `${Math.max(...r.out.map((o) => o.at))} ms, ${r.bridgeRequests} bridge requests, ` +
        `longest silence ${Math.max(...r.gaps)} ms`,
    )
    for (const o of r.out) {
      if (o.ok) continue
      expect([o.idle, o.stalled]).toEqual([false, false])
      expect(o.error).toContain('no answer before the deadline')
    }
    expect(r.out.filter((o) => o.ok).length).toBeGreaterThanOrEqual(15)
    expect(Math.max(...r.gaps)).toBeLessThan(DEFAULT_IDLE_MS)
    expect(r.rows.some((row) => row.reason === 'idle' || row.reason === 'stalled')).toBe(false)
  }, 120_000)

  it('R-85: a 240 s stream with 50 s gaps is not cut, neither at 60 s idle (inner-review) nor at 120 s (agent)', async () => {
    // Content every 50 s, the first after 50 s, the end at 240 s. Two of them: the route check
    // keeps a reviewer purpose and the author's purpose off one upstream.
    const gappy = () =>
      createServer((req, res) => {
        req.resume()
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.flushHeaders()
          let n = 0
          const beat = setInterval(() => {
            n++
            res.write(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `part${n} ` } }] })}\n\n`,
            )
          }, 50_000)
          setTimeout(() => {
            clearInterval(beat)
            res.write(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            )
            res.end('data: [DONE]\n\n')
          }, 240_000)
        })
      })
    const servers = [gappy(), gappy()]
    for (const [i, srv] of servers.entries()) {
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
      const port = (srv.address() as AddressInfo).port
      await h.addProvider(provider(`gappy${i}`, `http://127.0.0.1:${port}/v1`), KEY)
    }
    await g.reload()
    await g.putRoute('inner-review', 'gappy0', 'm1', 'spec')
    await g.putRoute('attempt-agent:opencode', 'gappy1', 'm1', 'spec')
    try {
      const started = Date.now()
      const watch = byteWatch()
      const lane = chatText(
        {
          providerId: 'gw',
          baseUrl: `${base}/api/ai/v1`,
          apiModel: 'inner-review',
          apiKey: reviewerToken(),
        },
        { system: 's', userText: 'u' },
        { callClass: 'batch', fetchFn: watch.fetchFn },
      )
      const agent = post(
        `${base}${CHAT}`,
        {
          model: 'attempt-agent:opencode',
          stream: true,
          messages: [{ role: 'user', content: 'u' }],
        },
        { authorization: `Bearer ${attemptToken()}` },
      )
      let done = 0
      void lane.then(
        () => done++,
        () => done++,
      )
      void agent.then(() => done++)
      await runClock(() => done === 2, 400_000)
      const text = (await lane).text
      const reply = await agent
      expect(text).toBe('part1 part2 part3 part4 ')
      expect(Date.now() - started).toBeGreaterThanOrEqual(240_000)
      expect(watch.maxGapMs()).toBeLessThanOrEqual(50_000 + 500)
      expect(reply).toMatchObject({ status: 200, broken: false })
      expect(reply.text).toContain('data: [DONE]')
      const rows = h.ledger().filter((r) => r.providerId?.startsWith('gappy'))
      expect(rows.map((r) => r.outcome)).toEqual(['ok', 'ok'])
    } finally {
      for (const srv of servers) await new Promise<void>((r) => srv.close(() => r()))
    }
  }, 120_000)
})

describe('gateway scenarios in real time', () => {
  let app: INestApplication
  let base: string
  let g: GatewayService
  const h = gatewayHarness()
  /** Per ledger row: purpose and class from the insert, wait from the settle. */
  const calls = new Map<string, { purpose: string; callClass: string; waitMs?: number }>()
  let upstreams = 0
  const opened: MockUpstream[] = []

  beforeAll(async () => {
    quiet()
    const query = h.db.pool.query as unknown as (sql: string, p?: unknown[]) => Promise<unknown>
    ;(h.db.pool as { query: unknown }).query = async (sql: string, p: unknown[] = []) => {
      const s = sql.trim()
      if (s.startsWith('insert into ai_call'))
        calls.set(p[0] as string, { purpose: p[3] as string, callClass: p[10] as string })
      if (s.startsWith('update ai_call set duration_ms')) {
        const c = calls.get(p[0] as string)
        if (c) c.waitMs = p[2] as number
      }
      return query(sql, p)
    }
    g = await h.start(true, TOKEN_SECRET)
    g.registerAttemptLiveness({ isLive: async () => true, running: async () => 8 })
    ;({ app, base } = await listen(g))
  })

  afterAll(async () => {
    await app.close()
    await h.stopAll()
    for (const m of opened) await m.close()
    jest.restoreAllMocks()
  })

  /** A new mock upstream (so a new per-origin gate at its full limit) carrying both purposes. */
  async function freshUpstream(): Promise<{ mock: MockUpstream; id: string }> {
    const mock = await startMockUpstream({ key: KEY })
    opened.push(mock)
    const id = `up${++upstreams}`
    await h.addProvider(provider(id, `${mock.url}/v1`), KEY)
    await g.reload()
    await g.putRoute('attempt-agent:opencode', id, 'm1', 'spec')
    await g.putRoute('textgen:relay', id, 'm1', 'spec')
    return { mock, id }
  }

  /** `n` Pod streams spread over attempts 1..7: one token holds at most 32 gate slots. */
  const batch = (from: number, n: number): Promise<Reply>[] =>
    Array.from({ length: n }, (_, k) => {
      const i = from + k
      return post(
        `${base}${CHAT}`,
        {
          model: 'attempt-agent:opencode',
          stream: true,
          messages: [{ role: 'user', content: `batch ${i}` }],
        },
        { authorization: `Bearer ${attemptToken({ a: 1 + (i % 7) })}` },
      )
    })

  const interactive = (label: string) =>
    g.text({ purpose: 'textgen:relay' }, { system: 's', userText: label })

  const userOf = (r: MockUpstream['requests'][number]) =>
    ((r.body as { messages?: { role: string; content: string }[] }).messages ?? []).find(
      (m) => m.role === 'user',
    )?.content ?? ''

  const interactiveWaits = () =>
    [...calls.values()]
      .filter((c) => c.purpose === 'textgen:relay' && c.waitMs !== undefined)
      .map((c) => c.waitMs!)

  it('I-04 (1): 200 Pod streams saturate the gate; interactive calls are the next dispatches, queue wait p99 <= 1 s', async () => {
    const { mock } = await freshUpstream()
    await mock.mode('slow', { gapMs: 1_000, totalMs: 15_000 })
    calls.clear()
    const streams = batch(0, 200)
    // 192 = the batch share of the default limit of 200 (8 kept for interactive); 8 wait.
    await until(() => mock.requests.length === 192)
    await realWait(200)
    expect(mock.requests).toHaveLength(192)
    const asked = Array.from({ length: 8 }, (_, i) => interactive(`interactive ${i}`))
    await until(() => mock.requests.length === 200)
    // The next eight dispatches are the eight interactive calls, ahead of the eight queued streams.
    expect(mock.requests.slice(192).map(userOf).sort()).toEqual(
      Array.from({ length: 8 }, (_, i) => `interactive ${i}`),
    )
    for (const r of await Promise.all(asked)) expect(r.text).toContain('DONE-stub')
    const replies = await Promise.all(streams)
    expect(replies.filter((r) => r.status !== 200)).toEqual([])
    await until(() => interactiveWaits().length === 8)
    const waits = interactiveWaits()
    console.log(`I-04 (1): interactive wait_ms p99 ${pct(waits, 99)} (all: ${waits.join(', ')})`)
    expect(pct(waits, 99)).toBeLessThanOrEqual(1_000)
  }, 60_000)

  // I-04 (2) and (3): streams in flight, the upstream answers one 429, then an interactive call.
  // Without Retry-After the gate pauses for its first jittered backoff (<= 1 s); with
  // `retry-after: 30` it pauses 30 s for both classes and the interactive call goes first after it.
  // The 30 s variants run on jest's fake clock (gate pause, mock stream gaps, ledger wait_ms all
  // read it), advanced in 100 ms steps while loopback I/O drains: the same assertions in seconds.
  const throttled = async (inFlight: number, retryAfter?: number) => {
    const virtual = retryAfter !== undefined
    if (virtual) {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    }
    try {
      const wait = async (cond: () => boolean, ms: number): Promise<void> => {
        if (!virtual) return until(cond, ms)
        await runClock(cond, ms)
        if (!cond()) throw new Error('condition not met in virtual time')
      }
      const settle = <T>(p: Promise<T>, ms: number): Promise<T> => (virtual ? clocked(p, ms) : p)
      const { mock } = await freshUpstream()
      const slow = { gapMs: 1_000, totalMs: retryAfter === undefined ? 15_000 : 34_000 }
      await mock.mode('slow', slow)
      calls.clear()
      const gate = gateFor(new URL(mock.url).origin)
      const streams = batch(0, inFlight)
      await wait(() => mock.requests.length === inFlight, 10_000)
      await mock.mode('status-429', retryAfter === undefined ? {} : { retryAfter })
      const limited = await settle(batch(inFlight, 1)[0], 10_000)
      expect(limited.status).toBe(429)
      await mock.mode('slow', slow)
      // The cut leaves the batch share below what is in flight: further streams queue.
      expect(gate.currentLimit).toBe(Math.floor(Math.min(200, inFlight + 1) / 2))
      // (2): the rest of the 200; (3): one stream that the interactive call must overtake.
      const queued = batch(inFlight + 1, inFlight > 100 ? 200 - inFlight - 1 : 1)
      await realWait(100)
      const arrivals = mock.requests.length
      const asked = Date.now()
      const call = interactive('interactive after 429')
      await wait(() => mock.requests.length > arrivals, 35_000)
      const dispatchMs = Date.now() - asked
      // The interactive call is the next dispatch; nothing went out during the pause.
      expect(userOf(mock.requests[arrivals])).toBe('interactive after 429')
      // The interactive call streams like the others (34 s on the slow mock).
      expect((await settle(call, 60_000)).text).toContain('DONE-stub')
      await settle(Promise.all([...streams, ...queued]), 120_000)
      await wait(() => interactiveWaits().length === 1, 10_000)
      const waitMs = interactiveWaits()[0]
      console.log(
        `I-04 (${inFlight > 100 ? 2 : 3}) ${inFlight} in flight, retry-after ${retryAfter ?? 'none'}: ` +
          `interactive dispatched after ${dispatchMs} ms${virtual ? ' (virtual clock)' : ''}, ` +
          `ledger wait_ms ${waitMs}, limit ${gate.currentLimit}`,
      )
      return { dispatchMs, waitMs }
    } finally {
      if (virtual) jest.useRealTimers()
    }
  }

  it('I-04 (2): 191 streams of 7 tokens in flight + 8 queued, one 429 without Retry-After -> interactive dispatched <= 1 s', async () => {
    const r = await throttled(191)
    expect(r.dispatchMs).toBeLessThanOrEqual(1_000)
    expect(r.waitMs).toBeLessThanOrEqual(1_000)
  }, 60_000)

  it('I-04 (2): the same with retry-after: 30 -> the pause holds both classes, interactive dispatched at its end + <= 1 s', async () => {
    const r = await throttled(191, 30)
    expect(r.dispatchMs).toBeGreaterThanOrEqual(29_000)
    expect(r.dispatchMs).toBeLessThanOrEqual(31_000)
  }, 90_000)

  it('I-04 (3): 50 long streams, one 429 without Retry-After -> interactive is the next dispatch, <= 1 s', async () => {
    const r = await throttled(50)
    expect(r.dispatchMs).toBeLessThanOrEqual(1_000)
  }, 60_000)

  it('I-04 (3): the same with retry-after: 30 -> interactive dispatched at the pause end + <= 1 s', async () => {
    const r = await throttled(50, 30)
    expect(r.dispatchMs).toBeGreaterThanOrEqual(29_000)
    expect(r.dispatchMs).toBeLessThanOrEqual(31_000)
  }, 90_000)

  it('R-84: 100 calls direct vs via the gateway, p95 time to first byte differs by <= 100 ms', async () => {
    const { mock } = await freshUpstream()
    const body = (i: number) => ({
      model: 'attempt-agent:opencode',
      stream: true,
      messages: [{ role: 'user', content: `ttfb ${i}` }],
    })
    const direct: number[] = []
    const via: number[] = []
    const token = attemptToken()
    for (let i = -5; i < 100; i++) {
      const d = await post(`${mock.url}/v1/chat/completions`, body(i), {
        authorization: `Bearer ${KEY}`,
      })
      const v = await post(`${base}${CHAT}`, body(i), { authorization: `Bearer ${token}` })
      expect([d.status, v.status]).toEqual([200, 200])
      if (i < 0) continue // warm-up
      direct.push(d.ttfbMs)
      via.push(v.ttfbMs)
    }
    const delta = pct(via, 95) - pct(direct, 95)
    console.log(
      `R-84: p95 TTFB direct ${pct(direct, 95)} ms, via gateway ${pct(via, 95)} ms, delta ${delta} ms`,
    )
    expect(delta).toBeLessThanOrEqual(100)
  }, 60_000)

  it('R-86: 200 concurrent streams through the pass-through, no errors, chunks unbuffered, RSS growth bounded', async () => {
    const { mock, id } = await freshUpstream()
    await mock.mode('slow', { gapMs: 200, totalMs: 3_000 })
    const rss0 = process.memoryUsage().rss
    let peak = rss0
    const poll = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 50)
    const before = h.ledger().filter((r) => r.providerId === id).length
    const replies = await Promise.all(batch(0, 200))
    clearInterval(poll)
    expect(replies.filter((r) => r.status !== 200 || r.broken)).toEqual([])
    for (const r of replies) expect(r.text).toContain('data: [DONE]')
    // Unbuffered: the first chunk reaches the client long before the 3 s stream ends. Measured
    // against each reply's own end, not a wall-clock bound, so load slows both ends alike: a buffered
    // pass-through hands the whole body over at once (first byte ~ end), an unbuffered one spreads it
    // over the stream, so the median stretch from first byte to end stays above half the stream.
    const firstByteToEnd = pct(
      replies.map((r) => r.totalMs - r.ttfbMs),
      50,
    )
    console.log(`R-86: median first byte to end ${firstByteToEnd} ms of a 3 000 ms stream`)
    expect(firstByteToEnd).toBeGreaterThanOrEqual(1_500)
    await until(
      () =>
        h.ledger().filter((r) => r.providerId === id && r.outcome === 'ok').length === before + 200,
    )
    const growthMb = Math.round((peak - rss0) / 2 ** 20)
    console.log(
      `R-86: RSS ${Math.round(rss0 / 2 ** 20)} MiB -> peak ${Math.round(peak / 2 ** 20)} MiB (+${growthMb} MiB) for 200 streams`,
    )
    expect(growthMb).toBeLessThan(256)
  }, 60_000)
})
