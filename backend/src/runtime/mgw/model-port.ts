import { randomUUID } from 'node:crypto'
import { parseChatSse } from '../../core/model-http/chat-stream'
import { policyOf } from '../../edges/ext/ports/subject-policy'
import { ExtPortError, type OutboundWrapper, type RawResponse } from '../../edges/ext/ports/types'
import type { RefusalKind, TokenUsage } from './mgw.types'
import { HOUR_MS } from '../../core/util/duration'

// ModelPort (EXT.md §2.3, integration R3): one streamed upstream call to an Anthropic- or
// OpenAI-protocol route through the EXT outbound wrapper, subject `provider:<name>`. It lives in MGW
// because EXT has no ModelPort yet; the upstream key is handed in and never logged.
// Stream rules (K-303, K-304): first output within 180 s, idle <= 60 s; before output the wrapper's
// transportRetry retries (<= 5, <= 20 on 429, Retry-After <= 60 s); after output never.

export type Protocol = 'anthropic' | 'openai'

export interface RouteTarget {
  id: string
  provider: string
  model: string
  protocol: Protocol
  endpoint: string
}

export interface StreamRules {
  firstOutputMs: number
  idleMs: number
}

export const DEFAULT_STREAM_RULES: StreamRules = { firstOutputMs: 180_000, idleMs: 60_000 }

export interface SendInput {
  route: RouteTarget
  body: Record<string, unknown>
  apiKey: string | null
  signal?: AbortSignal
  deadlineAt?: number
  onText?: (delta: string) => void
  onFirstOutput?: () => void
  rules?: StreamRules
  correlationId: string
}

export interface Assembled {
  message: Record<string, unknown>
  text: string
  toolCalls: unknown[]
  usage: TokenUsage
  stop: string | null
}

export type SendResult =
  | ({ kind: 'ok'; retries: number; firstOutputMs: number | null } & Assembled)
  | ({ kind: 'cut'; retries: number; firstOutputMs: number | null; revoked: boolean } & Assembled)
  | { kind: 'refused'; refusal: RefusalKind; retries: number; evidence: string; status?: number }

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj => (v && typeof v === 'object' ? (v as Obj) : {})
const finiteOrZero = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

function urlOf(r: RouteTarget): string {
  const base = r.endpoint.replace(/\/+$/, '')
  if (r.protocol === 'anthropic')
    return base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
  return `${base}/chat/completions`
}

function headersOf(r: RouteTarget, key: string | null): Record<string, string> {
  const h: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
  }
  if (r.protocol === 'anthropic') {
    h['anthropic-version'] = '2023-06-01'
    if (key) h['x-api-key'] = key
  } else if (key) {
    h.authorization = `Bearer ${key}`
  }
  // opencode-go's Go plan rejects an inference request without a session header (MissingSessionID);
  // a fresh id per call keeps each call independently routable.
  if (r.provider === 'opencode-go' || r.endpoint.includes('opencode.ai'))
    h['x-opencode-session'] = randomUUID()
  return h
}

/** Assembles one protocol stream into the final non-stream response shape. */
export class StreamAssembler {
  private readonly msg: Obj = {}
  private readonly blocks: Obj[] = []
  private readonly partialJson: string[] = []
  private text = ''
  private readonly calls: {
    id?: string
    type: 'function'
    function: { name: string; arguments: string }
  }[] = []
  private stop: string | null = null
  private usage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  output = false
  upstreamError: string | null = null

  constructor(private readonly protocol: Protocol) {}

  /** Returns the text delta carried by this event ('' when none). */
  event(e: Obj): string {
    return this.protocol === 'anthropic' ? this.anthropic(e) : this.openai(e)
  }

