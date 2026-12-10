import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Logger } from '@nestjs/common'
import { buildRedactor } from '../security/redaction'
import { errorMessage } from '../util/error-message'
import { stripTrailingSlashes } from '../util/trailing-slash'
import { gateFor, type CallClass, type CallGate, type SlotOutcome } from './call-gate'
import type { HttpModelRoute } from './route'
import { isVerificationSafe, verificationLock } from './verification'

export interface StreamInput {
  system: string
  userText: string
  // Which in-process agent asks (`agent:<name>`). Only the model bridge transport sends it on, so its
  // serving side can tell the calls apart; every other binding ignores it.
  purpose?: string
}
export type TextStreamFn = (input: StreamInput) => AsyncIterable<string>

// The one streaming transport for OpenAI-compatible chat completions, behind a per-provider call
// gate. Design record: docs/superpowers/specs/2026-10-10-backend-model-calls-over-http-design.md
// (Decision 6).

export interface ChatInput {
  readonly system: string
  readonly userText: string
  /** The asking agent; sent as `metadata.purpose` to the model bridge only (`model-bridge.ts`). */
  readonly purpose?: string
}

export interface ChatOptions {
  readonly callClass: CallClass
  /** One attempt's wall clock budget, counted from dispatch. Absent: only the idle bound applies. */
  readonly deadlineMs?: number
  /** How long an attempt may receive no byte at all. Default `DEFAULT_IDLE_MS`. */
  readonly idleMs?: number
  /**
   * How long after the response headers an attempt may go without a byte of model output (content
   * or reasoning). Keep-alive comments do not count, which is what makes this different from the
   * idle bound. Default `DEFAULT_FIRST_OUTPUT_MS`.
   */
  readonly firstOutputMs?: number
  /** A JSON schema the answer should follow (`response_format: json_schema`, not strict). */
  readonly responseFormat?: { readonly name: string; readonly schema: Record<string, unknown> }
  readonly maxTokens?: number
  readonly signal?: AbortSignal
  /** A caller label for the call's log line, e.g. `artifact:12 lane:security`. */
  readonly ref?: string
  /** Injectable for tests; default the global fetch (the proxy-aware dispatcher). */
  readonly fetchFn?: typeof fetch
  /** Injectable for tests; default `gateFor(route.providerId)`. */
  readonly gate?: CallGate
  /** Injectable for tests; the backoff wait between non-rate-limited retries. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** The gateway purpose and the caller (`backend`, `attempt:<id>`) for the call's log line. */
  readonly purpose?: string
  readonly caller?: string
  /** Called once per call, after its own retries, with what the meter needs (design P§3.5). */
  readonly onSettled?: (r: SettledCall) => void | Promise<void>
}

/** How one call ended: the facts the ledger and the budgets book. */
export interface SettledCall {
  /** The last attempt's usage chunk (last value wins), or null when the upstream sent none. */
  readonly usage: ChatUsage | null
  readonly finishReason: string | null
  readonly attempts: number
  readonly waitMs: number
  readonly durationMs: number
  /** `ok`, `aborted`, or the failure label of the log line (`status-402`, `idle`, ...). */
  readonly outcome: string
  readonly error?: ModelCallError
  /** Characters of content handed to the consumer, the base of the output estimate. */
  readonly outputChars: number
}

export interface ChatUsage {
  readonly promptTokens?: number
  readonly completionTokens?: number
  readonly cachedTokens?: number
}

export interface ChatResult {
  readonly text: string
  readonly finishReason: string | null
  readonly usage: ChatUsage | null
}

export const DEFAULT_IDLE_MS = 60_000
/**
 * Measured on the first live panel round over HTTP (2026-10-10, mimo-v2.6-flash on OpenRouter): 18
 * lanes answered in 3 to 5 s, one stream sent nothing but keep-alive comments until its 600 s lane
 * budget ran out, and the re-ask answered in 3 s. Without this bound the idle bound never fires on
 * such a stream, and the round waits for the whole lane budget.
 */
export const DEFAULT_FIRST_OUTPUT_MS = 180_000
/** Attempts per call that end in a failure other than a rate limit. */
export const MAX_ATTEMPTS = 5
/**
 * Rate-limited attempts per call. Counted apart, so a throttled provider delays a call (the gate
 * pauses between them) rather than using up its attempts; bounded, so a provider that never stops
 * answering 429 (an exhausted quota) still ends the call.
 */
