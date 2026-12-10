// The pass-through HTTP surface (design P§3.2, P§3.7, R-116): the two model routes, how a caller
// presents its gateway token, a refusal written in the caller's wire, what of a request is forwarded
// upstream (body, headers, query) and of a response back, and the send itself: per-token slots,
// the shared per-origin gate, the unbuffered and redacted stream, the mid-stream liveness re-check.
import { once } from 'node:events'
import { Logger } from '@nestjs/common'
import type { IncomingHttpHeaders, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { CallClass, CallGate, SlotOutcome } from '../model-http/call-gate'
import { retryAfterMs } from '../model-http/chat-stream'
import { REDACTED, buildRedactor } from '../security/redaction'
import { errorMessage } from '../util/error-message'
import { escapeRegExp } from '../util/escape-regexp'
import { DEFAULT_OUTPUT_CAP, type Admission } from './budgets'
import { GatewayRefusal } from './refusal'
import type { ResolvedRoute } from './resolve'
import type { TokenPayload } from './tokens'
import { createUsageTap, type TappedUsage } from './usage-tap'

export type PassthroughWire = 'openai' | 'anthropic'

/** Served under the global prefix: `/api/ai/v1/chat/completions` and `/api/ai/v1/messages`. */
export const MODEL_GATEWAY_ROUTE = 'ai/v1'
export const GATEWAY_CHAT_COMPLETIONS = 'chat/completions'
export const GATEWAY_MESSAGES = 'messages'
/** Claude Code's token-count probe; answered by the gateway itself, never forwarded or billed. */
export const GATEWAY_COUNT_TOKENS = 'messages/count_tokens'
/** A claude-code turn carries the whole context; read before the token check, so still a ceiling. */
export const MODEL_GATEWAY_MAX_BYTES = 8 * 1024 * 1024

const count = z.number().int().nonnegative().nullish()

/**
 * Types of the fields the gateway reads. A loose object, so zod's key stripping cannot drop
 * `tools`, `thinking`, `stream_options` and the like; the forwarded body is built from the original.
 */
export const PassthroughBodySchema = z.looseObject({
  model: z.string().min(1),
  stream: z.boolean().nullish(),
  max_tokens: count,
  max_completion_tokens: count,
  messages: z.array(z.unknown()),
})

/** `Authorization: Bearer <token>` or `x-api-key: <token>` (claude-code sends one of the two). */
export function presentedToken(headers: IncomingHttpHeaders): string {
  const auth = headers.authorization
  if (auth && /^bearer /i.test(auth)) return auth.slice('bearer '.length).trim()
  const key = headers['x-api-key']
  return (Array.isArray(key) ? key[0] : key)?.trim() ?? ''
}

// Anthropic's error types by status, so the CLI's own retry rules apply (402 billing, 429 rate).
const ANTHROPIC_ERROR_TYPE: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'billing_error',
  403: 'permission_error',
  429: 'rate_limit_error',
}

export function refusalBody(wire: PassthroughWire, r: GatewayRefusal): unknown {
  const message = `[${r.code}] ${r.message}`
  if (wire === 'openai') return { error: { message, type: 'gateway_refusal', code: r.code } }
  return {
    type: 'error',
    error: { type: ANTHROPIC_ERROR_TYPE[r.httpStatus] ?? 'api_error', message },
  }
}

/**
 * Answers a refusal: status from `refusalStatus`, `retry-after: 30` on 503s, an integer ≤ 60 on
 * 429s (`retryAfterS`, default 30), the body in the caller's wire.
 */
export function writeRefusal(
  res: ServerResponse,
  wire: PassthroughWire,
  r: GatewayRefusal,
  retryAfterS = 30,
): void {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (r.httpStatus === 503) headers['retry-after'] = '30'
  if (r.httpStatus === 429) {
    headers['retry-after'] = String(Math.min(60, Math.max(1, Math.ceil(retryAfterS))))
  }
  res.writeHead(r.httpStatus, headers)
  res.end(JSON.stringify(refusalBody(wire, r)))
}

// ---- what is forwarded (P§3.2, K16, E4-2-6, E4-3-4, E4-4-6) -------------------------------------