  private anthropic(e: Obj): string {
    switch (e.type) {
      case 'message_start': {
        Object.assign(this.msg, obj(e.message))
        this.mergeAnthropicUsage(obj(obj(e.message).usage))
        return ''
      }
      case 'content_block_start': {
        const i = finiteOrZero(e.index)
        this.blocks[i] = { ...obj(e.content_block) }
        this.partialJson[i] = ''
        return ''
      }
      case 'content_block_delta': {
        const i = finiteOrZero(e.index)
        const d = obj(e.delta)
        const b = (this.blocks[i] ??= { type: 'text', text: '' })
        this.output = true
        if (d.type === 'text_delta' && typeof d.text === 'string') {
          b.text = String(b.text ?? '') + d.text
          this.text += d.text
          return d.text
        }
        if (d.type === 'input_json_delta' && typeof d.partial_json === 'string')
          this.partialJson[i] += d.partial_json
        else if (d.type === 'thinking_delta' && typeof d.thinking === 'string')
          b.thinking = String(b.thinking ?? '') + d.thinking
        else if (d.type === 'signature_delta' && typeof d.signature === 'string')
          b.signature = d.signature
        return ''
      }
      case 'content_block_stop': {
        const i = finiteOrZero(e.index)
        const b = this.blocks[i]
        if (b && b.type === 'tool_use') {
          try {
            b.input = this.partialJson[i] ? JSON.parse(this.partialJson[i]) : {}
          } catch {
            b.input = {}
          }
        }
        return ''
      }
      case 'message_delta': {
        const d = obj(e.delta)
        if (typeof d.stop_reason === 'string') this.stop = d.stop_reason
        this.mergeAnthropicUsage(obj(e.usage))
        return ''
      }
      case 'error':
        this.upstreamError = String(obj(e.error).type ?? 'error')
        return ''
      default:
        return ''
    }
  }

  private mergeAnthropicUsage(u: Obj): void {
    if (typeof u.input_tokens === 'number') this.usage.input = finiteOrZero(u.input_tokens)
    if (typeof u.output_tokens === 'number') this.usage.output = finiteOrZero(u.output_tokens)
    if (typeof u.cache_read_input_tokens === 'number')
      this.usage.cacheRead = finiteOrZero(u.cache_read_input_tokens)
    if (typeof u.cache_creation_input_tokens === 'number')
      this.usage.cacheWrite = finiteOrZero(u.cache_creation_input_tokens)
  }

  private openai(e: Obj): string {
    if (typeof e.id === 'string') this.msg.id = e.id
    if (typeof e.model === 'string') this.msg.model = e.model
    if (e.error) {
      this.upstreamError = String(obj(e.error).message ?? 'error')
      return ''
    }
    const u = obj(e.usage)
    if (typeof u.prompt_tokens === 'number') {
      const cached = finiteOrZero(obj(u.prompt_tokens_details).cached_tokens)
      this.usage = {
        input: Math.max(0, finiteOrZero(u.prompt_tokens) - cached),
        output: finiteOrZero(u.completion_tokens),
        cacheRead: cached,
        cacheWrite: 0,
      }
    }
    let delta = ''
    for (const c of Array.isArray(e.choices) ? e.choices : []) {
      const ch = obj(c)
      const d = obj(ch.delta)
      if (typeof ch.finish_reason === 'string') this.stop = ch.finish_reason
      if (typeof d.content === 'string' && d.content) {
        this.output = true
        this.text += d.content
        delta += d.content
      }
      for (const tc of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
        const t = obj(tc)
        const i = finiteOrZero(t.index)
        const f = obj(t.function)
        const call = (this.calls[i] ??= { type: 'function', function: { name: '', arguments: '' } })
        if (typeof t.id === 'string') call.id = t.id
        if (typeof f.name === 'string') call.function.name += f.name
        if (typeof f.arguments === 'string') call.function.arguments += f.arguments
        this.output = true
      }
    }
    return delta
  }

