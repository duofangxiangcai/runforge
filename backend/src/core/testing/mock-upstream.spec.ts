import * as http from 'node:http'
import { startMockUpstream, type MockUpstream } from './mock-upstream'

const KEY = 'sk-mock-echo-key-0123456789abcdef'
let up: MockUpstream

beforeEach(async () => {
  up = await startMockUpstream()
})
afterEach(() => up.close())

const oai = (extra: Record<string, unknown> = {}) => ({
  model: 'm',
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
  stream_options: { include_usage: true },
  ...extra,
})

interface Got {
  status: number
  headers: http.IncomingHttpHeaders
  chunks: string[]
  text: string
  ended: boolean
}

/** Raw client: keeps the wire chunking so split-key cases can be asserted. */
function post(path: string, body: unknown, timeoutMs = 5000): Promise<Got> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${up.url}${path}`,
      { method: 'POST', headers: { 'content-type': 'application/json' } },
      (res) => {
        const chunks: string[] = []
        let ended = false
        res.setEncoding('utf8')
        res.on('data', (c: string) => chunks.push(c))
        const done = () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            chunks,
            text: chunks.join(''),
            ended,
          })
        res.on('end', () => {
          ended = true
          done()
        })
        res.on('error', done) // mid-stream cut: resolve with what arrived, ended = false
        res.on('close', done)
      },
    )
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

const dataLines = (t: string) =>
  t
    .split('\n')
    .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
    .map((l) => JSON.parse(l.slice(6)))
const usages = (t: string) => dataLines(t).filter((d) => d.usage)

describe('mock upstream: protocols', () => {
  it('streams OpenAI chat completions with usage and logs the request', async () => {
    const r = await post('/v1/chat/completions', oai())
    expect(r.status).toBe(200)
    expect(r.text).toContain('DONE-stub')
    expect(usages(r.text)).toHaveLength(1)
    expect(r.text.trimEnd().endsWith('data: [DONE]')).toBe(true)
    expect(up.requests[0]).toMatchObject({ method: 'POST', path: '/v1/chat/completions' })
    expect((up.requests[0].body as { model: string }).model).toBe('m')
  })

  it('answers a scripted tool call, then falls back to text', async () => {
    up.script([{ toolCall: { name: 'bash', arguments: { command: 'ls' } } }])
    const first = await post('/chat/completions', oai())
    expect(first.text).toContain('"name":"bash"')
    const second = await post('/chat/completions', oai())
    expect(second.text).toContain('DONE-stub')
  })

  it('answers non-stream OpenAI and Anthropic JSON', async () => {
    const o = JSON.parse((await post('/chat/completions', oai({ stream: false }))).text)
    expect(o.choices[0].message.content).toBe('DONE-stub')
    expect(o.usage.prompt_tokens).toBe(42)
    const a = JSON.parse((await post('/v1/messages', { model: 'm', stream: false })).text)
    expect(a.content[0].text).toBe('DONE-stub')
    expect(a.usage.input_tokens).toBe(42)
  })

  it('streams Anthropic Messages SSE with a tool_use turn', async () => {
    up.script([{ toolCall: { name: 'Bash', arguments: { command: 'ls' } } }])
    const r = await post('/v1/messages', { model: 'm', stream: true })
    expect(r.text).toContain('event: message_start')
    expect(r.text).toContain('"type":"tool_use"')
    expect(r.text).toContain('event: message_stop')
  })

  it('serves /models to a credential, 401s it without one, and 404s it in no-models mode', async () => {
    const get = (headers: Record<string, string> = {}) =>
      new Promise<number>((res) =>
        http.get(`${up.url}/models`, { headers }, (r) => res(r.statusCode ?? 0)),
      )
    expect(await get({ authorization: 'Bearer k' })).toBe(200)
    expect(await get()).toBe(401)
    await up.mode('public-models')
    expect(await get()).toBe(200)
    await up.mode('no-models')
    const gone = await new Promise<number>((res) =>
      http.get(`${up.url}/models`, (r) => res(r.statusCode ?? 0)),
    )
    expect(gone).toBe(404)
  })
})

describe('mock upstream: failure modes', () => {
  it.each([401, 402, 403, 500, 503])('status-%i', async (code) => {
    await up.mode(`status-${code}` as 'status-401')
    const r = await post('/chat/completions', oai())
    expect(r.status).toBe(code)
    expect(r.headers['retry-after']).toBeUndefined()
  })

  it('status-429 with and without retry-after', async () => {
    await up.mode('status-429')
    expect((await post('/chat/completions', oai())).headers['retry-after']).toBeUndefined()
    await up.mode('status-429', { retryAfter: 30 })
    const r = await post('/chat/completions', oai())
    expect(r.status).toBe(429)
    expect(r.headers['retry-after']).toBe('30')
  })

  it('refused: nothing listens on the URL, and it recovers', async () => {
    await up.mode('refused')
    await expect(post('/chat/completions', oai())).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    await up.mode('ok')
    expect((await post('/chat/completions', oai())).status).toBe(200)
  })

  it('mid-stream-error cuts the stream after the first chunk', async () => {
    await up.mode('mid-stream-error')
    const r = await post('/chat/completions', oai())
    expect(r.ended).toBe(false)
    expect(r.text).toContain('DONE-stub')
    expect(r.text).not.toContain('[DONE]')
  })

  it('duplicate-chunk repeats the content chunk', async () => {
    await up.mode('duplicate-chunk')
    const r = await post('/chat/completions', oai())
    expect(r.text.split('DONE-stub')).toHaveLength(3)
  })

  it('duplicate-usage sends two usage chunks with equal values', async () => {
    await up.mode('duplicate-usage')
    const u = usages((await post('/chat/completions', oai())).text)
    expect(u).toHaveLength(2)
    expect(u[0].usage).toEqual(u[1].usage)
  })

  it('missing-usage sends none', async () => {
    await up.mode('missing-usage')
    expect(usages((await post('/chat/completions', oai())).text)).toHaveLength(0)
  })

  it('nan-usage sends fields that are not numbers', async () => {
    await up.mode('nan-usage')
    const [u] = usages((await post('/chat/completions', oai())).text)
    expect(Number.isFinite(u.usage.prompt_tokens)).toBe(false)
    expect(u.usage.completion_tokens).toBeNull()
  })

  it('first-byte-delay holds the response head', async () => {
    await up.mode('first-byte-delay', { delayMs: 150 })
    const t = Date.now()
    await post('/chat/completions', oai())
    expect(Date.now() - t).toBeGreaterThanOrEqual(140)
  })

  it('stall sends one chunk and then nothing', async () => {
    await up.mode('stall')
    await expect(post('/chat/completions', oai(), 300)).rejects.toThrow('timeout')
  })

  it('slow stretches the stream by the configured gaps', async () => {
    await up.mode('slow', { gapMs: 60, totalMs: 240 })
    const t = Date.now()
    const r = await post('/chat/completions', oai())
    expect(Date.now() - t).toBeGreaterThanOrEqual(230)
    expect(r.ended).toBe(true)
  })

  it('no-models still serves completions', async () => {
    await up.mode('no-models')
    expect((await post('/chat/completions', oai())).status).toBe(200)
  })

  it('fewer-max-tokens-402 refuses a large max_tokens and serves a small one', async () => {
    await up.mode('fewer-max-tokens-402', { affordable: 2000 })
    const big = await post('/chat/completions', oai({ max_tokens: 128000 }))
    expect(big.status).toBe(402)
    expect(big.text).toContain('fewer max_tokens')
    expect(big.text).toContain('can only afford 2000')
    expect((await post('/chat/completions', oai({ max_tokens: 1000 }))).status).toBe(200)
  })
})

describe('mock upstream: key-echo', () => {
  it('leaks the key in a header, a delta, an error event, and across char 2000, always split', async () => {
    await up.mode('key-echo')
    const r = await post('/chat/completions', oai())
    expect(r.headers['x-echo-key']).toBe(KEY)
    expect(r.text.split(KEY)).toHaveLength(4) // three occurrences
    expect(r.text).toContain('event: error')
    const at = r.text.lastIndexOf(KEY)
    expect(at).toBeLessThan(2000)
    expect(at + KEY.length).toBeGreaterThan(2000)
    // no single wire chunk holds a whole key
    expect(r.chunks.some((c) => c.includes(KEY))).toBe(false)
  })

  it('puts the key in a non-stream body too', async () => {
    await up.mode('key-echo')
    expect((await post('/chat/completions', oai({ stream: false }))).text).toContain(KEY)
  })
})