/**
 * Upstream routing and add-on fields (another model on the routed account, a silent fallback, paid
 * plugins or web search) and repricing fields (priority tier, fast output, data-residency
 * inference). Removed from every gateway-token body and named in the row's detail.
 */
const STRIPPED_FIELDS = [
  'models',
  'route',
  'provider',
  'plugins',
  'transforms',
  'preset',
  'web_search_options',
  'service_tier',
  'speed',
  'inference_geo',
] as const

// Fields each wire documents; any other top-level field is forwarded (a CLI upgrade must not lose
// one silently) and counted, so a new pricing field shows up without a key review.
const KNOWN_FIELDS: Record<PassthroughWire, ReadonlySet<string>> = {
  openai: new Set([
    'model',
    'messages',
    'stream',
    'stream_options',
    'max_tokens',
    'max_completion_tokens',
    'temperature',
    'top_p',
    'top_k',
    'min_p',
    'top_a',
    'n',
    'stop',
    'presence_penalty',
    'frequency_penalty',
    'repetition_penalty',
    'logit_bias',
    'logprobs',
    'top_logprobs',
    'seed',
    'user',
    'tools',
    'tool_choice',
    'parallel_tool_calls',
    'functions',
    'function_call',
    'response_format',
    'reasoning',
    'reasoning_effort',
    'include_reasoning',
    'usage',
    'metadata',
    'store',
    'prediction',
    'verbosity',
    'prompt_cache_key',
    'safety_identifier',
  ]),
  anthropic: new Set([
    'model',
    'messages',
    'system',
    'max_tokens',
    'metadata',
    'stop_sequences',
    'stream',
    'temperature',
    'top_p',
    'top_k',
    'tools',
    'tool_choice',
    'thinking',
  ]),
}

/** Beta values that change the price (1M context, fast output); a prefix each. */
const PRICED_BETA_PREFIXES = ['context-1m-', 'fast-mode-']
const FORWARDED_REQUEST_HEADERS = ['content-type', 'accept', 'anthropic-version'] as const
const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'cache-control',
  'retry-after',
  'x-request-id',
  'request-id',
] as const

const log = new Logger('ModelGatewayPassthrough')
// Per process: the warn line names a field once, the counter goes on the state strip.
const unknownSeen = new Set<string>()
let unknownCount = 0

/** Unknown top-level body fields forwarded since boot (E4-4-6). */
export function unknownBodyFields(): number {
  return unknownCount
}

export interface PreparedPassthrough {
  /** The forwarded body, the output limit clamped to the model's maximum. */
  body: Buffer
  /** The same body with the output limit admission forwards (Task 2.8's `forwardMaxTokens`). */
  withMaxTokens(forward: number | undefined): Buffer
  /** Lower-case request headers for the upstream, including the gateway's own upstream auth. */
  headers: Record<string, string>
  /** `''` or `?beta=…` (only `/messages`, only `beta`). */
  query: string
  /** Body fields, `metadata.purpose` and `anthropic-beta:<value>` entries removed: the row's detail. */
  removed: string[]
  maxTokensForwarded?: number
  /** The client's `max_completion_tokens` or `max_tokens`, for the reservation. */
  requestedOutput?: number
  /** `thinking.budget_tokens`, for the reservation. */
  thinkingBudget?: number
  /** Length of the forwarded body, the reservation's input estimate. */
  inputChars: number
  unknownFields: string[]
}

export interface PassthroughExtra {
  /** The request URL; only `beta` of its query reaches `/messages`. */
  url?: string
  /** The provider's credential; absent for a keyless (local) provider. */
  apiKey?: string
  /** The route model's `maxOutputTokens`. */
  modelMaxOutput?: number
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const numberOf = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)

/** The server-side tool type of a `tools[]` entry, billed outside the token usage; else null. */
function serverSideTool(wire: PassthroughWire, tool: unknown): string | null {
  const type = isRecord(tool) ? tool.type : undefined
  const clientSide =
    wire === 'anthropic' ? type === undefined || type === 'custom' : type === 'function'
  if (clientSide) return null
  return typeof type === 'string' ? type : (JSON.stringify(type) ?? 'undefined')
}

