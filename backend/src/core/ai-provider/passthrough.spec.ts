import { Logger } from '@nestjs/common'
import type { IncomingHttpHeaders } from 'node:http'
import { startMockUpstream, type MockUpstream } from '../testing/mock-upstream'
import {
  preparePassthrough,
  responseHeaders,
  unknownBodyFields,
  type PassthroughWire,
  type PreparedPassthrough,
} from './passthrough'
import { GatewayRefusal } from './refusal'
import type { ResolvedRoute } from './resolve'
import type { TokenPayload } from './tokens'

// Task 3.2: what the pass-through forwards (design P§3.2, K16, E4-2-6, E4-3-4, E4-4-6). Each
// prepared request is sent to the mock upstream as the send (Task 3.4) will send it, so the
// assertions read what an upstream actually receives.

const KEY = 'SENTINEL-3c1f9a20-upstream-key'
const CLIENT_TOKEN = 'aiw1.eyJrIjoiYXR0ZW1wdCJ9.' + 'ab'.repeat(32)
const attempt: TokenPayload = { k: 'attempt', a: 7, p: ['attempt-agent:opencode'], exp: 1 }
const internal: TokenPayload = { k: 'internal', s: 'spawn-1', p: ['textgen:relay'], exp: 1 }

const route = (wire: 'openai' | 'anthropic'): ResolvedRoute => ({
  providerId: 'up',
  modelId: 'route-model',
  model: 'up/route-model',
  upstream: 'http://127.0.0.1|route-model',
  wire,
  baseUrl: '',
  billing: 'paid',
})

const chat = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  model: 'attempt-agent:opencode',
  messages: [{ role: 'user', content: 'hi' }],
  ...extra,
})
const msg = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  model: 'claude-sonnet',
  max_tokens: 1000,
  messages: [{ role: 'user', content: 'hi' }],
  ...extra,
})

function prepare(
  wire: PassthroughWire,
  body: Record<string, unknown>,
  headers: IncomingHttpHeaders = {},
  opts: { token?: TokenPayload; url?: string; modelMaxOutput?: number } = {},
): PreparedPassthrough {
  const r = preparePassthrough(wire, body, headers, opts.token ?? attempt, route(wire), {
    url: opts.url,
    apiKey: KEY,
    modelMaxOutput: opts.modelMaxOutput,
  })
  if (r instanceof GatewayRefusal) throw new Error(`unexpected refusal ${r.code}: ${r.message}`)
  return r
}

function refusal(wire: PassthroughWire, body: Record<string, unknown>): GatewayRefusal {
  const r = preparePassthrough(wire, body, {}, attempt, route(wire), { apiKey: KEY })
  if (!(r instanceof GatewayRefusal)) throw new Error('expected a refusal')
  return r
}

