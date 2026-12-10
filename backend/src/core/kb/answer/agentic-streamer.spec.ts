import { Logger } from '@nestjs/common'
import { createAgenticStreamer, DEFAULT_MAX_TOKENS, type MessageStreamFn } from './agentic-streamer'

const sdk = () => ({ client: {} as never, model: 'm' })

describe('createAgenticStreamer', () => {
  it('accumulates a text-only turn: streams text via onText, resolves with the full text block', async () => {
    const fakeStream: MessageStreamFn = () =>
      (async function* () {
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text' } }
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'hello ' },
        }
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'world' },
        }
        yield { type: 'message_delta', delta: { stop_reason: 'end_turn' } }
        yield { type: 'message_stop' }
      })()
    const streamer = createAgenticStreamer(sdk, fakeStream)

    const streamed: string[] = []
    const turn = await streamer(
      { system: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
      (t) => streamed.push(t),
    )
    expect(streamed.join('')).toBe('hello world')
    expect(turn.content).toEqual([{ type: 'text', text: 'hello world' }])
    expect(turn.stopReason).toBe('end_turn')
  })

  it('accumulates a tool_use turn from streamed input_json_delta chunks', async () => {
    const fakeStream: MessageStreamFn = () =>
      (async function* () {
        yield {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'kb_search' },
        }
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"que' },
        }
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: 'ry":"sepa"}' },
        }
        yield { type: 'message_delta', delta: { stop_reason: 'tool_use' } }
        yield { type: 'message_stop' }
      })()
    const streamer = createAgenticStreamer(sdk, fakeStream)

    const turn = await streamer(
      { system: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
      () => {},
    )
    expect(turn.content).toEqual([
      { type: 'tool_use', id: 'toolu_1', name: 'kb_search', input: { query: 'sepa' } },
    ])
    expect(turn.stopReason).toBe('tool_use')
  })

  // Both cases above stream a single block at index 0, so "returns the blocks" and "returns the first
  // block" are the same answer. The shape they miss is the ordinary one: a short text preamble followed
  // by the tool_use. Keeping only the first block hands the caller a turn with no tool_use in it, and
  // AgenticAnswerGenerator reads "no tool_use" as "the model is done" — so the agentic loop would end on
  // round 1 and serve the preamble as the answer.
  it('accumulates every content block of a turn, in order, not just the first', async () => {
    const fakeStream: MessageStreamFn = () =>
      (async function* () {
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text' } }
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Let me look that up.' },
        }
        yield {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_2', name: 'kb_search' },
        }
        yield {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"query":"sepa"}' },
        }
        yield { type: 'message_delta', delta: { stop_reason: 'tool_use' } }
        yield { type: 'message_stop' }
      })()
    const streamer = createAgenticStreamer(sdk, fakeStream)

    const streamed: string[] = []
    const turn = await streamer(
      { system: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools: [] },
      (t) => streamed.push(t),
    )
    expect(turn.content).toEqual([
      { type: 'text', text: 'Let me look that up.' },
      { type: 'tool_use', id: 'toolu_2', name: 'kb_search', input: { query: 'sepa' } },
    ])
    // The preamble is still streamed to the caller as it arrives; only the tool_use ends the round.
    expect(streamed.join('')).toBe('Let me look that up.')
    expect(turn.stopReason).toBe('tool_use')
  })

  it('sends only the allowlisted request fields, including tools', async () => {
    let captured: Record<string, unknown> | undefined
    const fakeStream: MessageStreamFn = (params) => {
      captured = params as unknown as Record<string, unknown>
      return (async function* () {
        yield { type: 'message_stop' }
      })()
    }
    const streamer = createAgenticStreamer(sdk, fakeStream)
    await streamer(
      {
        system: 'SYS',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'kb_search', description: 'd', input_schema: {} }],
      },
      () => {},
    )
    const allowed = new Set(['model', 'system', 'messages', 'tools', 'max_tokens', 'thinking'])
    expect(Object.keys(captured!).every((k) => allowed.has(k))).toBe(true)
    expect('metadata' in captured!).toBe(false)
    expect(captured!.tools).toEqual([{ name: 'kb_search', description: 'd', input_schema: {} }])
  })
})