/** The gateway refuses a server-side tool and (OpenAI wire) `n > 1` before anything is sent. */
function scopeRefusal(wire: PassthroughWire, body: Record<string, unknown>): GatewayRefusal | null {
  const tools = Array.isArray(body.tools) ? body.tools : []
  for (const tool of tools) {
    const type = serverSideTool(wire, tool)
    if (type !== null) {
      return new GatewayRefusal(
        'token-scope',
        `server-side tool ${type} is billed outside the token usage`,
      )
    }
  }
  const n = numberOf(body.n)
  if (wire === 'openai' && n !== undefined && n > 1) {
    return new GatewayRefusal('token-scope', `n ${n}: one completion per request`)
  }
  return null
}

/** Drops the stripped fields (and a non-internal caller's `metadata.purpose`) from `out`. */
function stripForwardedFields(
  out: Record<string, unknown>,
  token: TokenPayload,
  removed: string[],
): void {
  for (const f of STRIPPED_FIELDS) {
    if (f in out) {
      delete out[f]
      removed.push(f)
    }
  }
  // The backend's own calls name their purpose for the bridge; a Pod or client may not (I-15).
  if (token.k !== 'internal' && isRecord(out.metadata) && 'purpose' in out.metadata) {
    const metadata = { ...out.metadata }
    delete metadata.purpose
    out.metadata = metadata
    removed.push('metadata.purpose')
  }
}

/** Counts every unknown body field and warns once per field name. */
function noteUnknownFields(wire: PassthroughWire, unknownFields: string[]): void {
  for (const f of unknownFields) {
    unknownCount++
    if (unknownSeen.has(f)) continue
    unknownSeen.add(f)
    log.warn(`forwarding unknown ${wire} body field "${f}" (counted on the state strip)`)
  }
}

/** The output limit: the client's value clamped to the model's, as `Budgets.reserve` does it. */
function outputLimit(
  wire: PassthroughWire,
  body: Record<string, unknown>,
  extra: PassthroughExtra,
): { requestedOutput: number | undefined; maxTokensForwarded: number | undefined } {
  const requestedOutput =
    wire === 'openai'
      ? (numberOf(body.max_completion_tokens) ?? numberOf(body.max_tokens))
      : numberOf(body.max_tokens)
  const maxTokensForwarded =
    requestedOutput !== undefined
      ? Math.min(requestedOutput, extra.modelMaxOutput ?? DEFAULT_OUTPUT_CAP)
      : extra.modelMaxOutput
  return { requestedOutput, maxTokensForwarded }
}

/**
 * What a gateway-token request forwards (P§3.2). `body` is the caller's JSON after `parseBody`
 * with `PassthroughBodySchema`, which keeps every key. The client's credential headers and its
 * `model` never reach the upstream: the route's model and the gateway's key replace them. A
 * server-side tool or `n > 1` is refused `token-scope` before anything is sent.
 */
export function preparePassthrough(
  wire: PassthroughWire,
  body: Record<string, unknown>,
  headers: IncomingHttpHeaders,
  token: TokenPayload,
  route: ResolvedRoute,
  extra: PassthroughExtra,
): PreparedPassthrough | GatewayRefusal {
  const refusal = scopeRefusal(wire, body)
  if (refusal) return refusal

  const removed: string[] = []
  const out: Record<string, unknown> = { ...body, model: route.modelId }
  stripForwardedFields(out, token, removed)
  if (wire === 'openai' && out.stream === true) {
    out.stream_options = {
      ...(isRecord(out.stream_options) ? out.stream_options : {}),
      include_usage: true,
    }
  }
  const unknownFields = Object.keys(out).filter((f) => !KNOWN_FIELDS[wire].has(f))
  noteUnknownFields(wire, unknownFields)

  const { requestedOutput, maxTokensForwarded } = outputLimit(wire, body, extra)
  const limitFields =
    wire === 'openai'
      ? ['max_tokens', 'max_completion_tokens'].filter((f) => f in body)
      : ['max_tokens']
  const withMaxTokens = (forward: number | undefined): Buffer => {
    const limited = { ...out }
    for (const f of limitFields) delete limited[f]
    if (forward !== undefined) {
      for (const f of limitFields.length ? limitFields : ['max_tokens']) limited[f] = forward
    }
    return Buffer.from(JSON.stringify(limited))
  }
  const forwarded = withMaxTokens(maxTokensForwarded)

  return {
    body: forwarded,
    withMaxTokens,
    headers: requestHeaders(wire, headers, extra.apiKey, removed),
    query: wire === 'anthropic' ? betaQuery(extra.url) : '',
    removed,
    maxTokensForwarded,
    requestedOutput,
    thinkingBudget: isRecord(body.thinking) ? numberOf(body.thinking.budget_tokens) : undefined,
    inputChars: forwarded.length,
    unknownFields,
  }
}