export const MAX_RATE_LIMITED_ATTEMPTS = 20

const RETRYABLE_STATUS = new Set([429, 502, 503, 504])
const FORMAT_REJECTED = new Set([400, 404, 422])
const MAX_MESSAGE_CHARS = 1000
const logger = new Logger('ModelHttp')
/** `(provider, apiModel)` pairs that rejected `response_format`, for the life of the process. */
const formatRejected = new Set<string>()

export interface ModelCallFacts {
  readonly status?: number
  readonly connectFailed?: boolean
  readonly timedOut?: boolean
  readonly idle?: boolean
  /** The provider kept the stream open but produced no model output within `firstOutputMs`. */
  readonly stalled?: boolean
  readonly aborted?: boolean
  readonly outputStarted?: boolean
  readonly rateLimited?: boolean
  readonly retryAfterMs?: number
}

/** Every way a model call fails, one field per independent fact (defensive-patterns §1). */
export class ModelCallError extends Error {
  readonly status?: number
  readonly connectFailed: boolean
  readonly timedOut: boolean
  readonly idle: boolean
  readonly stalled: boolean
  readonly aborted: boolean
  readonly outputStarted: boolean
  readonly rateLimited: boolean
  readonly retryAfterMs?: number

  constructor(message: string, facts: ModelCallFacts = {}) {
    super(message)
    this.name = 'ModelCallError'
    this.status = facts.status
    this.connectFailed = facts.connectFailed ?? false
    this.timedOut = facts.timedOut ?? false
    this.idle = facts.idle ?? false
    this.stalled = facts.stalled ?? false
    this.aborted = facts.aborted ?? false
    this.outputStarted = facts.outputStarted ?? false
    this.rateLimited = facts.rateLimited ?? false
    this.retryAfterMs = facts.retryAfterMs
  }

  /** Not billed and transient: nothing of an answer arrived, and the failure may pass. */
  get retryable(): boolean {
    if (this.outputStarted || this.aborted || this.timedOut || this.idle) return false
    return (
      this.stalled ||
      this.connectFailed ||
      (this.status !== undefined && RETRYABLE_STATUS.has(this.status))
    )
  }
}

export interface SseEvent {
  /** The parsed JSON of one `data:` line. */
  readonly data: unknown
}

/** `data:` lines of an SSE body as parsed JSON. Comments, blanks and non-JSON lines are skipped. */
export async function* parseChatSse(body: AsyncIterable<Uint8Array>): AsyncIterable<SseEvent> {
  const decoder = new TextDecoder()
  let buffer = ''
  const parse = (raw: string): SseEvent | 'done' | undefined => {
    const line = raw.trim()
    if (!line.startsWith('data:')) return undefined
    const payload = line.slice(5).trim()
    if (payload === '[DONE]') return 'done'
    try {
      return { data: JSON.parse(payload) as unknown }
    } catch {
      return undefined
    }
  }
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    let nl: number
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const ev = parse(buffer.slice(0, nl))
      buffer = buffer.slice(nl + 1)
      if (ev === 'done') return
      if (ev !== undefined) yield ev
    }
  }
  const last = parse(buffer + decoder.decode())
  if (last !== undefined && last !== 'done') yield last
}

interface Meta {
  finishReason: string | null
  usage: ChatUsage | null
}

type Obj = Record<string, unknown>
type Fail = (text: string, facts?: ModelCallFacts) => ModelCallError

const asObj = (v: unknown): Obj | undefined =>
  typeof v === 'object' && v !== null ? (v as Obj) : undefined
const asNum = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)

function outcomeLabel(err: ModelCallError): string {
  if (err.timedOut) return 'timeout'
  if (err.idle) return 'idle'
  if (err.stalled) return 'stalled'
  if (err.aborted) return 'aborted'
  if (err.rateLimited) return 'rate-limited'
  if (err.status !== undefined) return `status-${err.status}`
  return err.connectFailed ? 'connect' : 'stream-error'
}

type Fired = 'deadline' | 'idle' | 'stalled' | 'caller'

// One attempt of a call: what it sends, where its outcome goes, and the slot it runs in.
interface Attempt {
  readonly route: HttpModelRoute
  readonly input: ChatInput
  readonly opts: ChatOptions
  readonly withFormat: boolean
  readonly slotSignal: AbortSignal
  readonly meta: Meta
  readonly fail: Fail
  readonly state: { output: boolean }
}