describe('createAgenticStreamer, on the gateway client', () => {
  const params = { system: 'S', messages: [], tools: [] }

  it('sends the purpose alias the gateway handed out as the model, and asks for it once per round', async () => {
    const models: string[] = []
    const fake: MessageStreamFn = (p) => {
      models.push(p.model)
      return (async function* () {
        yield { type: 'message_stop' }
      })()
    }
    const counted = jest.fn(() => ({ client: {} as never, model: 'kb-agentic' }))
    const streamer = createAgenticStreamer(counted, fake)
    await streamer(params, () => {})
    await streamer(params, () => {})
    expect(models).toEqual(['kb-agentic', 'kb-agentic'])
    expect(counted).toHaveBeenCalledTimes(2)
  })

  it('lets an upstream error through untouched (the gateway has already booked it)', async () => {
    const fake: MessageStreamFn = () =>
      (async function* () {
        throw Object.assign(new Error('x'), { status: 429 })
        yield { type: 'ping' }
      })()
    await expect(createAgenticStreamer(sdk, fake)(params, () => {})).rejects.toThrow('x')
  })
})

describe('createAgenticStreamer thinking and malformed blocks', () => {
  const params = { system: 'S', messages: [{ role: 'user' as const, content: 'q' }], tools: [] }
  afterEach(() => jest.restoreAllMocks())

  it('keeps thinking and redacted_thinking blocks, signature included, in stream order', async () => {
    const fake: MessageStreamFn = () =>
      (async function* () {
        yield {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking' },
        }
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'look ' },
        }
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'up' },
        }
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'sig-1' },
        }
        yield {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'redacted_thinking', data: 'opaque' },
        }
        yield {
          type: 'content_block_start',
          index: 2,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'kb_search' },
        }
        yield {
          type: 'content_block_delta',
          index: 2,
          delta: { type: 'input_json_delta', partial_json: '{}' },
        }
        yield { type: 'message_delta', delta: { stop_reason: 'tool_use' } }
      })()
    const turn = await createAgenticStreamer(sdk, fake)(params, () => {})
    expect(turn.content).toEqual([
      { type: 'thinking', thinking: 'look up', signature: 'sig-1' },
      { type: 'redacted_thinking', data: 'opaque' },
      { type: 'tool_use', id: 'toolu_1', name: 'kb_search', input: {} },
    ])
  })

  it('says so when it drops a tool_use block that has no id', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const fake: MessageStreamFn = () =>
      (async function* () {
        yield {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', name: 'kb_read' },
        }
        yield { type: 'message_delta', delta: { stop_reason: 'tool_use' } }
      })()
    const turn = await createAgenticStreamer(sdk, fake)(params, () => {})
    expect(turn.content).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('without id dropped'))
  })

  it('says so when the stream ends without a stop reason', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const fake: MessageStreamFn = () =>
      (async function* () {
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text' } }
      })()
    const turn = await createAgenticStreamer(sdk, fake)(params, () => {})
    expect(turn.stopReason).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('without a stop_reason'))
  })

  it('sends the token budget the factory was given, and the default without one', async () => {
    const seen: number[] = []
    const fake: MessageStreamFn = (p) => {
      seen.push(p.max_tokens)
      return (async function* () {
        yield { type: 'message_delta', delta: { stop_reason: 'end_turn' } }
      })()
    }
    await createAgenticStreamer(sdk, fake)(params, () => {})
    await createAgenticStreamer(sdk, fake, 4096)(params, () => {})
    expect(seen).toEqual([DEFAULT_MAX_TOKENS, 4096])
  })
})