/** Allowlist only: the client's `authorization`, `x-api-key` and `cookie` never pass (K16). */
function requestHeaders(
  wire: PassthroughWire,
  incoming: IncomingHttpHeaders,
  apiKey: string | undefined,
  removed: string[],
): Record<string, string> {
  const out: Record<string, string> = { 'content-type': 'application/json' }
  for (const h of FORWARDED_REQUEST_HEADERS) {
    const v = incoming[h]
    if (typeof v === 'string' && h !== 'content-type') out[h] = v
  }
  const beta = incoming['anthropic-beta']
  const betas = (Array.isArray(beta) ? beta.join(',') : (beta ?? ''))
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
  const kept = betas.filter((v) => {
    const priced = PRICED_BETA_PREFIXES.some((p) => v.startsWith(p))
    if (priced) removed.push(`anthropic-beta:${v}`)
    return !priced
  })
  if (kept.length) out['anthropic-beta'] = kept.join(',')
  if (apiKey) {
    if (wire === 'openai') out.authorization = `Bearer ${apiKey}`
    else out['x-api-key'] = apiKey
  }
  return out
}

function betaQuery(url: string | undefined): string {
  const beta = new URL(url ?? '/', 'http://local').searchParams.get('beta')
  return beta === null ? '' : `?${new URLSearchParams({ beta })}`
}

/** The upstream response headers the client sees; nothing else passes. */
export function responseHeaders(upstream: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  for (const h of FORWARDED_RESPONSE_HEADERS) {
    const v = upstream.get(h)
    if (v !== null) out[h] = v
  }
  return out
}

// ---- the send (Task 3.4, P§3.7) -----------------------------------------------------------------

/** Gate slots one gateway token may hold (a review round is 19 lanes started at once). */
export const TOKEN_SLOTS = 32
/** Requests of one token waiting for one of its slots, first in first out. */
export const TOKEN_QUEUE = 32
// ponytail: constants 32 / 32 / 45 s; a per-purpose value if a station's fan-out passes 32.

export interface PassthroughTimings {
  /** Longest wait in the token FIFO plus the gate queue before the request is sent (45 s). */
  maxWaitMs: number
  /** How often a running stream re-reads its attempt's liveness (10 s). */
  recheckMs: number
  /** `retry-after` on a FIFO overflow or a wait past `maxWaitMs`. */
  retryAfterS: number
}

export const PASSTHROUGH_TIMINGS: PassthroughTimings = {
  maxWaitMs: 45_000,
  recheckMs: 10_000,
  retryAfterS: 5,
}

const abortError = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new Error('the request was aborted')

interface TokenState {
  held: number
  queue: { resolve(leave: () => void): void; cleanup(): void }[]
  released: (() => void)[]
}

/**
 * Per-token hold (P§3.7): at most `TOKEN_SLOTS` requests sent or sending, at most `TOKEN_QUEUE`
 * waiting in order, anything beyond is `'overflow'` (answered 429). A waiter whose signal aborts
 * (deadline, client gone) leaves the queue.
 */
export class TokenSlots {
  private readonly tokens = new Map<string, TokenState>()