// The chat-completions request body of one attempt.
function requestBody(
  route: HttpModelRoute,
  input: ChatInput,
  opts: ChatOptions,
  withFormat: boolean,
): Obj {
  const body: Obj = {
    model: route.apiModel,
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: 'system', content: input.system },
      { role: 'user', content: input.userText },
    ],
  }
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens
  // Bridge only: a third-party provider has no use for it and may refuse an unknown field.
  if (input.purpose !== undefined && route.providerId === 'bridge') {
    body.metadata = { purpose: input.purpose }
  }
  if (withFormat && opts.responseFormat !== undefined) {
    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name: opts.responseFormat.name,
        strict: false,
        schema: opts.responseFormat.schema,
      },
    }
  }
  return body
}

// The body chunks, each one re-arming the idle timer as it arrives.
async function* rearming(
  raw: AsyncIterable<Uint8Array>,
  rearm: () => void,
): AsyncGenerator<Uint8Array> {
  for await (const chunk of raw) {
    rearm()
    yield chunk
  }
}

// An `error` object inside the stream fails the attempt.
function throwStreamError(j: Obj, route: HttpModelRoute, fail: Fail): void {
  const error = asObj(j.error)
  if (error === undefined) return
  const code = Number(error.code)
  const status = Number.isInteger(code) ? code : undefined
  throw fail(`${route.providerId} ${status ?? 'stream error'}: ${errorMessage(error.message)}`, {
    status,
    rateLimited: status === 429,
  })
}

// The finish reason and the usage an event carries, into `meta`; a finish reason `error` fails the
// attempt.
function recordFinishAndUsage(
  j: Obj,
  choice: Obj | undefined,
  route: HttpModelRoute,
  meta: Meta,
  fail: Fail,
): void {
  if (typeof choice?.finish_reason === 'string') {
    meta.finishReason = choice.finish_reason
    if (choice.finish_reason === 'error') {
      throw fail(`${route.providerId}: the model stream ended with an error`)
    }
  }
  const usage = asObj(j.usage)
  if (usage !== undefined) {
    meta.usage = {
      promptTokens: asNum(usage.prompt_tokens),
      completionTokens: asNum(usage.completion_tokens),
      cachedTokens: asNum(asObj(usage.prompt_tokens_details)?.cached_tokens),
    }
  }
}

// The error a failed attempt ends with: a ModelCallError as is, otherwise named by the timer that
// fired, or by whether the response headers had arrived.
function attemptFailure(
  err: unknown,
  fired: Fired | undefined,
  headers: boolean,
  a: {
    route: HttpModelRoute
    opts: ChatOptions
    fail: Fail
    idleMs: number
    firstOutputMs: number
  },
): ModelCallError {
  const { route, opts, fail } = a
  if (err instanceof ModelCallError) return err
  if (fired === 'deadline') {
    return fail(`${route.providerId}: produced no complete answer within ${opts.deadlineMs} ms`, {
      timedOut: true,
    })
  }
  if (fired === 'idle') {
    return fail(`${route.providerId}: sent nothing for ${a.idleMs} ms`, { idle: true })
  }
  if (fired === 'stalled') {
    return fail(
      `${route.providerId}: no model output within ${a.firstOutputMs} ms of the headers`,
      {
        stalled: true,
      },
    )
  }
  if (fired === 'caller') {
    return fail(`${route.providerId}: the call was aborted`, { aborted: true })
  }
  const cause = asObj(asObj(err)?.cause)?.code
  const suffix = typeof cause === 'string' ? ` (${cause})` : ''
  // Before response headers nothing reached the model, so the call may be retried. After them the
  // model may already be working (and billing reasoning that streams as nothing but keep-alive
  // comments), so a broken stream is not retried here.
  if (!headers) {
    return fail(`${route.providerId}: request failed: ${errorMessage(err)}${suffix}`, {
      connectFailed: true,
    })
  }
  return fail(`${route.providerId}: the stream broke: ${errorMessage(err)}${suffix}`)
}