  result(): Assembled {
    if (this.protocol === 'anthropic') {
      const content = this.blocks.filter(Boolean)
      return {
        message: {
          ...this.msg,
          type: 'message',
          role: 'assistant',
          content,
          stop_reason: this.stop,
          usage: {
            input_tokens: this.usage.input,
            output_tokens: this.usage.output,
            cache_read_input_tokens: this.usage.cacheRead,
            cache_creation_input_tokens: this.usage.cacheWrite,
          },
        },
        text: this.text,
        toolCalls: content.filter((b) => b.type === 'tool_use'),
        usage: this.usage,
        stop: this.stop,
      }
    }
    const calls = this.calls.filter(Boolean)
    return {
      message: {
        id: this.msg.id ?? 'mgw',
        object: 'chat.completion',
        model: this.msg.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: this.text,
              ...(calls.length ? { tool_calls: calls } : {}),
            },
            finish_reason: this.stop,
          },
        ],
        usage: {
          prompt_tokens: this.usage.input + this.usage.cacheRead,
          completion_tokens: this.usage.output,
          prompt_tokens_details: { cached_tokens: this.usage.cacheRead },
        },
      },
      text: this.text,
      toolCalls: calls,
      usage: this.usage,
      stop: this.stop,
    }
  }
}

function timeoutError(msg: string): Error {
  const e = new Error(msg)
  e.name = 'TimeoutError'
  return e
}

type Outcome = { cut: false; a: Assembled } | { cut: true; a: Assembled; revoked: boolean }

