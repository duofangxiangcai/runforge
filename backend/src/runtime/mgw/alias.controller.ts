import { Controller, HttpCode, Inject, Post, Req, Res } from '@nestjs/common'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { boundedBodyReader, type BoundedBodyMiddleware } from '../../core/http/bounded-body'
import { Public } from '../../core/governance/public.decorator'
import { MgwService } from './gateway.service'
import type { Protocol } from './model-port'
import type { RefusalKind } from './mgw.types'

// :3002 model alias for the Workspace CLI (MGW §2, K-310): `model` is `wb-author` / `wb-inner-review`;
// the real model and the upstream key never reach the Pod. The bearer is the Attempt's model token
// (Authorization: Bearer, or x-api-key as Claude Code sends it).
// ponytail: the upstream call streams inside MGW, but the CLI's SSE is replayed from the finished
// (pseudonym-reversed) message, so the CLI sees output only at the end of each turn; relay deltas
// through a StreamReverser if a CLI's own idle timer starts cutting long turns.

export const MGW_ALIAS_PREFIX = 'v1/mgw'
const PATHS = [
  `/api/${MGW_ALIAS_PREFIX}/anthropic/v1/messages`,
  `/api/${MGW_ALIAS_PREFIX}/openai/v1/chat/completions`,
]
export const MGW_ALIAS_MAX_BYTES = 8 * 1024 * 1024

/** Claude Code resends the whole conversation each turn: the alias routes need more than 100 KB. */
export function mgwAliasBody(maxBytes: number = MGW_ALIAS_MAX_BYTES): BoundedBodyMiddleware {
  return boundedBodyReader({
    label: 'mgwAliasBodyReader',
    maxBytes,
    message: `model alias request exceeds ${maxBytes} bytes`,
    matches: (req) => {
      const path = (req.url ?? '').split(/[?#]/, 1)[0].toLowerCase().replace(/\/$/, '')
      const enc = req.headers['content-encoding']
      return req.method === 'POST' && PATHS.includes(path) && (!enc || enc === 'identity')
    },
    decode: (text) => {
      try {
        return text ? JSON.parse(text) : {}
      } catch {
        return {}
      }
    },
  })
}

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj => (v && typeof v === 'object' ? (v as Obj) : {})

function bearerOf(req: IncomingMessage): string {
  const auth = req.headers.authorization
  const m = typeof auth === 'string' ? /^Bearer (.+)$/i.exec(auth) : null
  if (m) return m[1].trim()
  const key = req.headers['x-api-key']
  return typeof key === 'string' ? key.trim() : ''
}

function statusOf(r: RefusalKind, deterministic: boolean): number {
  if (r === 'token-invalid' || r === 'revoked') return 401
  if (
    r === 'token-scope' ||
    r === 'content-filter-403' ||
    r === 'model-refusal' ||
    r === 'tripwire'
  )
    return 403
  if (r === 'balance-402') return 402
  return deterministic ? 400 : 503
}

function errorBody(p: Protocol, refusal: string, message: string): Obj {
  return p === 'anthropic'
    ? {
        type: 'error',
        error: {
          type:
            refusal === 'token-invalid' || refusal === 'revoked'
              ? 'authentication_error'
              : 'invalid_request_error',
          message,
        },
      }
    : { error: { message, type: 'mgw_refusal', code: refusal } }
}

function sse(res: ServerResponse, event: string | null, data: unknown): void {
  res.write(
    `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`,
  )
}

function replayAnthropic(res: ServerResponse, m: Obj): void {
  const usage = obj(m.usage)
  const content = Array.isArray(m.content) ? m.content.map(obj) : []
  sse(res, 'message_start', {
    type: 'message_start',
    message: { ...m, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } },
  })
  content.forEach((b, index) => {
    const start =
      b.type === 'tool_use'
        ? { type: 'tool_use', id: b.id, name: b.name, input: {} }
        : b.type === 'thinking'
          ? { type: 'thinking', thinking: '' }
          : b.type === 'text'
            ? { type: 'text', text: '' }
            : b
    sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: start })
    if (b.type === 'text')
      sse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: b.text ?? '' },
      })
    if (b.type === 'tool_use')
      sse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input ?? {}) },
      })
    if (b.type === 'thinking') {
      sse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'thinking_delta', thinking: b.thinking ?? '' },
      })
      if (b.signature)
        sse(res, 'content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'signature_delta', signature: b.signature },
        })
    }
    sse(res, 'content_block_stop', { type: 'content_block_stop', index })
  })
  sse(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: m.stop_reason ?? 'end_turn', stop_sequence: null },
    usage: { output_tokens: usage.output_tokens ?? 0 },
  })
  sse(res, 'message_stop', { type: 'message_stop' })
}

