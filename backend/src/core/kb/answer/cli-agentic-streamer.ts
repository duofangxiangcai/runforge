import type { TextStreamFn } from './anthropic-answer-generator'
import type {
  AgenticContentBlock,
  AgenticMessage,
  AgenticStreamFn,
  ToolDef,
} from './agentic-answer-generator'
import { createClaudeCliStreamer, type ClaudeCliConfig } from './claude-cli-streamer'

// The agentic loop (AgenticAnswerGenerator) needs an AgenticStreamFn — a model round that can emit
// tool_use blocks the backend executes and feeds back. The Anthropic SDK does this natively
// (agentic-streamer.ts). The local `claude` CLI cannot (it is headless text-in/text-out with its own
// tools disabled), yet the fast path already answers through it with no API key. This adapter closes
// that gap so "deep search" works whenever ANY model is available, not only when an API key is set:
// it renders the tool set + conversation as text, drives the CLI text streamer, and parses a
// one-line text protocol (`TOOL_CALL {json}`) back into a synthetic tool_use turn. Anything that is
// not a parseable tool call is treated as the final answer (fail-open: a garbled protocol line can
// never wedge the loop, it just ends the round with whatever text came back).

const TOOL_CALL_MARKER = 'TOOL_CALL'

// One-line-protocol instructions appended to the KB system prompt. Kept terse and imperative — the
// model must choose between "emit exactly one TOOL_CALL line" and "write the final answer".
export function renderToolInstructions(tools: ToolDef[]): string {
  const lines = tools.map((t) => {
    const props = (t.input_schema?.properties ?? {}) as Record<string, unknown>
    return `- ${t.name}: ${t.description} input keys: ${JSON.stringify(props)}`
  })
  return [
    'To look something up, respond with ONE line and nothing else:',
    `${TOOL_CALL_MARKER} {"name": "<tool>", "input": { ... }}`,
    'Call one tool at a time. Available tools:',
    ...lines,
    'When you have gathered enough, do NOT call a tool — write your final answer, citing each claim ' +
      'with its source number in square brackets, e.g. [1].',
  ].join('\n')
}

// Flatten the accumulating AgenticMessage[] into a single transcript the (stateless) CLI can read on
// each round. Mirrors the roles the loop pushes: the user question, our own assistant tool_use turns,
// and the tool_result turns the loop feeds back.
export function renderTranscript(messages: AgenticMessage[]): string {
  return messages.flatMap(messageParts).join('\n\n')
}

// One message's transcript parts, in content order.
function messageParts(m: AgenticMessage): string[] {
  if (m.role === 'user') {
    return typeof m.content === 'string'
      ? [`USER: ${m.content}`]
      : m.content.map((r) => `TOOL RESULT: ${r.content}`)
  }
  const parts: string[] = []
  for (const b of m.content) {
    if (b.type === 'text') {
      parts.push(`ASSISTANT: ${b.text}`)
    } else if (b.type === 'tool_use') {
      parts.push(`ASSISTANT (tool call): ${JSON.stringify({ name: b.name, input: b.input })}`)
    }
  }
  return parts
}

// Everything the model is allowed to put between the marker and the `{`: whitespace, a colon, and a
// fenced-code opener. A marker followed by PROSE is the model talking about the protocol, not using
// it, and the old `indexOf('{', …)` happily ran past that prose to the first brace anywhere later —
// so a JSON object merely quoted in the answer was executed as a tool call. Every marker in the
// text is tried, so a prose mention no longer hides a real call that follows it.
const MARKER_GAP = /^[\s:]*(?:```[a-z]*\s*)?$/i

function findObjectStart(text: string): number {
  for (let marker = text.indexOf(TOOL_CALL_MARKER); marker >= 0; ) {
    const after = marker + TOOL_CALL_MARKER.length
    const brace = text.indexOf('{', after)
    if (brace < 0) {
      return -1
    }
    if (MARKER_GAP.test(text.slice(after, brace))) {
      return brace
    }
    marker = text.indexOf(TOOL_CALL_MARKER, after)
  }
  return -1
}

// Brace-balanced, and STRING-AWARE. Counting every brace treats one inside a JSON string value
// (`{"query": "a } b"}`, a code snippet the model is searching for) as structural: the object ends
// early, JSON.parse fails, parseToolCall returns null and the caller silently serves the tool call
// as the final answer. Returns -1 when the object never closes.
function findObjectEnd(text: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) {
        return i
      }
    }
  }
  return -1
}

// Extract the first `TOOL_CALL {json}` from the model's text, tolerating surrounding prose and a
// possibly multi-line JSON object (brace-balanced scan). Returns null when there is no valid call —
// the caller then treats the whole text as the final answer.
export function parseToolCall(
  text: string,
): { name: string; input: Record<string, unknown> } | null {
  const start = findObjectStart(text)
  if (start < 0) {
    return null
  }
  const end = findObjectEnd(text, start)
  if (end < 0) {
    return null
  }
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as {
      name?: unknown
      input?: unknown
    }
    if (typeof parsed.name !== 'string') {
      return null
    }
    const input =
      parsed.input && typeof parsed.input === 'object'
        ? (parsed.input as Record<string, unknown>)
        : {}
    return { name: parsed.name, input }
  } catch {
    return null
  }
}

// Build an AgenticStreamFn over ANY text streamer (claude CLI, opencode, ...): this layer only adds
// the tool text-protocol on top. The synthetic tool id keeps the `cli-` prefix so transcripts stay
// unchanged.
export function textAgenticStreamer(text: TextStreamFn): AgenticStreamFn {
  return async (params, onText) => {
    const system =
      params.tools.length > 0
        ? `${params.system}\n\n${renderToolInstructions(params.tools)}`
        : params.system

    let full = ''
    for await (const delta of text({ system, userText: renderTranscript(params.messages) })) {
      full += delta
    }

    const call = params.tools.length > 0 ? parseToolCall(full) : null
    if (call) {
      const block: AgenticContentBlock = {
        type: 'tool_use',
        id: `cli-${call.name}`,
        name: call.name,
        input: call.input,
      }
      return { content: [block], stopReason: 'tool_use' }
    }

    onText(full)
    return { content: [{ type: 'text', text: full }], stopReason: 'end_turn' }
  }
}

// The local claude CLI binding: createClaudeCliStreamer does the spawn/auth/stream-json parsing.
export function createCliAgenticStreamer(config: ClaudeCliConfig): AgenticStreamFn {
  return textAgenticStreamer(createClaudeCliStreamer(config))
}