  enter(key: string, signal?: AbortSignal): Promise<(() => void) | 'overflow'> {
    if (signal?.aborted) return Promise.reject(abortError(signal))
    const t = this.of(key)
    if (t.held < TOKEN_SLOTS && t.queue.length === 0) {
      t.held++
      return Promise.resolve(this.leave(key, t))
    }
    if (t.queue.length >= TOKEN_QUEUE) return Promise.resolve('overflow')
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        const i = t.queue.indexOf(waiter)
        if (i < 0) return
        t.queue.splice(i, 1)
        this.gc(key, t)
        reject(abortError(signal!))
      }
      const waiter = {
        resolve,
        cleanup: () => signal?.removeEventListener('abort', onAbort),
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      t.queue.push(waiter)
    })
  }

  /** Resolves on the next slot this token gives back (a settle happened); rejects on abort. */
  released(key: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortError(signal))
    const t = this.of(key)
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        t.released = t.released.filter((f) => f !== done)
        reject(abortError(signal))
      }
      const done = (): void => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
      signal.addEventListener('abort', onAbort, { once: true })
      t.released.push(done)
    })
  }

  /** Tokens with a slot held or a request waiting. */
  size(): number {
    return this.tokens.size
  }

  private of(key: string): TokenState {
    let t = this.tokens.get(key)
    if (!t) {
      t = { held: 0, queue: [], released: [] }
      this.tokens.set(key, t)
    }
    return t
  }

  private leave(key: string, t: TokenState): () => void {
    let left = false
    return () => {
      if (left) return
      left = true
      t.held--
      for (const f of t.released.splice(0)) f()
      const next = t.queue.shift()
      if (next) {
        t.held++
        next.cleanup()
        next.resolve(this.leave(key, t))
      }
      this.gc(key, t)
    }
  }

  private gc(key: string, t: TokenState): void {
    if (t.held === 0 && t.queue.length === 0 && t.released.length === 0) this.tokens.delete(key)
  }
}

/**
 * Literal-key redaction over a byte stream (K8). Only a tail that could still become a key is held
 * back (at most the longest key - 1 characters), so a key split over two chunks is caught and a
 * heartbeat is forwarded at once. Literal keys only: a credential pattern would rewrite model output.
 */
function streamRedactor(secrets: readonly string[]): {
  push(b: Uint8Array): Buffer
  end(): Buffer
} {
  const keys = [...new Set(secrets.filter((k) => k.length > 0))].sort((x, y) => y.length - x.length)
  if (keys.length === 0) return { push: (b) => Buffer.from(b), end: () => Buffer.alloc(0) }
  const re = new RegExp(keys.map(escapeRegExp).join('|'), 'g')
  const longest = keys[0].length
  const decoder = new TextDecoder()
  let held = ''
  const cut = (text: string, final: boolean): Buffer => {
    let out = ''
    let last = 0
    for (const m of text.matchAll(re)) {
      out += text.slice(last, m.index) + REDACTED
      last = m.index + m[0].length
    }
    let keep = 0
    if (!final) {
      for (let n = Math.min(longest - 1, text.length - last); n > 0; n--) {
        const tail = text.slice(text.length - n)
        if (keys.some((k) => k.startsWith(tail))) {
          keep = n
          break
        }
      }
    }
    held = text.slice(text.length - keep)
    return Buffer.from(out + text.slice(last, text.length - keep))
  }
  return {
    push: (b) => cut(held + decoder.decode(b, { stream: true }), false),
    end: () => cut(held + decoder.decode(), true),
  }
}

/** An upstream non-2xx as the gateway's own refusal (P§3.2 error shapes). */
function upstreamRefusal(status: number, message: string): GatewayRefusal {
  if (status === 402) return new GatewayRefusal('upstream-exhausted', message)
  if (status === 401) return new GatewayRefusal('upstream-credential-rejected', message)
  if (status === 403) return new GatewayRefusal('upstream-refused', message)
  if (status === 429) return new GatewayRefusal('rate-limited', message)
  return new GatewayRefusal('upstream-unavailable', message)
}

interface PassthroughSend {
  wire: PassthroughWire
  /** `<baseUrl><path><query>`. */
  url: string
  headers: Record<string, string>
  body: Buffer
  callClass: CallClass
  /** `gateFor(origin(route.baseUrl))`, the gate in-process calls to that upstream take too (R-80). */
  gate: CallGate
  /** When the request entered the gateway; the gate wait counts from here. */
  queuedAt: number
  /** Aborts at the wait deadline or when the client leaves; ends a gate wait. */
  waitSignal: AbortSignal
  /** Aborts when the client leaves. */
  clientSignal: AbortSignal
  idleMs: number
  firstOutputMs: number
  /** Provider keys, redacted from everything forwarded. */
  secrets: readonly string[]
  /** An attempt token's liveness, re-read every `recheckMs` while the call runs. */
  alive?: () => Promise<boolean>
  recheckMs: number
}

