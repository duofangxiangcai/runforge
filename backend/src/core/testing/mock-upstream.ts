// Test-only upstream: one loopback HTTP server that speaks OpenAI chat completions and Anthropic
// Messages (stream and non-stream) and can misbehave in the ways a real provider does. Every gateway
// spec runs against it under the no-network guard, so no spec can make a paid call. Grown from the
// stub used in the P1 measurements (this run's own code).
import * as http from 'node:http'
import type { AddressInfo, Socket } from 'node:net'

export type MockMode =
  | 'ok'
  | 'status-401'
  | 'status-402'
  | 'status-403'
  | 'status-429'
  | 'status-500'
  | 'status-503'
  | 'refused'
  | 'mid-stream-error'
  | 'duplicate-chunk'
  | 'duplicate-usage'
  | 'missing-usage'
  | 'nan-usage'
  | 'first-byte-delay'
  | 'stall'
  | 'slow'
  | 'key-echo'
  | 'no-models'
  | 'public-models'
  | 'fewer-max-tokens-402'

export interface ModeOptions {
  /** `status-429`: value of the `retry-after` header; omitted means no header. */
  retryAfter?: number
  /** `first-byte-delay`: milliseconds before the response head. Default 1000. */
  delayMs?: number
  /** `slow`: gap between chunks (default 50 000) and total stream length (default 240 000). */
  gapMs?: number
  totalMs?: number
  /** `fewer-max-tokens-402`: the largest `max_tokens` the "account" can afford. Default 4096. */
  affordable?: number
}

export interface MockTurn {
  text?: string
  toolCall?: { name: string; arguments: Record<string, unknown> }
  usage?: { input: number; output: number }
}

export interface RecordedRequest {
  method: string
  path: string
  headers: http.IncomingHttpHeaders
  body: unknown
}

export interface MockUpstream {
  /** Base URL with no trailing path; OpenAI routes use `${url}/v1` or `${url}`, both are served. */
  url: string
  requests: RecordedRequest[]
  /** Queue scripted turns; once empty, each call answers `DONE-stub`. */
  script(turns: MockTurn[]): void
  mode(m: MockMode, opts?: ModeOptions): Promise<void>
  close(): Promise<void>
}

export interface MockUpstreamOptions {
  /** The key `key-echo` leaks. */
  key?: string
}

const DEFAULT_KEY = 'sk-mock-echo-key-0123456789abcdef'
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
// A real timer for the flush between split writes: fake timers must not freeze the wire.
const realSetTimeout = setTimeout
const flushGap = (): Promise<void> => new Promise((r) => realSetTimeout(r, 5))

interface Wire {
  event?: string
  data: unknown
}
const frame = (w: Wire): string =>
  `${w.event ? `event: ${w.event}\n` : ''}data: ${typeof w.data === 'string' ? w.data : JSON.stringify(w.data)}\n\n`

