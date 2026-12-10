import { randomUUID } from 'node:crypto'

// One model turn of a tool loop over the tool-less chat transport (`./chat-stream.ts`, and the
// model bridge, which serves exactly one system and one user message). The caller folds the
// conversation and its tool definitions into those two texts, asks for `TURN_SCHEMA`, and reads the
// answer back with `parseTurn` as content plus the tool calls the model wants. Two callers: Open
// Code Review's proxy (`mr-review/ocr/ocr-proxy.ts`, which hands the calls back to OCR to run) and
// the review panel's lookup runner (`harness/gate/panel/runner/http-tools.ts`, which runs them
// itself).

/** The JSON object the model answers every translated turn with. */
export const TURN_SCHEMA = {
  name: 'assistant_turn',
  schema: {
    type: 'object',
    properties: {
      content: { type: 'string' },
      tool_calls: {
        type: 'array',
        items: {
          type: 'object',
          properties: { name: { type: 'string' }, arguments: { type: 'object' } },
          required: ['name', 'arguments'],
        },
      },
    },
    required: ['content', 'tool_calls'],
  },
} as const

export interface OpenAiToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface ParsedTurn {
  content: string
  toolCalls: OpenAiToolCall[]
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The model's answer as content plus tool calls. A tool the request did not offer is dropped (OCR
 * would fail the turn on it). An answer that is not the JSON object is taken as plain content, so a
 * model that ignores the format still ends the conversation rather than breaking it.
 */
export function parseTurn(answer: string, toolNames: readonly string[]): ParsedTurn {
  const start = answer.indexOf('{')
  const end = answer.lastIndexOf('}')
  let obj: unknown = null
  if (start >= 0 && end > start) {
    try {
      obj = JSON.parse(answer.slice(start, end + 1))
    } catch {
      obj = null
    }
  }
  if (!isObj(obj) || (typeof obj.content !== 'string' && !Array.isArray(obj.tool_calls))) {
    return { content: answer.trim(), toolCalls: [] }
  }
  const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
  const toolCalls = calls
    .filter((c): c is Obj => isObj(c) && typeof c.name === 'string' && toolNames.includes(c.name))
    .map((c) => ({
      id: `call_${randomUUID().replaceAll('-', '').slice(0, 24)}`,
      type: 'function' as const,
      function: {
        name: c.name as string,
        arguments: JSON.stringify(isObj(c.arguments) ? c.arguments : {}),
      },
    }))
  return { content: typeof obj.content === 'string' ? obj.content : '', toolCalls }
}