interface PassthroughResult {
  /** False: the gate wait ended (deadline or client gone) and nothing was sent. */
  sent: boolean
  outcome: 'ok' | 'error' | 'aborted'
  /** `idle`, `stalled`, `client-closed`, `attempt-ended`, `gate-closed`, `status-<n>`, ... */
  reason?: string
  detail?: string
  status?: number
  usage: TappedUsage | null
  contentChars: number
  waitMs: number
  durationMs: number
  firstOutputMs?: number
}

type Stop = 'idle' | 'stalled' | 'client' | 'ended' | 'gate'

const STOP_REASON: Record<Stop, string> = {
  idle: 'idle',
  stalled: 'stalled',
  client: 'client-closed',
  ended: 'attempt-ended',
  gate: 'gate-closed',
}

function stopReason(why: Stop | undefined, headersSent: boolean): string {
  if (why) return STOP_REASON[why]
  return headersSent ? 'stream-error' : 'connect'
}

function stopDetail(
  why: Stop | undefined,
  s: PassthroughSend,
  err: unknown,
  scrub: (text: string) => string,
): string {
  if (why === 'idle') return `sent nothing for ${s.idleMs} ms`
  if (why === 'stalled') return `no model output within ${s.firstOutputMs} ms of the headers`
  if (why === 'ended') return 'the attempt ended'
  return scrub(errorMessage(err)).slice(0, 1000)
}

/** The upstream error body's own message when it is JSON with one, else the text as is. */
function upstreamMessage(text: string): string {
  try {
    const j = JSON.parse(text) as { error?: { message?: unknown }; message?: unknown }
    const m = j?.error?.message ?? j?.message
    if (typeof m === 'string') return m
  } catch {
    // not JSON: keep the text
  }
  return text
}

/** Answers an upstream non-2xx as the gateway's error JSON; returns what the slot is told. */
async function answerUpstreamError(
  up: Response,
  s: PassthroughSend,
  res: ServerResponse,
  scrub: (text: string) => string,
): Promise<{ outcome: SlotOutcome; detail: string }> {
  // Redacted whole, then cut: a key straddling the cut would survive as a prefix.
  const message = upstreamMessage(scrub(await up.text()))
  const retryAfter = retryAfterMs(up.headers.get('retry-after'))
  const outcome: SlotOutcome = {
    ok: false,
    rateLimited: up.status === 429 || (up.status === 503 && retryAfter !== undefined),
    retryAfterMs: retryAfter,
  }
  const detail = `upstream ${up.status}: ${message}`.slice(0, 1000)
  writeRefusal(
    res,
    s.wire,
    upstreamRefusal(up.status, detail),
    retryAfter === undefined ? undefined : retryAfter / 1000,
  )
  return { outcome, detail }
}

/** Forwards the redacted upstream body as it arrives; `onChunk` sees each raw chunk first. */
async function relayBody(
  body: AsyncIterable<Uint8Array>,
  res: ServerResponse,
  redact: ReturnType<typeof streamRedactor>,
  signal: AbortSignal,
  onChunk: (chunk: Uint8Array) => void,
): Promise<void> {
  const write = async (b: Buffer): Promise<void> => {
    if (b.length > 0 && !res.write(b)) await once(res, 'drain', { signal })
  }
  for await (const chunk of body) {
    onChunk(chunk)
    await write(redact.push(chunk))
  }
  await write(redact.end())
  res.end()
}

/**
 * One admitted pass-through call (P§3.7): a gate slot (waited for until `waitSignal`), the upstream
 * request, then headers forwarded on arrival and every chunk forwarded as it comes, redacted, each
 * one re-arming the idle timer. An upstream non-2xx is answered as the gateway's error JSON. No
 * retry. The slot is released with what AIMD needs (`{ok, rateLimited, retryAfterMs}`).
 */
