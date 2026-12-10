import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import type { AgenticMessage, ToolDef } from './agentic-answer-generator'
import type { TextStreamFn } from './anthropic-answer-generator'
import {
  createCliAgenticStreamer,
  parseToolCall,
  renderToolInstructions,
  renderTranscript,
  textAgenticStreamer,
} from './cli-agentic-streamer'

const TOOLS: ToolDef[] = [
  {
    name: 'kb_search',
    description: 'Search the knowledge base.',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  },
  {
    name: 'kb_read',
    description: 'Read a document.',
    input_schema: { type: 'object', properties: { documentId: { type: 'string' } } },
  },
]

// A spawn stand-in that streams `text` back as one stream-json text_delta line, then closes 0. Shape
// matches what createClaudeCliStreamer consumes (stdout NDJSON + a 'close' event with an exit code).
function fakeSpawn(text: string, exitCode = 0) {
  return (() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: Readable
      stdin: { end: (s: string) => void; on: () => void }
    }
    const line =
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
      }) + '\n'
    child.stdout = Readable.from([line])
    child.stdin = { end: () => undefined, on: () => undefined }
    child.stdout.on('end', () => child.emit('close', exitCode))
    return child
  }) as never
}

describe('parseToolCall', () => {
  it('extracts a one-line TOOL_CALL', () => {
    expect(parseToolCall('TOOL_CALL {"name": "kb_search", "input": {"query": "SLA"}}')).toEqual({
      name: 'kb_search',
      input: { query: 'SLA' },
    })
  })

  it('tolerates surrounding prose and multi-line JSON', () => {
    const text =
      'Let me look.\nTOOL_CALL {\n  "name": "kb_read",\n  "input": {"documentId": "d1"}\n}\nok'
    expect(parseToolCall(text)).toEqual({ name: 'kb_read', input: { documentId: 'd1' } })
  })

  it('returns null for a plain answer (no marker)', () => {
    expect(parseToolCall('The SLA is defined in [1].')).toBeNull()
  })

  it('returns null on malformed JSON rather than throwing', () => {
    expect(parseToolCall('TOOL_CALL {name: kb_search')).toBeNull()
  })

  it('returns null when name is missing', () => {
    expect(parseToolCall('TOOL_CALL {"input": {"query": "x"}}')).toBeNull()
  })

  it('does not count braces that sit inside a JSON string value', () => {
    // The brace-balanced scan used to end the object at the first unmatched-looking `}` even when it
    // was inside a string, so the slice was invalid JSON, parseToolCall returned null and the caller
    // silently treated the tool call as the model's final answer.
    expect(parseToolCall('TOOL_CALL {"name": "kb_search", "input": {"query": "a } b"}}')).toEqual({
      name: 'kb_search',
      input: { query: 'a } b' },
    })
    expect(parseToolCall('TOOL_CALL {"name": "kb_search", "input": {"query": "{ { {"}}')).toEqual({
      name: 'kb_search',
      input: { query: '{ { {' },
    })
  })

  it('honours backslash escapes inside a JSON string value', () => {
    expect(
      parseToolCall('TOOL_CALL {"name": "kb_search", "input": {"query": "quote \\" then }"}}'),
    ).toEqual({ name: 'kb_search', input: { query: 'quote " then }' } })
  })

  it('ignores a marker that prose separates from the JSON object', () => {
    expect(
      parseToolCall('I could emit a TOOL_CALL but the answer is already here: {"name": "x"}'),
    ).toBeNull()
  })

  it('still finds a real call after a prose mention of the marker', () => {
    const text =
      'I could emit a TOOL_CALL here, but I will not.\nTOOL_CALL {"name": "kb_read", "input": {}}'
    expect(parseToolCall(text)).toEqual({ name: 'kb_read', input: {} })
  })

  it('accepts the JSON object inside a fenced block after the marker', () => {
    expect(parseToolCall('TOOL_CALL\n```json\n{"name": "kb_read", "input": {}}\n```')).toEqual({
      name: 'kb_read',
      input: {},
    })
  })
})

describe('renderToolInstructions', () => {
  it('names every tool and the one-line protocol', () => {
    const s = renderToolInstructions(TOOLS)
    expect(s).toContain('TOOL_CALL')
    expect(s).toContain('kb_search')
    expect(s).toContain('kb_read')
  })
})