describe('preparePassthrough', () => {
  let mock: MockUpstream
  let warn: jest.SpyInstance

  beforeAll(async () => {
    mock = await startMockUpstream()
  })
  afterAll(() => mock.close())
  beforeEach(() => {
    mock.requests.length = 0
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => warn.mockRestore())

  /** Sends the prepared request as the send will; returns what the mock recorded. */
  async function upstream(wire: PassthroughWire, p: PreparedPassthrough) {
    const path = wire === 'openai' ? '/v1/chat/completions' : '/v1/messages'
    const res = await fetch(`${mock.url}${path}${p.query}`, {
      method: 'POST',
      headers: p.headers,
      body: p.body.toString('utf8'),
    })
    await res.arrayBuffer()
    expect(mock.requests).toHaveLength(1)
    return mock.requests[0] as { body: Record<string, unknown>; headers: IncomingHttpHeaders }
  }

  it('drops routing and add-on fields and sends the route model (E4-2-6)', async () => {
    const p = prepare(
      'openai',
      chat({
        models: ['other/model'],
        route: 'fallback',
        provider: { order: ['x'] },
        plugins: [{ id: 'web' }],
        transforms: ['middle-out'],
        preset: 'p',
        web_search_options: { search_context_size: 'high' },
      }),
    )
    const got = await upstream('openai', p)
    for (const f of ['models', 'route', 'provider', 'plugins', 'transforms', 'preset']) {
      expect(got.body).not.toHaveProperty(f)
    }
    expect(got.body).not.toHaveProperty('web_search_options')
    expect(got.body.model).toBe('route-model')
    expect(p.removed).toEqual(
      expect.arrayContaining(['models', 'plugins', 'provider', 'web_search_options']),
    )
  })

  it('drops the repricing fields (E4-3-4, E4-4-6)', async () => {
    const p = prepare(
      'anthropic',
      msg({ service_tier: 'priority', speed: 'fast', inference_geo: 'us' }),
    )
    const got = await upstream('anthropic', p)
    expect(got.body).not.toHaveProperty('service_tier')
    expect(got.body).not.toHaveProperty('speed')
    expect(got.body).not.toHaveProperty('inference_geo')
    expect(p.removed).toEqual(['service_tier', 'speed', 'inference_geo'])
  })

  it('refuses a server-side tool as token-scope before anything is sent (E4-2-6)', () => {
    const r = refusal(
      'anthropic',
      msg({
        tools: [
          { name: 'Read', input_schema: {} },
          { type: 'web_search_20250305', name: 'web_search' },
        ],
      }),
    )
    expect(r.code).toBe('token-scope')
    expect(r.message).toContain('web_search_20250305')
    expect(refusal('openai', chat({ tools: [{ type: 'web_search_preview' }] })).code).toBe(
      'token-scope',
    )
    expect(mock.requests).toHaveLength(0)
  })

  it('passes custom and function tools and thinking untouched', async () => {
    const tools = [
      { name: 'Read', description: 'read a file', input_schema: { type: 'object' } },
      { type: 'custom', name: 'Edit', input_schema: { type: 'object' } },
    ]
    const thinking = { type: 'enabled', budget_tokens: 500 }
    const got = await upstream('anthropic', prepare('anthropic', msg({ tools, thinking })))
    expect(got.body.tools).toEqual(tools)
    expect(got.body.thinking).toEqual(thinking)

    mock.requests.length = 0
    const fn = [{ type: 'function', function: { name: 'f', parameters: {} } }]
    const openai = await upstream('openai', prepare('openai', chat({ tools: fn })))
    expect(openai.body.tools).toEqual(fn)
  })

  it('refuses n > 1 on chat completions (E4-3-4)', () => {
    const r = refusal('openai', chat({ n: 4 }))
    expect(r.code).toBe('token-scope')
    expect(r.httpStatus).toBe(403)
    expect(mock.requests).toHaveLength(0)
    expect(prepare('openai', chat({ n: 1 })).body.toString()).toContain('"n":1')
  })

  it('removes context-1m and fast-mode beta values, keeps the others', async () => {
    const p = prepare('anthropic', msg(), {
      'anthropic-version': '2023-06-01',
      'anthropic-beta':
        'context-1m-2025-08-07, interleaved-thinking-2025-05-14,fast-mode-2026-01-01',
    })
    const got = await upstream('anthropic', p)
    expect(got.headers['anthropic-beta']).toBe('interleaved-thinking-2025-05-14')
    expect(got.headers['anthropic-version']).toBe('2023-06-01')
    expect(p.removed).toEqual([
      'anthropic-beta:context-1m-2025-08-07',
      'anthropic-beta:fast-mode-2026-01-01',
    ])

    const only = prepare('anthropic', msg(), { 'anthropic-beta': 'context-1m-2025-08-07' })
    expect(only.headers).not.toHaveProperty('anthropic-beta')
  })

  it('forwards only the beta query parameter, and only on /messages', () => {
    expect(prepare('anthropic', msg(), {}, { url: '/api/ai/v1/messages?foo=1' }).query).toBe('')
    expect(
      prepare('anthropic', msg(), {}, { url: '/api/ai/v1/messages?beta=true&foo=1' }).query,
    ).toBe('?beta=true')
    expect(
      prepare('openai', chat(), {}, { url: '/api/ai/v1/chat/completions?beta=true' }).query,
    ).toBe('')
  })

  it('clamps max_tokens to the model maximum', async () => {
    const p = prepare('anthropic', msg({ max_tokens: 10_000_000 }), {}, { modelMaxOutput: 32_000 })
    expect(p.maxTokensForwarded).toBe(32_000)
    expect((await upstream('anthropic', p)).body.max_tokens).toBe(32_000)

    mock.requests.length = 0
    const both = prepare(
      'openai',
      chat({ max_tokens: 50_000, max_completion_tokens: 60_000 }),
      {},
      { modelMaxOutput: 32_000 },
    )
    const got = await upstream('openai', both)
    expect(got.body.max_tokens).toBe(32_000)
    expect(got.body.max_completion_tokens).toBe(32_000)
    expect(both.requestedOutput).toBe(60_000)
  })

  it('leaves max_tokens absent when neither the client nor the model sets one', async () => {
    const p = prepare('openai', chat())
    expect(p.maxTokensForwarded).toBeUndefined()
    const got = await upstream('openai', p)
    expect(got.body).not.toHaveProperty('max_tokens')
    expect(got.body).not.toHaveProperty('max_completion_tokens')
  })

  it('rewrites the output limit with the value admission forwards', () => {
    const p = prepare(
      'openai',
      chat({ max_completion_tokens: 50_000 }),
      {},
      { modelMaxOutput: 32_000 },
    )
    const body = JSON.parse(p.withMaxTokens(1_024).toString()) as Record<string, unknown>
    expect(body.max_completion_tokens).toBe(1_024)
    expect(body).not.toHaveProperty('max_tokens')
    expect(JSON.parse(p.withMaxTokens(undefined).toString())).not.toHaveProperty(
      'max_completion_tokens',
    )
  })

  it('reports the reservation facts admission needs', () => {
    const p = prepare('anthropic', msg({ thinking: { type: 'enabled', budget_tokens: 16_000 } }))
    expect(p.requestedOutput).toBe(1000)
    expect(p.thinkingBudget).toBe(16_000)
    expect(p.inputChars).toBe(p.body.length)
  })

  it('injects stream_options.include_usage on OpenAI streams only', async () => {
    const s = prepare('openai', chat({ stream: true, stream_options: { foo: 1 } }))
    expect(JSON.parse(s.body.toString()).stream_options).toEqual({ foo: 1, include_usage: true })
    expect(JSON.parse(prepare('openai', chat()).body.toString())).not.toHaveProperty(
      'stream_options',
    )
    expect(
      JSON.parse(prepare('anthropic', msg({ stream: true })).body.toString()),
    ).not.toHaveProperty('stream_options')
  })

  it('strips metadata.purpose for Pod and client tokens, keeps it for internal ones', () => {
    const body = msg({ metadata: { purpose: 'agent:product-owner', user_id: 'u' } })
    const pod = prepare('anthropic', body)
    expect(JSON.parse(pod.body.toString()).metadata).toEqual({ user_id: 'u' })
    expect(pod.removed).toContain('metadata.purpose')
    const own = prepare('anthropic', body, {}, { token: internal })
    expect(JSON.parse(own.body.toString()).metadata).toEqual({
      purpose: 'agent:product-owner',
      user_id: 'u',
    })
  })

  it('forwards and counts an unknown field, one warn line per name (E4-4-6)', async () => {
    const before = unknownBodyFields()
    const p = prepare('openai', chat({ foo_tier: 'gold' }))
    expect(p.unknownFields).toEqual(['foo_tier'])
    expect((await upstream('openai', p)).body.foo_tier).toBe('gold')
    expect(unknownBodyFields() - before).toBe(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('foo_tier')

    prepare('openai', chat({ foo_tier: 'gold' }))
    expect(warn).toHaveBeenCalledTimes(1)
    expect(prepare('openai', chat({ temperature: 0.2, tools: [] })).unknownFields).toEqual([])
  })

  it('never forwards the client credential headers (K16)', async () => {
    const p = prepare('openai', chat(), {
      authorization: `Bearer ${CLIENT_TOKEN}`,
      'x-api-key': CLIENT_TOKEN,
      cookie: `session=${CLIENT_TOKEN}`,
      'x-call-class': 'interactive',
      'http-referer': 'https://opencode.ai',
      accept: 'text/event-stream',
      'content-type': 'application/json; charset=utf-8',
    })
    expect(Object.keys(p.headers).sort()).toEqual(['accept', 'authorization', 'content-type'])
    const got = await upstream('openai', p)
    expect(got.headers.authorization).toBe(`Bearer ${KEY}`)
    expect(got.headers).not.toHaveProperty('x-api-key')
    expect(got.headers).not.toHaveProperty('cookie')
    expect(JSON.stringify(got)).not.toContain('aiw1.')

    mock.requests.length = 0
    const a = prepare('anthropic', msg(), { 'x-api-key': CLIENT_TOKEN, cookie: 'c=1' })
    const sent = await upstream('anthropic', a)
    expect(sent.headers['x-api-key']).toBe(KEY)
    expect(sent.headers).not.toHaveProperty('authorization')
    expect(JSON.stringify(sent)).not.toContain('aiw1.')
  })

  it('sends no upstream auth for a keyless provider', () => {
    const r = preparePassthrough(
      'openai',
      chat(),
      { authorization: 'Bearer x' },
      attempt,
      route('openai'),
      {},
    )
    if (r instanceof GatewayRefusal) throw r
    expect(r.headers).not.toHaveProperty('authorization')
  })

  it('passes only the allowlisted response headers to the client', () => {
    const h = new Headers({
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'retry-after': '5',
      'x-request-id': 'r1',
      'request-id': 'r2',
      'set-cookie': 'a=b',
      'x-ratelimit-remaining-tokens': '9',
      'openai-organization': 'org-x',
    })
    expect(responseHeaders(h)).toEqual({
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'retry-after': '5',
      'x-request-id': 'r1',
      'request-id': 'r2',
    })
  })
})
