import { afterEach, describe, expect, it, vi } from 'vitest'
import { isAskEvent, KbAskError, streamAsk, type AskEvent } from './askStream'

function sseResponse(frames: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder()
      for (const f of frames) controller.enqueue(enc.encode(`data: ${f}\n\n`))
      controller.close()
    },
  })
  return new Response(body, { status: 200 })
}

afterEach(() => vi.unstubAllGlobals())

describe('streamAsk', () => {
  it('parses SSE frames into ordered events and sends question/limit in the body, not identity', async () => {
    let init: RequestInit | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, i: RequestInit) => {
        init = i
        return sseResponse([
          JSON.stringify({ type: 'token', text: 'hello ' }),
          JSON.stringify({ type: 'token', text: 'world' }),
          JSON.stringify({
            type: 'citations',
            citations: [{ documentId: 'd', anchor: 'a', label: 'D · a' }],
          }),
          JSON.stringify({ type: 'done' }),
        ])
      }),
    )

    const seen: AskEvent[] = []
    await streamAsk('how?', 5, 'demo-alice', (ev) => seen.push(ev))

    expect(seen.map((e) => e.type)).toEqual(['token', 'token', 'citations', 'done'])
    expect(JSON.parse(String(init!.body))).toEqual({
      question: 'how?',
      limit: 5,
      deepSearch: false,
      codeSearch: false,
    })
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer demo-alice')
  })

  it('includes kb/cliMode/threadId in the body when opts is passed (route B)', async () => {
    let init: RequestInit | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, i: RequestInit) => {
        init = i
        return sseResponse([JSON.stringify({ type: 'done' })])
      }),
    )

    await streamAsk('q', 8, 'tok', () => {}, false, { kb: 'pk', cliMode: true, threadId: 't1' })

    expect(JSON.parse(String(init!.body))).toEqual({
      question: 'q',
      limit: 8,
      deepSearch: false,
      codeSearch: false,
      kb: 'pk',
      cliMode: true,
      threadId: 't1',
    })
  })

  it('sends codeSearch: true when opts.codeSearch is true', async () => {
    let init: RequestInit | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, i: RequestInit) => {
        init = i
        return sseResponse([JSON.stringify({ type: 'done' })])
      }),
    )

    await streamAsk('q', 8, 'tok', () => {}, false, { codeSearch: true })

    expect(JSON.parse(String(init!.body))).toEqual({
      question: 'q',
      limit: 8,
      deepSearch: false,
      codeSearch: true,
    })
  })

  it('throws on a non-ok response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 401 })),
    )
    await expect(streamAsk('x', 5, null, () => {})).rejects.toThrow()
  })

  // An individual SSE frame can be truncated by a mid-stream disconnect or answered by something in
  // front of the backend, independently of the frames around it. It must not reach `onEvent` typed as
  // a valid `AskEvent`, and it must not blow up the whole stream — the rest of the answer can still be
  // read.
  it('skips a frame whose data is not JSON, without rejecting the stream', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'not json at all',
          JSON.stringify({ type: 'token', text: 'ok' }),
          JSON.stringify({ type: 'done' }),
        ]),
      ),
    )
    const seen: AskEvent[] = []
    await streamAsk('x', 5, null, (ev) => seen.push(ev))
    expect(seen).toEqual([{ type: 'token', text: 'ok' }, { type: 'done' }])
  })

  it('skips a frame that parses as JSON but not as a valid AskEvent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          JSON.stringify({ type: 'degraded' }), // missing the required `reason`
          JSON.stringify({ sometotallyunrelated: 'field' }), // no recognizable `type` at all
          JSON.stringify({ type: 'token', text: 42 }), // wrong field type
          JSON.stringify({ type: 'done' }),
        ]),
      ),
    )
    const seen: AskEvent[] = []
    await streamAsk('x', 5, null, (ev) => seen.push(ev))
    expect(seen).toEqual([{ type: 'done' }])
  })

  // `citations` carries objects: `Array.isArray` alone certifies the array shell, not what is
  // inside it, and a bad element reaches KbAssistantPanel.vue's `c.documentId`/`c.anchor`/`c.label`
  // reads with nothing else in the app to catch the crash. Mirrors the element-checking style
  // `isAnnotation`/`contract.spec.ts` already use for `nodeNotes`/`assumptions`.
  it.each([
    ['a null element', [null]],
    ['a non-object element', [42]],
    ['an element missing every field', [{}]],
    ['an element missing one required field (label)', [{ documentId: 'd', anchor: 'a' }]],
  ])('rejects a citations frame with %s', (_label, citations) => {
    expect(isAskEvent({ type: 'citations', citations })).toBe(false)
  })

  it('accepts a citations frame whose elements are all well-formed', () => {
    expect(
      isAskEvent({
        type: 'citations',
        citations: [{ documentId: 'd', anchor: 'a', label: 'D · a' }],
      }),
    ).toBe(true)
  })

  it('skips a citations frame with a malformed element, without rejecting the stream', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          JSON.stringify({ type: 'citations', citations: [null] }),
          JSON.stringify({ type: 'done' }),
        ]),
      ),
    )
    const seen: AskEvent[] = []
    await streamAsk('x', 5, null, (ev) => seen.push(ev))
    expect(seen).toEqual([{ type: 'done' }])
  })
})