describe('renderTranscript', () => {
  // The CLI is stateless: this transcript is the model's ENTIRE memory of the conversation, and the
  // agentic loop feeds it exactly the parallel-tool_use shape the SDK path was just pinned for — one
  // assistant turn carrying several blocks, answered by one user turn carrying several tool_results.
  // Every `m.content` here therefore has more than one element, so rendering "the content" and
  // rendering "content[0]" cannot look alike; the whole transcript is compared part-for-part, which
  // pins the order too (a tool_result must follow the call it answers to read as a conversation).
  it('flattens every block of every message, in order, into the transcript', () => {
    const messages: AgenticMessage[] = [
      { role: 'user', content: 'what is the SLA?' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me look both up.' },
          { type: 'tool_use', id: 'x', name: 'kb_search', input: { query: 'SLA' } },
          { type: 'tool_use', id: 'y', name: 'kb_read', input: { documentId: 'd1' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'x', content: 'found SLA doc' },
          { type: 'tool_result', tool_use_id: 'y', content: 'd1 says 4 hours' },
        ],
      },
    ]
    expect(renderTranscript(messages).split('\n\n')).toEqual([
      'USER: what is the SLA?',
      'ASSISTANT: Let me look both up.',
      'ASSISTANT (tool call): {"name":"kb_search","input":{"query":"SLA"}}',
      'ASSISTANT (tool call): {"name":"kb_read","input":{"documentId":"d1"}}',
      'TOOL RESULT: found SLA doc',
      'TOOL RESULT: d1 says 4 hours',
    ])
  })
})

describe('createCliAgenticStreamer', () => {
  it('returns a tool_use turn when the CLI emits a TOOL_CALL', async () => {
    const stream = createCliAgenticStreamer({
      bin: 'claude',
      model: 'claude-opus-4-8',
      spawnFn: fakeSpawn('TOOL_CALL {"name": "kb_search", "input": {"query": "SLA"}}'),
    })
    const onText = jest.fn()
    const turn = await stream(
      { system: 'S', messages: [{ role: 'user', content: 'q' }], tools: TOOLS },
      onText,
    )

    expect(turn.content).toEqual([
      { type: 'tool_use', id: 'cli-kb_search', name: 'kb_search', input: { query: 'SLA' } },
    ])
    expect(onText).not.toHaveBeenCalled()
  })

  it('returns a text turn and streams onText when the CLI emits a plain answer', async () => {
    const stream = createCliAgenticStreamer({
      bin: 'claude',
      model: 'claude-opus-4-8',
      spawnFn: fakeSpawn('The SLA is defined in [1].'),
    })
    const onText = jest.fn()
    const turn = await stream(
      { system: 'S', messages: [{ role: 'user', content: 'q' }], tools: TOOLS },
      onText,
    )

    expect(turn.content).toEqual([{ type: 'text', text: 'The SLA is defined in [1].' }])
    expect(onText).toHaveBeenCalledWith('The SLA is defined in [1].')
  })
})

describe('textAgenticStreamer', () => {
  const fake = (out: string, seen: { system?: string }): TextStreamFn =>
    async function* (input) {
      seen.system = input.system
      yield out
    }

  it('turns a TOOL_CALL from any text streamer into a tool_use turn', async () => {
    const seen: { system?: string } = {}
    const stream = textAgenticStreamer(
      fake('TOOL_CALL {"name":"kb_search","input":{"q":"x"}}', seen),
    )
    const turn = await stream(
      { system: 'S', messages: [{ role: 'user', content: 'q' }], tools: TOOLS },
      jest.fn(),
    )

    expect(turn.stopReason).toBe('tool_use')
    expect(turn.content).toEqual([
      { type: 'tool_use', id: 'cli-kb_search', name: 'kb_search', input: { q: 'x' } },
    ])
    expect(seen.system).toContain('TOOL_CALL')
  })

  it('ends the turn with the text for a plain answer', async () => {
    const onText = jest.fn()
    const stream = textAgenticStreamer(fake('Done [1].', {}))
    const turn = await stream(
      { system: 'S', messages: [{ role: 'user', content: 'q' }], tools: TOOLS },
      onText,
    )

    expect(turn.stopReason).toBe('end_turn')
    expect(onText).toHaveBeenCalledTimes(1)
    expect(onText).toHaveBeenCalledWith('Done [1].')
  })
})
