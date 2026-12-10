import { CallGate } from './call-gate'
import {
  ModelCallError,
  chatStream,
  chatText,
  parseChatSse,
  retryAfterMs,
  type ChatOptions,
} from './chat-stream'
import type { HttpModelRoute } from './route'

const KEY = 'sk-secret-key-123456'
const quiet = { log: jest.fn(), warn: jest.fn(), debug: jest.fn() }
const enc = new TextEncoder()
let n = 0

function route(): HttpModelRoute {
  return { providerId: 't', baseUrl: 'https://t.example/v1/', apiModel: `m${++n}`, apiKey: KEY }
}

const data = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`
const delta = (content: string): string => data({ choices: [{ delta: { content } }] })
const DONE = 'data: [DONE]\n\n'

/** A streaming Response over `chunks`; `gapMs` between chunks; errors when `signal` aborts. */
function streamResponse(
  chunks: string[],
  init: { signal?: AbortSignal | null; gapMs?: number; forever?: boolean } = {},
): Response {
  let timer: NodeJS.Timeout | undefined
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const fail = (): void => {
        clearTimeout(timer)
        controller.error(new Error('aborted'))
      }
      if (init.signal?.aborted) return fail()
      init.signal?.addEventListener('abort', fail, { once: true })
      let i = 0
      const next = (): void => {
        if (i >= chunks.length) {
          if (!init.forever) controller.close()
          return
        }
        controller.enqueue(enc.encode(chunks[i++]))
        timer = setTimeout(next, init.gapMs ?? 0)
      }
      next()
    },
    cancel() {
      clearTimeout(timer)
    },
  })
  return new Response(body, { status: 200 })
}

const errorResponse = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers })

type Script = (init: RequestInit, call: number) => Response | Promise<Response>

function setup(script: Script, extra: Partial<ChatOptions> = {}) {
  const gate = new CallGate('t', { max: 4, reserve: 0, adaptive: true }, { logger: quiet })
  const calls: { url: string; init: RequestInit }[] = []
  const fetchFn = jest.fn(async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return script(init ?? {}, calls.length)
  }) as unknown as typeof fetch
  const sleep = jest.fn(async () => undefined)
  const opts: ChatOptions = { callClass: 'interactive', fetchFn, gate, sleep, ...extra }
  return { gate, calls, fetchFn, sleep, opts }
}

const input = { system: 'sys', userText: 'hello' }

async function collect(it: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = []
  for await (const d of it) out.push(d)
  return out
}

const reject = async (p: Promise<unknown>): Promise<ModelCallError> => {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(ModelCallError)
    return err as ModelCallError
  }
  throw new Error('expected a rejection')
}

describe('parseChatSse', () => {
  it('parses data lines across chunk boundaries and stops at [DONE]', async () => {
    const parts = [
      'data: {"a"',
      ':1}\n\n: comment\n\ndata: {"b":2}\n',
      'data: [DONE]\n',
      'data: {"c":3}\n',
    ]
    async function* body(): AsyncIterable<Uint8Array> {
      for (const p of parts) yield enc.encode(p)
    }
    const out: unknown[] = []
    for await (const ev of parseChatSse(body())) out.push(ev.data)
    expect(out).toEqual([{ a: 1 }, { b: 2 }])
  })
})

describe('chatStream request and stream', () => {
  it('posts the documented request', async () => {
    const s = setup(() => streamResponse([delta('hi'), DONE]))
    const r = route()
    await collect(
      chatStream(r, input, {
        ...s.opts,
        maxTokens: 50,
        responseFormat: { name: 'verdict', schema: { type: 'object' } },
      }),
    )
    const { url, init } = s.calls[0]
    expect(url).toBe('https://t.example/v1/chat/completions')
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
    })
    expect(JSON.parse(init.body as string)).toEqual({
      model: r.apiModel,
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hello' },
      ],
      max_tokens: 50,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'verdict', strict: false, schema: { type: 'object' } },
      },
    })
  })

  it('names the asking agent to the model bridge, and to no other provider', async () => {
    const s = setup(() => streamResponse([delta('ok'), DONE]))
    const asked = { ...input, purpose: 'agent:ui-ux' }
    await chatText({ ...route(), providerId: 'bridge' }, asked, s.opts)
    await chatText(route(), asked, s.opts)
    expect(JSON.parse(s.calls[0].init.body as string).metadata).toEqual({ purpose: 'agent:ui-ux' })
    expect(JSON.parse(s.calls[1].init.body as string).metadata).toBeUndefined()
  })

  it('yields content only, ignoring reasoning and comments, across split chunks', async () => {
    const whole = delta('Hel') + data({ choices: [{ delta: { reasoning: 'thinking' } }] })
    const s = setup(() =>
      streamResponse([
        ': OPENROUTER PROCESSING\n\n',
        whole.slice(0, 20),
        whole.slice(20),
        delta('lo'),
        DONE,
      ]),
    )
    expect(await collect(chatStream(route(), input, s.opts))).toEqual(['Hel', 'lo'])
  })

  it('chatText returns the text, usage, cached tokens and finish reason', async () => {
    const s = setup(() =>
      streamResponse([
        delta('a'),
        delta('b'),
        data({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        data({
          choices: [],
          usage: {
            prompt_tokens: 7,
            completion_tokens: 3,
            prompt_tokens_details: { cached_tokens: 5 },
          },
        }),
        DONE,
      ]),
    )
    expect(await chatText(route(), input, s.opts)).toEqual({
      text: 'ab',
      finishReason: 'stop',
      usage: { promptTokens: 7, completionTokens: 3, cachedTokens: 5 },
    })
  })
})

describe('response_format fallback', () => {
  const responseFormat = { name: 'v', schema: {} }

  it('resends once without it on 400 and remembers per model', async () => {
    const s = setup((init, call) =>
      call === 1
        ? errorResponse(400, '{"error":{"message":"no format"}}')
        : streamResponse([delta('ok'), DONE]),
    )
    const r = route()
    expect((await chatText(r, input, { ...s.opts, responseFormat })).text).toBe('ok')
    expect(s.calls).toHaveLength(2)
    expect(JSON.parse(s.calls[0].init.body as string).response_format).toBeDefined()
    expect(JSON.parse(s.calls[1].init.body as string).response_format).toBeUndefined()
    await chatText(r, input, { ...s.opts, responseFormat })
    expect(s.calls).toHaveLength(3)
    expect(JSON.parse(s.calls[2].init.body as string).response_format).toBeUndefined()
  })
})

describe('response_format fallback, the edges', () => {
  const responseFormat = { name: 'v', schema: {} }

  it('remembers nothing when the request fails without the format too', async () => {
    const s = setup((_i, call) =>
      call <= 2
        ? errorResponse(400, '{"error":{"message":"context too long"}}')
        : streamResponse([delta('ok'), DONE]),
    )
    const r = route()
    const err = await reject(chatText(r, input, { ...s.opts, responseFormat }))
    expect(err.status).toBe(400)
    expect(s.calls).toHaveLength(2)
    await chatText(r, input, { ...s.opts, responseFormat })
    expect(JSON.parse(s.calls[2].init.body as string).response_format).toBeDefined()
  })

  it('does not resend once output has started', async () => {
    const s = setup(() =>
      streamResponse([delta('part'), data({ error: { code: 400, message: 'bad' } })]),
    )
    const err = await reject(chatText(route(), input, { ...s.opts, responseFormat }))
    expect(err.outputStarted).toBe(true)
    expect(s.calls).toHaveLength(1)
  })
})

describe('retries', () => {
  it('does not retry a stream that broke after the headers, even before any output', async () => {
    const s = setup(() => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(': OPENROUTER PROCESSING\n\n'))
          setTimeout(() => controller.error(new Error('socket hang up')), 5)
        },
      })
      return new Response(body, { status: 200 })
    })
    const err = await reject(chatText(route(), input, s.opts))
    expect(err.connectFailed).toBe(false)
    expect(err.retryable).toBe(false)
    expect(err.message).toContain('the stream broke')
    expect(s.calls).toHaveLength(1)
  })

  it('does not count rate-limited attempts toward the five', async () => {
    const s = setup((_i, call) =>
      call <= 7
        ? errorResponse(429, 'slow down', { 'retry-after': '0' })
        : streamResponse([delta('ok'), DONE]),
    )
    expect((await chatText(route(), input, s.opts)).text).toBe('ok')
    expect(s.calls).toHaveLength(8)
  })

  it('ends a call a provider keeps rate limiting', async () => {
    const s = setup(() => errorResponse(429, 'quota', { 'retry-after': '0' }))
    const err = await reject(chatText(route(), input, s.opts))
    expect(err.rateLimited).toBe(true)
    expect(s.calls).toHaveLength(20)
  })

  it('retries a 429 after Retry-After 0, halves the gate limit, then succeeds', async () => {
    const s = setup((_i, call) =>
      call === 1
        ? errorResponse(429, 'slow down', { 'retry-after': '0' })
        : streamResponse([delta('ok'), DONE]),
    )
    expect((await chatText(route(), input, s.opts)).text).toBe('ok')
    expect(s.calls).toHaveLength(2)
    // 4 -> 2 on the rate limit; a success adds 1/limit, so one success does not reach 3
    expect(s.gate.currentLimit).toBe(2)
    expect(s.sleep).not.toHaveBeenCalled()
  })

  it('backs off between 502s', async () => {
    const s = setup((_i, call) =>
      call < 3 ? errorResponse(502, 'bad gateway') : streamResponse([delta('ok'), DONE]),
    )
    expect((await chatText(route(), input, s.opts)).text).toBe('ok')
    expect(s.sleep).toHaveBeenCalledTimes(2)
  })

  it('gives up after five 503s', async () => {
    const s = setup(() => errorResponse(503, 'unavailable'))
    const err = await reject(chatText(route(), input, s.opts))
    expect(err.status).toBe(503)
    expect(s.calls).toHaveLength(5)
  })

  it('retries an in-stream error before any output', async () => {
    const s = setup((_i, call) =>
      call === 1
        ? streamResponse([data({ error: { code: 502, message: 'upstream' } })])
        : streamResponse([delta('ok'), DONE]),
    )
    expect((await chatText(route(), input, s.opts)).text).toBe('ok')
    expect(s.calls).toHaveLength(2)
  })

  it('throws, without a retry, on an in-stream error after content', async () => {
    const s = setup(() =>
      streamResponse([delta('partial'), data({ error: { code: 502, message: 'upstream' } })]),
    )
    const err = await reject(chatText(route(), input, s.opts))
    expect(err.outputStarted).toBe(true)
    expect(err.status).toBe(502)
    expect(s.calls).toHaveLength(1)
  })

  it('does not retry a 401 and never leaks the key', async () => {
    const s = setup(() =>
      errorResponse(401, JSON.stringify({ error: { message: `bad key ${KEY}` } })),
    )
    const err = await reject(chatText(route(), input, s.opts))
    expect(s.calls).toHaveLength(1)
    expect(err.message).toContain('t 401')
    expect(err.message).not.toContain(KEY)
  })
})

describe('time bounds and aborts', () => {
  it('retries a stream that keeps alive but produces no output within firstOutputMs', async () => {
    const comments = Array.from({ length: 100 }, () => ': OPENROUTER PROCESSING\n\n')
    const s = setup(
      (init, call) =>
        call === 1
          ? streamResponse(comments, { signal: init.signal, gapMs: 10, forever: true })
          : streamResponse([delta('ok'), DONE]),
      { firstOutputMs: 60 },
    )
    expect((await chatText(route(), input, s.opts)).text).toBe('ok')
    expect(s.calls).toHaveLength(2)
    expect(s.sleep).toHaveBeenCalledTimes(1)
  })

  it('counts reasoning as output, so a model thinking aloud is not stalled', async () => {
    const thinking = Array.from({ length: 10 }, () =>
      data({ choices: [{ delta: { reasoning: '.' } }] }),
    )
    const s = setup(() => streamResponse([...thinking, delta('done'), DONE], { gapMs: 15 }), {
      firstOutputMs: 60,
    })
    expect((await chatText(route(), input, s.opts)).text).toBe('done')
    expect(s.calls).toHaveLength(1)
  })

  it('fails an idle attempt once, without a retry', async () => {
    const s = setup((init) => streamResponse([], { signal: init.signal, forever: true }))
    const err = await reject(chatText(route(), input, { ...s.opts, idleMs: 50 }))
    expect(err.idle).toBe(true)
    expect(s.calls).toHaveLength(1)
    expect(s.gate.inFlightCount).toBe(0)
  })

  it('enforces the deadline even while comments keep the stream alive', async () => {
    const s = setup((init) =>
      streamResponse(Array<string>(100).fill(': ping\n\n'), { signal: init.signal, gapMs: 10 }),
    )
    const err = await reject(chatText(route(), input, { ...s.opts, deadlineMs: 50 }))
    expect(err.timedOut).toBe(true)
    expect(s.calls).toHaveLength(1)
  })

  it('reports a caller abort and does not retry', async () => {
    const ctl = new AbortController()
    const s = setup((init) => streamResponse([], { signal: init.signal, forever: true }))
    const p = chatText(route(), input, { ...s.opts, signal: ctl.signal })
    setTimeout(() => ctl.abort(), 20)
    const err = await reject(p)
    expect(err.aborted).toBe(true)
    expect(s.calls).toHaveLength(1)
  })

  it('aborts the request and frees the slot when the consumer walks away', async () => {
    let seen: AbortSignal | null | undefined
    const s = setup((init) => {
      seen = init.signal
      return streamResponse([delta('first'), delta('second'), DONE], {
        signal: init.signal,
        gapMs: 5,
      })
    })
    for await (const d of chatStream(route(), input, s.opts)) {
      expect(d).toBe('first')
      break
    }
    expect(seen?.aborted).toBe(true)
    expect(s.gate.inFlightCount).toBe(0)
  })

  it('lets a slow-but-alive stream outlive the idle bound', async () => {
    const chunks = Array.from({ length: 10 }, (_, i) => delta(String(i))).concat(DONE)
    const s = setup((init) => streamResponse(chunks, { signal: init.signal, gapMs: 20 }))
    const text = (await chatText(route(), input, { ...s.opts, idleMs: 50 })).text
    expect(text).toBe('0123456789')
  })
})

describe('retryAfterMs', () => {
  it('reads seconds, HTTP dates and garbage', () => {
    expect(retryAfterMs('2')).toBe(2000)
    const now = Date.parse('2026-10-10T10:00:00Z')
    expect(retryAfterMs(new Date(now + 3000).toUTCString(), now)).toBe(3000)
    expect(retryAfterMs(new Date(now - 3000).toUTCString(), now)).toBe(0)
    expect(retryAfterMs('soon')).toBeUndefined()
    expect(retryAfterMs(null)).toBeUndefined()
  })
})