// The backend refuses a plugin-KB question route B cannot serve, before the stream opens (c0ddbee), so
// these are real statuses with a JSON body. Reading `statusText` instead of that body turns a sentence
// that names the knowledge bases which WOULD have worked into "kb.ask failed: 400 Bad Request".
describe('streamAsk — a refusal the backend made before the stream opened', () => {
  function jsonError(status: number, message: string, error: string): Response {
    return new Response(JSON.stringify({ message, error, statusCode: status }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  it('surfaces the 400 message the backend wrote, including which ids are available', async () => {
    const detail = 'kb.ask: unknown plugin KB "nope" (CLI mode is available for: pk)'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonError(400, detail, 'Bad Request')),
    )

    const err = await streamAsk('q', 8, null, () => {}).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(KbAskError)
    expect((err as KbAskError).status).toBe(400)
    expect((err as KbAskError).message).toBe(detail)
    // The generic reason phrase must not be what the reader is left with.
    expect((err as KbAskError).message).not.toContain('Bad Request')
  })

  it('keeps the 503 apart from the 400 — the two are for two different people', async () => {
    const detail =
      'kb.ask: CLI mode for plugin KB "pk" is unavailable — the claude binary was not found on this server'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonError(503, detail, 'Service Unavailable')),
    )

    const err = (await streamAsk('q', 8, null, () => {}).catch((e: unknown) => e)) as KbAskError

    expect(err.status).toBe(503)
    expect(err.message).toBe(detail)
  })

  it('falls back to the status line when the body is not a JSON error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>gateway</html>', { status: 502 })),
    )

    const err = (await streamAsk('q', 8, null, () => {}).catch((e: unknown) => e)) as KbAskError

    expect(err.status).toBe(502)
    expect(err.message).toContain('502')
  })
})

describe('streamAsk -- history across follow-up turns', () => {
  // Follow-up turns: the conversation history is held by the caller and sent along each time (the backend stores no conversation), so it has to genuinely appear in the body.
  it('includes prior turns as `history` in the body when passed', async () => {
    let init: RequestInit | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, i: RequestInit) => {
        init = i
        return sseResponse([JSON.stringify({ type: 'done' })])
      }),
    )
    const history = [{ question: 'q0', answer: 'a0' }]

    await streamAsk('q1', 8, 'tok', () => {}, false, { history })

    expect(JSON.parse(String(init!.body))).toEqual({
      question: 'q1',
      limit: 8,
      deepSearch: false,
      codeSearch: false,
      history,
    })
  })
})

// Raw-chunk responses: the framing cases below are about how bytes are split, which `sseResponse`
// (one well-formed frame per chunk) cannot express.
function rawResponse(chunks: (string | Uint8Array)[]): Response {
  const enc = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(typeof c === 'string' ? enc.encode(c) : c)
      controller.close()
    },
  })
  return new Response(body, { status: 200 })
}

describe('streamAsk framing', () => {
  const done = JSON.stringify({ type: 'done' })

  async function events(chunks: (string | Uint8Array)[]): Promise<AskEvent[]> {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => rawResponse(chunks)),
    )
    const seen: AskEvent[] = []
    await streamAsk('x', 5, null, (ev) => seen.push(ev))
    return seen
  }

  it('splits CRLF-terminated frames', async () => {
    const seen = await events([`data: {"type":"token","text":"a"}\r\n\r\ndata: ${done}\r\n\r\n`])
    expect(seen).toEqual([{ type: 'token', text: 'a' }, { type: 'done' }])
  })

  it('splits a CRLF separator that straddles two chunks', async () => {
    const seen = await events([`data: {"type":"token","text":"a"}\r\n\r`, `\ndata: ${done}\n\n`])
    expect(seen).toEqual([{ type: 'token', text: 'a' }, { type: 'done' }])
  })

  it('joins a payload spread over several data: lines', async () => {
    const seen = await events([`data: {"type":"token",\ndata: "text":"a"}\n\ndata: ${done}\n\n`])
    expect(seen).toEqual([{ type: 'token', text: 'a' }, { type: 'done' }])
  })

  it('dispatches a last frame that is not followed by a blank line', async () => {
    const seen = await events([`data: {"type":"token","text":"a"}\n\ndata: ${done}`])
    expect(seen).toEqual([{ type: 'token', text: 'a' }, { type: 'done' }])
  })

  it('keeps a multi-byte character that is split across chunks', async () => {
    const bytes = new TextEncoder().encode(
      `data: {"type":"token","text":"\u00e4"}\n\ndata: ${done}\n\n`,
    )
    // Cut inside the two-byte UTF-8 sequence of the umlaut.
    const cut = bytes.indexOf(0xc3) + 1
    const seen = await events([bytes.slice(0, cut), bytes.slice(cut)])
    expect(seen).toEqual([{ type: 'token', text: '\u00e4' }, { type: 'done' }])
  })

  // A generator that fails after the 200 went out closes the stream without `done`. Resolving would
  // let the store render the half-written answer as a complete one.
  it('rejects a stream that ends without a done frame', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => rawResponse(['data: {"type":"token","text":"half an ans"}\n\n'])),
    )
    const seen: AskEvent[] = []
    await expect(streamAsk('x', 5, null, (ev) => seen.push(ev))).rejects.toThrow(
      /ended before the answer was complete/,
    )
    expect(seen).toEqual([{ type: 'token', text: 'half an ans' }])
  })

  it('cancels the reader when the caller callback throws', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"token","text":"a"}\n\n'))
      },
      cancel,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 200 })),
    )
    await expect(
      streamAsk('x', 5, null, () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(cancel).toHaveBeenCalled()
  })
})