function replayOpenai(res: ServerResponse, m: Obj, withUsage: boolean): void {
  const choice = obj(Array.isArray(m.choices) ? m.choices[0] : undefined)
  const msg = obj(choice.message)
  const base = {
    id: m.id,
    object: 'chat.completion.chunk',
    model: m.model,
    created: Math.floor(Date.now() / 1000),
  }
  const calls = Array.isArray(msg.tool_calls)
    ? msg.tool_calls.map((c, index) => ({ index, ...obj(c) }))
    : undefined
  sse(res, null, {
    ...base,
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          content: msg.content ?? '',
          ...(calls ? { tool_calls: calls } : {}),
        },
        finish_reason: null,
      },
    ],
  })
  sse(res, null, {
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason ?? 'stop' }],
  })
  if (withUsage) sse(res, null, { ...base, choices: [], usage: m.usage })
  sse(res, null, '[DONE]')
}

@Public('attempt-token')
@Controller(MGW_ALIAS_PREFIX)
export class MgwAliasController {
  constructor(@Inject(MgwService) private readonly mgw: MgwService) {}

  @Post('anthropic/v1/messages')
  @HttpCode(200)
  anthropic(
    @Req() req: IncomingMessage & { body?: unknown },
    @Res() res: ServerResponse,
  ): Promise<void> {
    return this.handle('anthropic', req, res)
  }

  @Post('openai/v1/chat/completions')
  @HttpCode(200)
  openai(
    @Req() req: IncomingMessage & { body?: unknown },
    @Res() res: ServerResponse,
  ): Promise<void> {
    return this.handle('openai', req, res)
  }

  private async handle(
    p: Protocol,
    req: IncomingMessage & { body?: unknown },
    res: ServerResponse,
  ): Promise<void> {
    const body = obj(req.body)
    const ctl = new AbortController()
    res.on('close', () => {
      if (!res.writableFinished) ctl.abort()
    })
    const json = (status: number, data: unknown): void => {
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(data))
    }
    const out = await this.mgw.aliasCall(p, bearerOf(req), body, ctl.signal)
    if ('tokenRefusal' in out)
      return json(
        statusOf(out.tokenRefusal, true),
        errorBody(p, out.tokenRefusal, `mgw ${out.tokenRefusal}`),
      )
    const r = out.result
    if (!r.ok || !out.message) {
      const refusal = r.ok ? 'transient-exhausted' : r.refusal
      const evidence = r.ok ? 'no message' : r.evidence
      return json(
        statusOf(refusal, !r.ok && r.deterministic),
        errorBody(p, refusal, `mgw ${refusal}: ${evidence}`),
      )
    }
    if (body.stream !== true) return json(200, out.message)
    res.statusCode = 200
    res.setHeader('content-type', 'text/event-stream')
    res.setHeader('cache-control', 'no-cache')
    if (p === 'anthropic') replayAnthropic(res, out.message)
    else replayOpenai(res, out.message, obj(body.stream_options).include_usage === true)
    res.end()
  }
}
