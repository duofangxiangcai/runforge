// In-process text on a `claude` route (design P§3.1, verify §1 fix 1): a `TextStreamFn` over the
// SDK client from `gateway.anthropic(ctx)`, which calls the loopback pass-through, so the gate, the
// budget and the ledger row are the pass-through's. The stream loop follows
// kb/answer/anthropic-streamer.ts without its own gate and without its harness import.
import Anthropic from '@anthropic-ai/sdk'
import { Agent } from 'undici'
import type { StreamInput, TextStreamFn } from '../model-http/chat-stream'
import { GatewayRefusal, refusalStatus, type RefusalCode } from './refusal'

// ponytail: one default for every claude-route text purpose; the Messages API requires a limit.
// A caller's `maxTokens` replaces it, and the pass-through clamps either to the model's maximum.
const ANTHROPIC_TEXT_MAX_TOKENS = 8_192
/** The SDK's own request deadline (its default), set explicitly: an internal token outlives it by 5 min. */
export const ANTHROPIC_CALL_TIMEOUT_MS = 600_000

// Only the fields read below: a text delta and the in-band `error` event.
type RawEvent = {
  type: string
  delta?: { type?: string; text?: string }
  error?: { type?: string; message?: string }
}

// The loopback goes direct, never through the process-wide proxy dispatcher (core/net/outbound-proxy.ts):
// with HTTP(S)_PROXY set and 127.0.0.1 missing from NO_PROXY, the internal token would go to the proxy.
const LOOPBACK_DISPATCHER = new Agent()

/** One request's internal token and the call that ends it (the token dies with the call). */
interface LoopbackGrant {
  readonly token: string
  end(): void
}

/**
 * The SDK client on the loopback pass-through. Every request, retries included, gets its own token
 * from `grant()`; the grant ends when the response body ends, fails or is cancelled, or the fetch
 * fails. No upstream key is in it.
 */
export function loopbackClient(baseURL: string, grant: () => LoopbackGrant): Anthropic {
  const send: typeof fetch = async (input, init) => {
    const g = grant()
    const headers = new Headers(init?.headers)
    headers.set('x-api-key', g.token)
    try {
      // `dispatcher` is undici's extension of RequestInit, which the DOM type does not name.
      const direct = { ...init, headers, dispatcher: LOOPBACK_DISPATCHER } as RequestInit
      const res = await fetch(input, direct)
      if (!res.body) {
        g.end()
        return res
      }
      const body = endsWith(res.body, () => g.end())
      return new Response(body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      })
    } catch (err) {
      g.end()
      throw err
    }
  }
  // `apiKey` only satisfies the SDK's header check; `send` replaces it with the request's token.
  return new Anthropic({
    apiKey: 'gateway-internal-token',
    baseURL,
    fetch: send,
    timeout: ANTHROPIC_CALL_TIMEOUT_MS,
  })
}

function endsWith(body: ReadableStream<Uint8Array>, end: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          end()
          c.close()
        } else c.enqueue(value)
      } catch (err) {
        end()
        c.error(err)
      }
    },
    cancel(reason) {
      end()
      return reader.cancel(reason)
    },
  })
}

export function anthropicText(
  client: Anthropic,
  model: string,
  idleMs: number,
  opts: { maxTokens?: number; signal?: AbortSignal } = {},
): TextStreamFn {
  return async function* (input: StreamInput): AsyncIterable<string> {
    const controller = new AbortController()
    const signal = opts.signal
      ? AbortSignal.any([controller.signal, opts.signal])
      : controller.signal
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    // Racing every `next()` against this holds the bound even on a stream that ignores the signal.
    let fail: (err: Error) => void = () => undefined
    const deadline = new Promise<never>((_resolve, reject) => {
      fail = reject
    })
    const arm = (): void => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        controller.abort()
        fail(new Error(`Anthropic request produced nothing for ${idleMs}ms (idle timeout)`))
      }, idleMs)
      idleTimer.unref?.()
    }
    try {
      arm()
      const request: Anthropic.MessageStreamParams = {
        model,
        ...(input.system ? { system: input.system } : {}),
        messages: [{ role: 'user', content: input.userText }],
        max_tokens: opts.maxTokens ?? ANTHROPIC_TEXT_MAX_TOKENS,
      }
      const stream = client.messages.stream(request, { signal })
      const iterator = (stream as AsyncIterable<RawEvent>)[Symbol.asyncIterator]()
      for (;;) {
        const next = await Promise.race([iterator.next(), deadline])
        arm() // any raw event shows the peer is alive
        if (next.done) break
        const event = next.value
        if (
          event.type === 'content_block_delta' &&
          event.delta?.type === 'text_delta' &&
          event.delta.text
        ) {
          yield event.delta.text
        } else if (event.type === 'error') {
          throw new Error(
            `Anthropic stream error: ${event.error?.type ?? 'unknown'}: ${event.error?.message ?? ''}`,
          )
        }
      }
    } finally {
      clearTimeout(idleTimer)
      // A consumer that stops early also ends the loopback request, so its slot and token go.
      controller.abort()
    }
  }
}

/**
 * A pass-through refusal comes back as `{ error: { message: '[<code>] ...' } }` in the Anthropic
 * shape; the in-process caller gets it as the same typed refusal. Anything else (idle, transport)
 * is `upstream-unavailable`, as on the OpenAI path.
 */
export function refusalOf(err: unknown): GatewayRefusal {
  if (err instanceof GatewayRefusal) return err
  const body = (err as { error?: { error?: { message?: unknown } } } | null)?.error
  const message = typeof body?.error?.message === 'string' ? body.error.message : ''
  const m = /^\[([a-z-]+)\] ([\s\S]*)$/.exec(message)
  // refusalStatus returns the code itself for a string outside the vocabulary.
  if (m && typeof refusalStatus(m[1] as RefusalCode) === 'number') {
    return new GatewayRefusal(m[1] as RefusalCode, m[2])
  }
  return new GatewayRefusal(
    'upstream-unavailable',
    err instanceof Error ? err.message : String(err),
  )
}