export async function sendPassthrough(
  admission: Admission,
  s: PassthroughSend,
  res: ServerResponse,
): Promise<PassthroughResult> {
  void admission // the proof of admission; nothing reaches an upstream without one
  const tap = createUsageTap(s.wire)
  const notSent = (): PassthroughResult => ({
    sent: false,
    outcome: 'aborted',
    usage: null,
    contentChars: 0,
    waitMs: Date.now() - s.queuedAt,
    durationMs: Date.now() - s.queuedAt,
  })
  let slot
  try {
    slot = await s.gate.acquire(s.callClass, { signal: s.waitSignal })
  } catch {
    return notSent()
  }
  const sentAt = Date.now()
  const waitMs = sentAt - s.queuedAt
  const ctl = new AbortController()
  let why: Stop | undefined
  const stop = (w: Stop): void => {
    why ??= w
    ctl.abort()
  }
  let idle = setTimeout(() => stop('idle'), s.idleMs)
  const rearm = (): void => {
    clearTimeout(idle)
    idle = setTimeout(() => stop('idle'), s.idleMs)
  }
  let firstOutput: NodeJS.Timeout | undefined
  let firstOutputMs: number | undefined
  const onClient = (): void => stop('client')
  const onGate = (): void => stop('gate')
  s.clientSignal.addEventListener('abort', onClient, { once: true })
  slot.signal.addEventListener('abort', onGate, { once: true })
  if (s.clientSignal.aborted) onClient()
  const recheck = s.alive
    ? setInterval(() => {
        void s.alive!().then((live) => live || stop('ended'))
      }, s.recheckMs)
    : undefined
  const redact = streamRedactor(s.secrets)
  const scrub = buildRedactor([...s.secrets])
  let outcome: SlotOutcome = { ok: false }
  const result = (r: Partial<PassthroughResult>): PassthroughResult => ({
    sent: true,
    outcome: 'error',
    usage: tap.result(),
    contentChars: tap.contentChars(),
    waitMs,
    durationMs: Date.now() - sentAt,
    firstOutputMs,
    ...r,
  })
  try {
    const up = await fetch(s.url, {
      method: 'POST',
      headers: s.headers,
      body: s.body.toString('utf8'), // JSON.stringify output: the round trip is exact
      signal: ctl.signal,
    })
    rearm()
    if (!up.ok) {
      const answered = await answerUpstreamError(up, s, res, scrub)
      outcome = answered.outcome
      const detail = answered.detail
      return result({ reason: `status-${up.status}`, detail, status: up.status })
    }
    const headers = responseHeaders(up.headers)
    for (const h of Object.keys(headers)) headers[h] = scrub(headers[h])
    res.writeHead(up.status, headers)
    res.flushHeaders()
    firstOutput = setTimeout(() => stop('stalled'), s.firstOutputMs)
    await relayBody(
      up.body as unknown as AsyncIterable<Uint8Array>,
      res,
      redact,
      ctl.signal,
      (chunk) => {
        rearm()
        tap.onChunk(Buffer.from(chunk))
        if (firstOutputMs === undefined && tap.contentChars() > 0) {
          firstOutputMs = Date.now() - sentAt
          clearTimeout(firstOutput)
        }
      },
    )
    outcome = { ok: true }
    return result({ outcome: 'ok', status: up.status })
  } catch (err) {
    const reason = stopReason(why, res.headersSent)
    const detail = stopDetail(why, s, err, scrub)
    if (why !== 'client') {
      // Before the headers the caller gets a typed error; after them the cut is the signal.
      if (res.headersSent) res.destroy()
      else writeRefusal(res, s.wire, new GatewayRefusal('upstream-unavailable', detail))
    }
    const aborted = why === 'client' || why === 'ended'
    return result({ outcome: aborted ? 'aborted' : 'error', reason, detail })
  } finally {
    clearTimeout(idle)
    clearTimeout(firstOutput)
    clearInterval(recheck)
    s.clientSignal.removeEventListener('abort', onClient)
    slot.signal.removeEventListener('abort', onGate)
    ctl.abort()
    slot.release(outcome)
  }
}
