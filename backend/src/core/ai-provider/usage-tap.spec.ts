import { startMockUpstream, type MockUpstream } from '../testing/mock-upstream'
import { createUsageTap, settleUsage, type SettleFacts, type UsageWire } from './usage-tap'

const sse = (...events: unknown[]): string =>
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')
const facts = (over: Partial<SettleFacts> = {}): SettleFacts => ({
  inputChars: 400,
  estimate: true,
  billing: 'paid',
  price: null,
  ...over,
})

function feed(wire: UsageWire, body: string, size = body.length) {
  const tap = createUsageTap(wire)
  const buf = Buffer.from(body)
  for (let i = 0; i < buf.length; i += size) tap.onChunk(buf.subarray(i, i + size))
  return tap
}

const openaiUsage = (extra: Record<string, unknown> = {}) => ({
  choices: [],
  usage: { prompt_tokens: 100, completion_tokens: 20, ...extra },
})
const anthropicStream = (delta: unknown, start: unknown = { input_tokens: 10, output_tokens: 1 }) =>
  sse(
    { type: 'message_start', message: { usage: start } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } },
    { type: 'message_delta', usage: delta },
  )

describe('usage tap', () => {
  it('I-07: a duplicated usage chunk is counted once, last wins (both wires)', () => {
    const dup = sse(openaiUsage(), openaiUsage())
    expect(feed('openai', dup).result()).toEqual({ in: 100, out: 20, cached: 0 })
    const d = { output_tokens: 7 }
    expect(
      feed(
        'anthropic',
        anthropicStream(d).replace(/(data: .*message_delta.*\n\n)/, '$1$1'),
      ).result(),
    ).toEqual({
      in: 10,
      out: 7,
      cached: 0,
    })
  })

  it('last usage chunk wins over an earlier one', () => {
    const body = sse({ usage: { prompt_tokens: 5, completion_tokens: 1 } }, openaiUsage())
    expect(feed('openai', body).result()).toMatchObject({ in: 100, out: 20 })
  })

  it('I-08: missing, NaN and negative usage give no result (the estimate takes over)', () => {
    expect(feed('openai', sse({ choices: [] })).result()).toBeNull()
    expect(
      feed('openai', 'data: {"usage":{"prompt_tokens":"NaN","completion_tokens":null}}\n').result(),
    ).toBeNull()
    expect(
      feed('openai', sse({ usage: { prompt_tokens: -1, completion_tokens: 3 } })).result(),
    ).toBeNull()
    expect(feed('anthropic', anthropicStream({ output_tokens: -4 })).result()).toBeNull()
    // a stream cut before message_delta
    const cut = sse({
      type: 'message_start',
      message: { usage: { input_tokens: 10, output_tokens: 1 } },
    })
    expect(feed('anthropic', cut).result()).toBeNull()
  })

  it('SSE lines split across chunks parse, down to one byte at a time', () => {
    const body = sse(
      { choices: [{ delta: { content: 'abcd' } }] },
      openaiUsage({ prompt_tokens_details: { cached_tokens: 30 } }),
    )
    const tap = feed('openai', body, 1)
    expect(tap.result()).toEqual({ in: 100, out: 20, cached: 30 })
    expect(tap.contentChars()).toBe(4)
    expect(feed('anthropic', anthropicStream({ output_tokens: 7 }), 3).result()).toMatchObject({
      out: 7,
    })
  })

  it('OpenAI tool-call arguments count as output characters (a tool-only turn is not silent)', () => {
    const call = (args: string) => ({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args } }] } }],
    })
    expect(feed('openai', sse(call('{"pa'), call('th":1}')), 5).contentChars()).toBe(10)
  })

  it('Anthropic: input and cache from message_start, output from the last message_delta', () => {
    const start = {
      input_tokens: 10,
      output_tokens: 1,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 5,
    }
    const tap = feed('anthropic', anthropicStream({ output_tokens: 7 }, start))
    expect(tap.result()).toEqual({ in: 65, out: 7, cached: 50 })
    expect(tap.contentChars()).toBe(5)
  })

  it('a non-stream JSON body (one line) is read on both wires', () => {
    const o = JSON.stringify({
      choices: [{ message: { content: 'abc' } }],
      usage: { prompt_tokens: 3, completion_tokens: 2, cost: 0.5 },
    })
    const t = feed('openai', o)
    expect(t.result()).toEqual({ in: 3, out: 2, cached: 0, costUsd: 0.5 })
    expect(t.contentChars()).toBe(3)
    const a = JSON.stringify({
      type: 'message',
      content: [{ type: 'text', text: 'xy' }],
      usage: { input_tokens: 4, output_tokens: 6 },
    })
    const ta = feed('anthropic', a)
    expect(ta.result()).toEqual({ in: 4, out: 6, cached: 0 })
    expect(ta.contentChars()).toBe(2)
  })

  it('does not buffer a runaway line', () => {
    const tap = createUsageTap('openai')
    tap.onChunk(Buffer.alloc(2 * 1024 * 1024, 'a'))
    tap.onChunk(Buffer.from(`data: ${JSON.stringify(openaiUsage())}\n`))
    expect(tap.result()).toMatchObject({ in: 100 })
  })

  describe('against the mock upstream (P-7)', () => {
    let mock: MockUpstream
    beforeAll(async () => {
      mock = await startMockUpstream()
    })
    afterAll(async () => mock.close())

    it.each([
      [
        'openai',
        '/v1/chat/completions',
        { model: 'm', stream: true, stream_options: { include_usage: true }, messages: [] },
      ],
      ['anthropic', '/v1/messages', { model: 'm', stream: true, max_tokens: 10, messages: [] }],
    ] as const)(
      '%s: tapped totals equal the mock scripted usage 42/7',
      async (wire, path, body) => {
        const res = await fetch(`${mock.url}${path}`, {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        })
        const tap = createUsageTap(wire)
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>)
          tap.onChunk(Buffer.from(chunk))
        expect(tap.result()).toMatchObject({ in: 42, out: 7 })
      },
    )

    it('duplicate-usage mode still counts once', async () => {
      await mock.mode('duplicate-usage')
      const res = await fetch(`${mock.url}/v1/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({
          model: 'm',
          stream: true,
          stream_options: { include_usage: true },
          messages: [],
        }),
        headers: { 'content-type': 'application/json' },
      })
      const tap = createUsageTap('openai')
      tap.onChunk(Buffer.from(await res.arrayBuffer()))
      expect(tap.result()).toMatchObject({ in: 42, out: 7 })
    })
  })
})

describe('settleUsage', () => {
  const price = { inPerM: 1_000_000, outPerM: 2_000_000 }

  it('estimate is never 0 and flagged (request chars / 4, content chars / 4)', () => {
    const s = settleUsage(null, 80, facts({ inputChars: 400 }))
    expect(s).toMatchObject({ usage: { in: 100, out: 20, cached: 0 }, estimated: true })
    expect(s.counted).toBeGreaterThan(0)
    expect(settleUsage(null, 0, facts({ inputChars: 0 })).counted).toBeGreaterThan(0)
  })

  it('no usage and no reason to estimate is booked at nothing', () => {
    expect(settleUsage(null, 0, facts({ estimate: false }))).toMatchObject({
      usage: null,
      counted: 0,
      estimated: false,
    })
  })

  it('cost precedence: reported, then price, then free, then unknown', () => {
    const u = { in: 1, out: 1, cached: 0 }
    expect(
      settleUsage({ ...u, costUsd: 0.25 }, 0, facts({ price, billing: 'free' })),
    ).toMatchObject({ costUsd: 0.25, costSource: 'reported' })
    expect(settleUsage({ ...u, costUsd: 0 }, 0, facts({ price }))).toMatchObject({
      costUsd: 0,
      costSource: 'reported',
    })
    expect(settleUsage(u, 0, facts({ price, billing: 'free' }))).toMatchObject({
      costUsd: 3,
      costSource: 'price',
    })
    expect(settleUsage(u, 0, facts({ billing: 'free' }))).toMatchObject({
      costUsd: 0,
      costSource: 'free',
    })
    expect(settleUsage(u, 0, facts())).toMatchObject({ costUsd: null, costSource: 'unknown' })
  })

  it('cached tokens are priced at the cached rate and weighted for the budget', () => {
    const s = settleUsage(
      { in: 100, out: 0, cached: 50 },
      0,
      facts({ price: { ...price, cachedPerM: 0 } }),
    )
    expect(s.costUsd).toBe(50)
    expect(s.counted).toBe(55)
  })
})
