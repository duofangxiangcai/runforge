import type Anthropic from '@anthropic-ai/sdk'
import { Logger } from '@nestjs/common'
import type {
  AgenticMessage,
  AgenticStreamFn,
  AgenticTurn,
  ToolDef,
} from './agentic-answer-generator'
import { errorMessage } from '../../util/error-message'

// The agentic path's use of the Anthropic SDK, on the client `gateway.anthropic(ctx)` hands out: it
// calls the loopback pass-through, so the call gate, the budgets and the ledger row are the
// gateway's and no upstream key is ever in this process's hands. Same field allowlist discipline:
// model / system / messages / tools / max_tokens / thinking, nothing else, no user/network identity
// ever in the payload.

// The default token budget of one round. With thinking on, the thinking is drawn from the same
// budget, so a deployment that sees truncated tool calls passes a larger one to the factory.
export const DEFAULT_MAX_TOKENS = 1024

const logger = new Logger('agentic-streamer')

interface ClaudeToolRequest {
  model: string
  system: string
  messages: AgenticMessage[]
  tools: ToolDef[]
  max_tokens: number
  thinking: { type: 'adaptive' }
}

// The raw-event stream a Claude messages+tools stream yields. Injected so tests use a fake (no real
// call) — same shape/convention as anthropic-streamer.ts's RawEvent, extended with the block-start /
// index / stop_reason fields tool-use accumulation needs (the tier-2 path never needed them because it
// has no tools and therefore only ever streams a single text block).
type RawEvent = {
  type: string
  index?: number
  content_block?: { type: string; id?: string; name?: string; data?: string }
  delta?: {
    type?: string
    text?: string
    partial_json?: string
    thinking?: string
    signature?: string
    stop_reason?: string | null
  }
}
export type MessageStreamFn = (params: ClaudeToolRequest) => AsyncIterable<RawEvent>

interface Accum {
  type: string
  id?: string
  name?: string
  text: string
  json: string
  thinking: string
  signature: string
  data?: string
}

type ContentBlock = AgenticTurn['content'][number]

interface Accumulated {
  blocks: Map<number, Accum>
  stopReason: string | null
}

// Append one content_block_delta to the block it belongs to; only text is forwarded to `onText`.
function applyDelta(block: Accum, delta: RawEvent['delta'], onText: (text: string) => void): void {
  if (delta?.type === 'text_delta' && delta.text) {
    block.text += delta.text
    onText(delta.text)
  } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
    block.json += delta.partial_json
  } else if (delta?.type === 'thinking_delta' && delta.thinking) {
    block.thinking += delta.thinking
  } else if (delta?.type === 'signature_delta' && delta.signature) {
    block.signature += delta.signature
  }
}

// Fold one raw stream event into the turn being accumulated.
function foldEvent(acc: Accumulated, event: RawEvent, onText: (text: string) => void): void {
  if (event.type === 'content_block_start' && event.content_block && event.index !== undefined) {
    acc.blocks.set(event.index, {
      type: event.content_block.type,
      id: event.content_block.id,
      name: event.content_block.name,
      data: event.content_block.data,
      text: '',
      json: '',
      thinking: '',
      signature: '',
    })
  } else if (event.type === 'content_block_delta' && event.index !== undefined) {
    const block = acc.blocks.get(event.index)
    if (block) {
      applyDelta(block, event.delta, onText)
    }
  } else if (event.type === 'message_delta' && event.delta && 'stop_reason' in event.delta) {
    acc.stopReason = event.delta.stop_reason ?? null
  }
}

// One malformed tool_use block (truncated `partial_json`, notably when the turn hits
// `stop_reason === 'max_tokens'`) must not throw away the whole turn: the text block
// already accumulated, and any other tool_use block, are independent and still usable. The
// block itself is kept (dropping it would desync the turn Claude is later re-sent — see the
// thinking-block comment on the caller), with `input: {}` as the safe fallback; what makes
// this a reported skip rather than a silent one is the warning below, since an empty object
// is indistinguishable from a tool call that genuinely took no input.
function parseToolInput(id: string, name: string, json: string): Record<string, unknown> {
  try {
    return JSON.parse(json || '{}') as Record<string, unknown>
  } catch (err) {
    logger.warn(
      `tool_use block ${id} (${name}) had unparseable input, using {}: ` + errorMessage(err),
    )
    return {}
  }
}

// The finished content block an accumulated block becomes, or null when it is dropped.
function toContentBlock(block: Accum): ContentBlock | null {
  if (block.type === 'text') {
    return { type: 'text', text: block.text }
  }
  if (block.type === 'thinking') {
    // Kept verbatim with its signature: an assistant turn re-sent with its tool_use must carry
    // the turn's thinking blocks unmodified, or the API refuses the next round.
    return { type: 'thinking', thinking: block.thinking, signature: block.signature }
  }
  if (block.type === 'redacted_thinking' && block.data !== undefined) {
    return { type: 'redacted_thinking', data: block.data }
  }
  if (block.type !== 'tool_use') {
    return null
  }
  if (!block.id || !block.name) {
    // Malformed: without an id the tool_result cannot answer it, without a name it cannot run.
    // Dropped, but said, so a tool call that vanished from the turn is visible.
    const missing = block.id ? 'name' : 'id'
    logger.warn(
      `tool_use block without ${missing} dropped from the turn (id=${block.id ?? '-'}, name=${block.name ?? '-'})`,
    )
    return null
  }
  return {
    type: 'tool_use',
    id: block.id,
    name: block.name,
    input: parseToolInput(block.id, block.name, block.json),
  }
}

/** What `gateway.anthropic(ctx)` returns: `model` is the purpose, the route behind it is the gateway's. */
interface AnthropicSdk {
  readonly client: Anthropic
  readonly model: string
}

// `sdk` is read once per round: every round is its own gateway call with its own internal token.
export function createAgenticStreamer(
  sdk: () => AnthropicSdk,
  streamFn?: MessageStreamFn,
  maxTokens: number = DEFAULT_MAX_TOKENS,
): AgenticStreamFn {
  return async (params, onText) => {
    const { client, model } = sdk()
    // Cast at the single SDK boundary, in both directions, on purpose. The request: `ToolDef` keeps
    // `input_schema` an open record (the KB tools build it as data), which the SDK's `Tool` type
    // narrows to a `type: 'object'` schema, and the allowlisted request is otherwise a narrow subset
    // of the SDK's parameters. The events: RawEvent declares only the fields the loop below reads.
    const send: MessageStreamFn =
      streamFn ??
      ((request) =>
        client.messages.stream(
          request as unknown as Anthropic.MessageStreamParams,
        ) as unknown as AsyncIterable<RawEvent>)
    const acc: Accumulated = { blocks: new Map<number, Accum>(), stopReason: null }
    const raw = send({
      model,
      system: params.system,
      messages: params.messages,
      tools: params.tools,
      max_tokens: maxTokens,
      thinking: { type: 'adaptive' },
    })

    for await (const event of raw) {
      foldEvent(acc, event, onText)
    }
    if (acc.stopReason === null) {
      // A clean end without a stop reason is an incomplete turn, not a finished one; said here
      // because nothing downstream can tell the two apart from the returned blocks.
      logger.warn('agentic stream ended without a stop_reason; the turn may be incomplete')
    }

    const content: AgenticTurn['content'] = []
    for (const block of acc.blocks.values()) {
      const done = toContentBlock(block)
      if (done) {
        content.push(done)
      }
    }
    return { content, stopReason: acc.stopReason }
  }
}