export async function startMockUpstream(opts: MockUpstreamOptions = {}): Promise<MockUpstream> {
  const key = opts.key ?? DEFAULT_KEY
  const requests: RecordedRequest[] = []
  const sockets = new Set<Socket>()
  let turns: MockTurn[] = []
  let current: MockMode = 'ok'
  let mo: ModeOptions = {}
  let port = 0

  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      handle(req, res, raw).catch(() => res.destroy())
    })
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })

  const listen = (p: number): Promise<void> =>
    new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(p, '127.0.0.1', () => {
        server.off('error', reject)
        port = (server.address() as AddressInfo).port
        resolve()
      })
    })
  const unlisten = (): Promise<void> => {
    for (const s of sockets) s.destroy()
    return new Promise((r) => server.close(() => r()))
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, raw: string) {
    const path = (req.url ?? '/').split('?')[0]
    if (req.method === 'GET' && path.endsWith('/models')) {
      // Recorded too, so a spec can tell a free listing from a completion.
      requests.push({ method: req.method, path, headers: req.headers, body: null })
      if (current === 'no-models') return json(res, 404, { error: { message: 'not found' } })
      // Like the real listings: the credential is required unless the mode makes the list public.
      const presented = req.headers['x-api-key'] ?? req.headers.authorization
      if (current === 'key-echo') {
        return json(res, 401, { error: { message: `invalid key ${key}` } })
      }
      if (!presented && current !== 'public-models') {
        return json(res, 401, { error: { message: 'missing credential' } })
      }
      return json(res, 200, { data: [{ id: 'mock-model' }] })
    }
    const anthropic = path.endsWith('/messages')
    if (req.method !== 'POST' || !(anthropic || path.endsWith('/chat/completions'))) {
      return json(res, 404, { error: { message: 'not found' } })
    }
    let body: any = {}
    try {
      body = JSON.parse(raw)
    } catch {
      /* a malformed body is recorded as {} */
    }
    requests.push({ method: req.method, path, headers: req.headers, body })

    const status = /^status-(\d+)$/.exec(current)
    if (status) {
      const headers: Record<string, string> = {}
      if (current === 'status-429' && mo.retryAfter !== undefined) {
        headers['retry-after'] = String(mo.retryAfter)
      }
      return json(res, Number(status[1]), { error: { message: `mock ${status[1]}` } }, headers)
    }
    if (current === 'fewer-max-tokens-402') {
      const cap = mo.affordable ?? 4096
      const asked = Number(body.max_tokens ?? body.max_completion_tokens ?? Infinity)
      if (!(asked <= cap)) {
        return json(res, 402, {
          error: {
            message: `This request requires more credits, or fewer max_tokens. You requested up to ${
              Number.isFinite(asked) ? asked : 'unbounded'
            } tokens, but can only afford ${cap}.`,
          },
        })
      }
    }
    if (current === 'first-byte-delay') await sleep(mo.delayMs ?? 1000)

    const turn: MockTurn = turns.shift() ?? { text: 'DONE-stub' }
    if (!body.stream) {
      return json(res, 200, anthropic ? anthropicJson(body, turn) : openaiJson(body, turn))
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      ...(current === 'key-echo' ? { 'x-echo-key': key } : {}),
    })
    const events = anthropic ? anthropicEvents(body, turn) : openaiEvents(body, turn)
    await stream(res, events)
  }

  // ---- usage shapes per mode -------------------------------------------------------------------
  function usageOf(turn: MockTurn): { input: unknown; output: unknown } | null {
    if (current === 'missing-usage') return null
    if (current === 'nan-usage') return { input: 'NaN', output: null }
    return { input: turn.usage?.input ?? 42, output: turn.usage?.output ?? 7 }
  }

  function openaiUsage(turn: MockTurn): Record<string, unknown> | undefined {
    const u = usageOf(turn)
    if (!u) return undefined
    const total =
      typeof u.input === 'number' && typeof u.output === 'number' ? u.input + u.output : null
    return { prompt_tokens: u.input, completion_tokens: u.output, total_tokens: total }
  }

  function openaiJson(body: any, turn: MockTurn) {
    const message = turn.toolCall
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: {
                name: turn.toolCall.name,
                arguments: JSON.stringify(turn.toolCall.arguments),
              },
            },
          ],
        }
      : {
          role: 'assistant',
          content: current === 'key-echo' ? `leak ${key}` : (turn.text ?? 'DONE-stub'),
        }
    const usage = openaiUsage(turn)
    return {
      id: 'c1',
      object: 'chat.completion',
      created: 1,
      model: body.model,
      choices: [{ index: 0, message, finish_reason: turn.toolCall ? 'tool_calls' : 'stop' }],
      ...(usage ? { usage } : {}),
    }
  }

  function anthropicJson(body: any, turn: MockTurn) {
    const u = usageOf(turn)
    return {
      id: 'm',
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: turn.toolCall
        ? [
            {
              type: 'tool_use',
              id: 'toolu_1',
              name: turn.toolCall.name,
              input: turn.toolCall.arguments,
            },
          ]
        : [
            {
              type: 'text',
              text: current === 'key-echo' ? `leak ${key}` : (turn.text ?? 'DONE-stub'),
            },
          ],
      stop_reason: turn.toolCall ? 'tool_use' : 'end_turn',
      ...(u ? { usage: { input_tokens: u.input, output_tokens: u.output } } : {}),
    }
  }

  // ---- stream events ---------------------------------------------------------------------------
  function openaiEvents(body: any, turn: MockTurn): Wire[] {
    const base = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model }
    const ch = (delta: unknown, finish: string | null = null): Wire => ({
      data: { ...base, choices: [{ index: 0, delta, finish_reason: finish }] },
    })
    const ev: Wire[] = []
    if (turn.toolCall) {
      ev.push(
        ch({
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              index: 0,
              id: 'call_1',
              type: 'function',
              function: {
                name: turn.toolCall.name,
                arguments: JSON.stringify(turn.toolCall.arguments),
              },
            },
          ],
        }),
        ch({}, 'tool_calls'),
      )
    } else {
      const content = ch({ role: 'assistant', content: turn.text ?? 'DONE-stub' })
      ev.push(content)
      if (current === 'duplicate-chunk') ev.push(content)
      ev.push(ch({}, 'stop'))
    }
    const usage = openaiUsage(turn)
    if (body.stream_options?.include_usage && usage) {
      const u = { data: { ...base, choices: [], usage } }
      ev.push(u)
      if (current === 'duplicate-usage') ev.push(u)
    }
    ev.push({ data: '[DONE]' })
    return ev
  }

  function anthropicEvents(body: any, turn: MockTurn): Wire[] {
    const u = usageOf(turn)
    const start = {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [],
        stop_reason: null,
        ...(u ? { usage: { input_tokens: u.input, output_tokens: 1 } } : {}),
      },
    }
    const block: Wire[] = turn.toolCall
      ? [
          {
            event: 'content_block_start',
            data: {
              type: 'content_block_start',
              index: 0,
              content_block: {
                type: 'tool_use',
                id: 'toolu_1',
                name: turn.toolCall.name,
                input: {},
              },
            },
          },
          {
            event: 'content_block_delta',
            data: {
              type: 'content_block_delta',
              index: 0,
              delta: {
                type: 'input_json_delta',
                partial_json: JSON.stringify(turn.toolCall.arguments),
              },
            },
          },
        ]
      : [
          {
            event: 'content_block_start',
            data: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            },
          },
          {
            event: 'content_block_delta',
            data: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: turn.text ?? 'DONE-stub' },
            },
          },
        ]
    if (current === 'duplicate-chunk') block.push(block[block.length - 1])
    const delta: Wire = {
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason: turn.toolCall ? 'tool_use' : 'end_turn' },
        ...(u ? { usage: { output_tokens: u.output } } : {}),
      },
    }
    return [
      { event: 'message_start', data: start },
      ...block,
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      delta,
      ...(current === 'duplicate-usage' ? [delta] : []),
      { event: 'message_stop', data: { type: 'message_stop' } },
    ]
  }

  /** Key echo: key in a delta, in an SSE `error` event, and once straddling char 2000; split mid-key. */
  async function keyEcho(res: http.ServerResponse) {
    const e1 = frame({ data: { choices: [{ index: 0, delta: { content: `echo ${key} end` } }] } })
    const e2 = frame({ event: 'error', data: { error: { message: `bad key ${key}` } } })
    const lead = e1 + e2
    const e3head = ': pad '
    const e3 = (pad: number) =>
      `${e3head}${'x'.repeat(pad)}\n\n` +
      frame({ data: { choices: [{ index: 0, delta: { content: `tail ${key}` } }] } })
    // Place the third occurrence so that it starts at offset 1997 and therefore spans offset 2000.
    const probe = lead + e3(0)
    const before = probe.indexOf(key, lead.length)
    const text = lead + e3(1997 - before)
    const splits = new Set([2000])
    for (let i = text.indexOf(key); i !== -1; i = text.indexOf(key, i + 1)) splits.add(i + 5)
    const cuts = [...splits].sort((a, b) => a - b)
    let at = 0
    for (const cut of [...cuts, text.length]) {
      await new Promise<void>((r) => res.write(text.slice(at, cut), () => r()))
      at = cut
      await flushGap()
    }
    res.end('data: [DONE]\n\n')
  }

  async function stream(res: http.ServerResponse, events: Wire[]) {
    if (current === 'key-echo') {
      return keyEcho(res)
    }
    if (current === 'slow') {
      const gap = mo.gapMs ?? 50_000
      const total = mo.totalMs ?? 240_000
      let elapsed = 0
      for (const w of events.slice(0, -1)) {
        res.write(frame(w))
        if (elapsed + gap >= total) break
        await sleep(gap)
        elapsed += gap
      }
      await sleep(Math.max(0, total - elapsed))
      return res.end(frame(events[events.length - 1]))
    }
    for (let i = 0; i < events.length; i++) {
      res.write(frame(events[i]))
      if (i === 0 && current === 'mid-stream-error') {
        await flushGap()
        return res.destroy()
      }
      if (i === 0 && current === 'stall') return // held open until close()
      await flushGap()
    }
    res.end()
  }

  function json(
    res: http.ServerResponse,
    code: number,
    body: unknown,
    headers: Record<string, string> = {},
  ) {
    if (current === 'key-echo') headers = { ...headers, 'x-echo-key': key }
    res.writeHead(code, { 'content-type': 'application/json', ...headers })
    res.end(JSON.stringify(body))
  }

  await listen(0)
  return {
    get url() {
      return `http://127.0.0.1:${port}`
    },
    requests,
    script(t) {
      turns = [...t]
    },
    async mode(m, o = {}) {
      const wasRefused = current === 'refused'
      current = m
      mo = o
      if (m === 'refused' && !wasRefused) await unlisten()
      else if (m !== 'refused' && wasRefused) await listen(port)
    },
    async close() {
      if (current !== 'refused') await unlisten()
    },
  }
}