export async function sendModel(wrapper: OutboundWrapper, input: SendInput): Promise<SendResult> {
  const rules = input.rules ?? DEFAULT_STREAM_RULES
  const route = input.route
  let tries = 0
  let firstOutputMs: number | null = null
  let streamTimeout = false

  const exec = async (wrapperSignal: AbortSignal): Promise<RawResponse<Outcome>> => {
    tries++
    const local = new AbortController()
    const onAbort = (): void => local.abort()
    wrapperSignal.addEventListener('abort', onAbort, { once: true })
    const started = Date.now()
    let timer: NodeJS.Timeout | undefined
    let fired: 'first' | 'idle' | 'deadline' | null = null
    const arm = (ms: number, why: 'first' | 'idle'): void => {
      if (timer) clearTimeout(timer)
      const left = input.deadlineAt !== undefined ? input.deadlineAt - Date.now() : Infinity
      const wait = Math.min(ms, left)
      timer = setTimeout(
        () => {
          fired = wait < ms ? 'deadline' : why
          local.abort()
        },
        Math.max(0, wait),
      )
    }
    const asm = new StreamAssembler(route.protocol)
    try {
      arm(rules.firstOutputMs, 'first')
      const res = await fetch(urlOf(route), {
        method: 'POST',
        headers: headersOf(route, input.apiKey),
        body: JSON.stringify(input.body),
        signal: local.signal,
      })
      if (!res.ok) {
        const text = (await res.text().catch(() => '')).slice(0, 500)
        if (res.status === 429 || res.status >= 500) {
          const ra = Number(res.headers.get('retry-after'))
          return {
            ok: false,
            status: res.status,
            error: `upstream ${res.status}`,
            ...(Number.isFinite(ra) && ra > 0 ? { retryAfterS: ra } : {}),
          }
        }
        // Deterministic answers: never retried, never fed to the breaker.
        throw new ExtPortError(
          'core/external:malformed',
          `upstream ${res.status}: ${text.replace(/\s+/g, ' ')}`,
          { status: res.status },
        )
      }
      if (!res.body) throw new ExtPortError('core/external:malformed', 'upstream sent no body', {})
      for await (const ev of parseChatSse(res.body as unknown as AsyncIterable<Uint8Array>)) {
        const delta = asm.event(obj(ev.data))
        if (asm.upstreamError && !asm.output)
          return { ok: false, status: 529, error: `upstream stream error ${asm.upstreamError}` }
        if (asm.upstreamError)
          return { ok: true, value: { cut: true, a: asm.result(), revoked: false } }
        if (asm.output && firstOutputMs === null) {
          firstOutputMs = Date.now() - started
          input.onFirstOutput?.()
        }
        if (delta) input.onText?.(delta)
        arm(asm.output ? rules.idleMs : rules.firstOutputMs, asm.output ? 'idle' : 'first')
      }
      return { ok: true, value: { cut: false, a: asm.result() } }
    } catch (err) {
      if (err instanceof ExtPortError) throw err
      const revoked = input.signal?.aborted === true
      if (asm.output) return { ok: true, value: { cut: true, a: asm.result(), revoked } }
      if (revoked) throw err
      if (fired === 'first' || fired === 'idle') {
        streamTimeout = true
        throw timeoutError(
          fired === 'first'
            ? `no first output within ${rules.firstOutputMs} ms`
            : `idle ${rules.idleMs} ms before output`,
        )
      }
      if (fired === 'deadline')
        throw new ExtPortError('core/external:timeout', 'caller deadline reached', {})
      throw err
    } finally {
      if (timer) clearTimeout(timer)
      wrapperSignal.removeEventListener('abort', onAbort)
    }
  }

  const policy = policyOf(`provider:${route.provider}`)
  const r = await wrapper.call<Outcome>(
    {
      subject: `provider:${route.provider}`,
      op: `model:${route.model}`,
      // 'read': a model call sent again before any output is harmless, so transport errors retry.
      kind: 'read',
      // The stream rules and the caller deadline are enforced inside exec; the wrapper's own per-try
      // timeout is only a backstop (a wrapper timeout would retry a call that already streamed).
      timeoutMs: 2 * HOUR_MS,
      retry: policy.retry,
      cacheable: false,
      exec,
    },
    {
      correlation: { usageLogId: input.correlationId },
      ...(input.signal ? { signal: input.signal } : {}),
    },
  )
  const retries = Math.max(0, tries - 1)
  if (r.ok) {
    const o = r.value
    if (o.cut) return { kind: 'cut', retries, firstOutputMs, revoked: o.revoked, ...o.a }
    if (o.a.stop === 'refusal')
      return { kind: 'refused', refusal: 'model-refusal', retries, evidence: 'stop_reason refusal' }
    if (o.a.stop === 'content_filter')
      return {
        kind: 'refused',
        refusal: 'content-filter-403',
        retries,
        evidence: 'finish_reason content_filter',
      }
    return { kind: 'ok', retries, firstOutputMs, ...o.a }
  }
  if (input.signal?.aborted)
    return { kind: 'refused', refusal: 'revoked', retries, evidence: 'revoked mid-call' }
  const status = typeof r.evidence.status === 'number' ? r.evidence.status : r.evidence.httpStatus
  const evidence = `${r.reason}: ${r.evidence.error}`
  if (r.reason === 'core/external:malformed' && typeof status === 'number') {
    if (status === 402)
      return { kind: 'refused', refusal: 'balance-402', retries, evidence, status }
    // 401/404: credential or model unknown upstream -> not admitted until config is fixed.
    if (status === 401 || status === 404)
      return { kind: 'refused', refusal: 'purpose-not-admitted', retries, evidence, status }
    // 400/403/413/422: the provider refused this request's content; same hash is never re-sent.
    return { kind: 'refused', refusal: 'content-filter-403', retries, evidence, status }
  }
  if (r.reason === 'core/external:credential-rejected') {
    return {
      kind: 'refused',
      refusal: 'purpose-not-admitted',
      retries,
      evidence,
      ...(status ? { status } : {}),
    }
  }
  if (r.reason === 'core/external:malformed')
    return { kind: 'refused', refusal: 'transient-exhausted', retries, evidence }
  return {
    kind: 'refused',
    refusal: streamTimeout ? 'stream-exhausted' : 'transient-exhausted',
    retries,
    evidence,
  }
}