// The live side of an attempt that the response stream needs: the abort signal, the timers it
// re-arms or starts, and how far the attempt got (shared with the attempt's cleanup and failure).
interface Live {
  readonly signal: AbortSignal
  readonly rearm: () => void
  readonly stop: (why: Fired) => void
  readonly firstOutputMs: number
  readonly progress: { headers: boolean; outputTimer?: NodeJS.Timeout }
}

// What an event's delta carries: its content text, true for reasoning only, false for nothing.
function deltaOf(choice: Obj | undefined): string | boolean {
  const delta = asObj(choice?.delta)
  if (typeof delta?.content === 'string' && delta.content !== '') return delta.content
  return Boolean(delta?.reasoning || delta?.reasoning_content)
}

// Sends the request and yields the content deltas of its response stream.
async function* streamResponse(attempt: Attempt, live: Live): AsyncGenerator<string> {
  const { route, input, opts, withFormat, meta, fail, state } = attempt
  const body = requestBody(route, input, opts, withFormat)
  const res = await (opts.fetchFn ?? fetch)(
    `${stripTrailingSlashes(route.baseUrl)}/chat/completions`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${route.apiKey}` },
      body: JSON.stringify(body),
      signal: live.signal,
    },
  )
  live.progress.headers = true
  live.rearm()
  if (!res.ok) throw await statusError(route, res, fail)
  if (!res.body) {
    throw fail(`${route.providerId} ${res.status}: empty response body`, { status: res.status })
  }
  live.progress.outputTimer = setTimeout(() => live.stop('stalled'), live.firstOutputMs)
  const output = (): void => {
    state.output = true
    clearTimeout(live.progress.outputTimer)
  }
  const raw = res.body as unknown as AsyncIterable<Uint8Array>
  for await (const { data } of parseChatSse(rearming(raw, live.rearm))) {
    const j = asObj(data)
    if (j === undefined) continue
    throwStreamError(j, route, fail)
    const choice = asObj((j.choices as unknown[] | undefined)?.[0])
    const delta = deltaOf(choice)
    if (delta !== false) output()
    if (typeof delta === 'string') yield delta
    recordFinishAndUsage(j, choice, route, meta, fail)
  }
}

async function* attemptOnce(attempt: Attempt): AsyncGenerator<string> {
  const { route, opts, slotSignal, fail } = attempt
  const idleMs = opts.idleMs ?? DEFAULT_IDLE_MS
  const ctl = new AbortController()
  const firstOutputMs = opts.firstOutputMs ?? DEFAULT_FIRST_OUTPUT_MS
  let fired: Fired | undefined
  const progress: Live['progress'] = { headers: false }
  const stop = (why: Fired): void => {
    fired ??= why
    ctl.abort()
  }
  let idleTimer = setTimeout(() => stop('idle'), idleMs)
  const rearm = (): void => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => stop('idle'), idleMs)
  }
  const deadlineTimer =
    opts.deadlineMs === undefined ? undefined : setTimeout(() => stop('deadline'), opts.deadlineMs)
  const onCaller = (): void => stop('caller')
  const signals = [opts.signal, slotSignal].filter((s): s is AbortSignal => s !== undefined)
  for (const s of signals) {
    if (s.aborted) onCaller()
    else s.addEventListener('abort', onCaller, { once: true })
  }
  try {
    yield* streamResponse(attempt, { signal: ctl.signal, rearm, stop, firstOutputMs, progress })
  } catch (err) {
    throw attemptFailure(err, fired, progress.headers, { route, opts, fail, idleMs, firstOutputMs })
  } finally {
    clearTimeout(idleTimer)
    clearTimeout(progress.outputTimer)
    clearTimeout(deadlineTimer)
    for (const s of signals) s.removeEventListener('abort', onCaller)
    ctl.abort()
  }
}

async function statusError(
  route: HttpModelRoute,
  res: Response,
  fail: Fail,
): Promise<ModelCallError> {
  // Redact the whole body before slicing: a key straddling the cut would otherwise survive as a prefix.
  const text = buildRedactor([route.apiKey])(await res.text())
  let message = text.slice(0, 2000)
  try {
    const j = asObj(JSON.parse(text))
    const m = asObj(j?.error)?.message ?? j?.message
    if (typeof m === 'string') message = m.slice(0, 2000)
  } catch {
    // not JSON: keep the text
  }
  const retryAfter = retryAfterMs(res.headers.get('retry-after'))
  return fail(`${route.providerId} ${res.status}: ${message}`, {
    status: res.status,
    rateLimited: res.status === 429 || (res.status === 503 && retryAfter !== undefined),
    retryAfterMs: retryAfter,
  })
}

/** One gate per upstream: the endpoint's origin, so two routes to the same host share one limit. */
function gateKey(route: HttpModelRoute): string {
  try {
    return new URL(route.baseUrl).origin
  } catch {
    return route.providerId
  }
}

// The failures of one call so far. Failed attempts that count toward MAX_ATTEMPTS, and rate-limited
// ones, counted apart. `formatDropped`: the format was refused once in this call, so the next attempt
// goes without it, and only when that attempt succeeds is the refusal remembered for the model (a 400
// can have other causes).
interface Tally {
  failures: number
  rateLimited: number
  formatDropped: boolean
}

// What a failed attempt leads to: the error itself (thrown) when the call gives up, 'again' for an
// immediate next attempt, 'backoff' for one after a randomized wait. Counts the failure in `tally`.
function afterFailure(
  error: ModelCallError,
  withFormat: boolean,
  tally: Tally,
): 'again' | 'backoff' {
  if (error.rateLimited && error.retryable) {
    // The gate pauses dispatch for the Retry-After; that pause is the wait.
    if (++tally.rateLimited >= MAX_RATE_LIMITED_ATTEMPTS) throw error
    return 'again'
  }
  if (++tally.failures >= MAX_ATTEMPTS) throw error
  const formatRefused =
    withFormat &&
    !error.outputStarted &&
    error.status !== undefined &&
    FORMAT_REJECTED.has(error.status)
  if (formatRefused) {
    tally.formatDropped = true
    return 'again'
  }
  if (!error.retryable) throw error
  return 'backoff'
}

// The token usage part of the call log line.
function usageText(u: ChatUsage | null): string {
  return `in=${u?.promptTokens ?? '-'} out=${u?.completionTokens ?? '-'} cached=${u?.cachedTokens ?? '-'}`
}

// Verification lock on the real network path (an injected `fetchFn` reaches no socket).
function assertVerified(route: HttpModelRoute, opts: ChatOptions, fail: Fail): void {
  const lock = opts.fetchFn ? null : verificationLock()
  if (lock && !isVerificationSafe(route, process.env.MODEL_BRIDGE_URL)) {
    throw fail(
      `${route.providerId}: refused, verification mode (${lock}) allows only a free upstream`,
    )
  }
}

// The gate slot of one attempt; a refused acquire (abort) is the call's abort.
async function acquireSlot(
  gate: CallGate,
  opts: ChatOptions,
  front: boolean,
  aborted: () => ModelCallError,
): ReturnType<CallGate['acquire']> {
  try {
    return await gate.acquire(opts.callClass, { signal: opts.signal, front })
  } catch {
    throw aborted()
  }
}

interface CallReport {
  id: string
  route: HttpModelRoute
  opts: ChatOptions
  meta: Meta
  redact: (text: string) => string
  attempts: number
  waitMs: number
  durationMs: number
  label: string
  error: ModelCallError | undefined
  outputChars: number
}

// The call log line, then the caller's settle hook (whose failure is only logged).
async function reportCall(r: CallReport): Promise<void> {
  const { id, route, opts, meta, redact, attempts, waitMs, durationMs } = r
  const u = meta.usage
  // Redacted as a whole: `ref` and `caller` are caller-supplied labels.
  logger.log(
    redact(
      `model-call ${id} ${opts.ref ?? '-'} purpose=${opts.purpose ?? '-'} ` +
        `caller=${opts.caller ?? '-'} provider=${route.providerId} model=${route.apiModel} ` +
        `class=${opts.callClass} wait=${waitMs}ms duration=${durationMs}ms ` +
        `attempts=${attempts} ${usageText(u)} outcome=${r.label}`,
    ),
  )
  if (!opts.onSettled) return
  try {
    await opts.onSettled({
      usage: u,
      finishReason: meta.finishReason,
      attempts,
      waitMs,
      durationMs,
      outcome: r.label,
      error: r.error,
      outputChars: r.outputChars,
    })
  } catch (err) {
    logger.warn(`model-call ${id}: settle hook failed: ${redact(errorMessage(err))}`)
  }
}

async function* run(
  route: HttpModelRoute,
  input: ChatInput,
  opts: ChatOptions,
  meta: Meta,
): AsyncGenerator<string> {
  const gate = opts.gate ?? gateFor(gateKey(route))
  const sleep = opts.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }))
  const redact = buildRedactor([route.apiKey])
  const state = { output: false }
  const fail: Fail = (text, facts = {}) =>
    new ModelCallError(redact(text).slice(0, MAX_MESSAGE_CHARS), {
      ...facts,
      outputStarted: state.output,
    })
  const aborted = (): ModelCallError =>
    fail(`${route.providerId}: the call was aborted`, { aborted: true })
  const formatKey = `${route.providerId}\0${route.apiModel}`
  assertVerified(route, opts, fail)
  const id = randomUUID().slice(0, 8)
  const started = Date.now()
  let waitMs = 0
  let attempts = 0
  const tally: Tally = { failures: 0, rateLimited: 0, formatDropped: false }
  let label = 'aborted' // what a consumer that walks away leaves behind
  let finalError: ModelCallError | undefined
  let outputChars = 0
  try {
    for (;;) {
      attempts++
      state.output = false
      meta.finishReason = null
      meta.usage = null
      const withFormat =
        opts.responseFormat !== undefined && !tally.formatDropped && !formatRejected.has(formatKey)
      const queued = Date.now()
      const slot = await acquireSlot(gate, opts, attempts > 1, aborted)
      waitMs += Date.now() - queued
      let outcome: SlotOutcome = { ok: false }
      let error: ModelCallError
      try {
        for await (const delta of attemptOnce({
          route,
          input,
          opts,
          withFormat,
          slotSignal: slot.signal,
          meta,
          fail,
          state,
        })) {
          outputChars += delta.length
          yield delta
        }
        outcome = { ok: true }
        label = 'ok'
        if (tally.formatDropped) formatRejected.add(formatKey)
        return
      } catch (err) {
        error = err as ModelCallError
        outcome = { ok: false, rateLimited: error.rateLimited, retryAfterMs: error.retryAfterMs }
      } finally {
        slot.release(outcome)
      }
      label = outcomeLabel(error)
      logger.debug(`model-call ${id} attempt ${attempts} failed: ${error.message}`)
      if (afterFailure(error, withFormat, tally) === 'again') continue
      const backoff = Math.round(Math.random() * Math.min(30_000, 1000 * 2 ** (tally.failures - 1)))
      try {
        await sleep(backoff, opts.signal)
      } catch {
        label = 'aborted'
        throw aborted()
      }
    }
  } catch (err) {
    finalError = err instanceof ModelCallError ? err : undefined
    throw err
  } finally {
    await reportCall({
      id,
      route,
      opts,
      meta,
      redact,
      attempts,
      waitMs,
      durationMs: Date.now() - started,
      label,
      error: finalError,
      outputChars,
    })
  }
}

/** The content deltas of one model call, through the call's gate, with the retries it allows. */
export function chatStream(
  route: HttpModelRoute,
  input: ChatInput,
  opts: ChatOptions,
): AsyncIterable<string> {
  return run(route, input, opts, { finishReason: null, usage: null })
}

/** `chatStream` collected: the whole text, how it finished, and the token usage. */
export async function chatText(
  route: HttpModelRoute,
  input: ChatInput,
  opts: ChatOptions,
): Promise<ChatResult> {
  const meta: Meta = { finishReason: null, usage: null }
  let text = ''
  for await (const delta of run(route, input, opts, meta)) text += delta
  return { text, finishReason: meta.finishReason, usage: meta.usage }
}

/** A `TextStreamFn` over `chatStream`, for the seams that take one. */
export function createHttpTextStreamer(
  route: HttpModelRoute,
  opts: Omit<ChatOptions, 'signal'>,
): TextStreamFn {
  return (input) => chatStream(route, input, opts)
}

/** A `Retry-After` header (seconds or an HTTP date) in milliseconds from `now`; undefined if unreadable. */
export function retryAfterMs(
  header: string | null | undefined,
  now: number = Date.now(),
): number | undefined {
  const value = header?.trim()
  if (!value) return undefined
  if (/^\d+$/.test(value)) return Number(value) * 1000
  const at = Date.parse(value)
  return Number.isNaN(at) ? undefined : Math.max(0, at - now)
}
