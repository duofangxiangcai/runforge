import Anthropic from '@anthropic-ai/sdk'
import { Logger } from '@nestjs/common'
import { gateFor, type SlotOutcome } from '../../model-http/call-gate'
import { failureOutcome } from '../../model-http/call-gate'
import type { StreamInput, TextStreamFn } from './anthropic-answer-generator'

// The ONLY file that talks to the Anthropic SDK (spec §6: backend is the sole place the prompt is
// built and the key is used). Hard rules enforced here:
//  - Field allowlist on the request: model / system / messages / max_tokens / thinking. Nothing else.
//  - metadata is NOT sent (metadata.user_id is exactly the terminal-user/IP channel — left empty).
//  - No user/network identity ever enters the payload (no IP, X-Forwarded-For, UA, cookie, token).
// The terminal user's IP is invisible to Anthropic anyway (it sees only this server's egress IP); the
// rule is that we never put it back into the body.

// The answer model: the default of both SDK streamers, and re-exported by provider-selection.ts as
// the model a capability reports it runs on. One literal, so the two cannot drift.
export const ANSWER_MODEL = 'claude-opus-4-8'
const MAX_TOKENS = 1024

const logger = new Logger('anthropic-streamer')

// scan family 8 ("an outbound call has no timeout"). This SDK path had no bound at all — the CLI
// sibling (claude-cli-streamer.ts) has always had one. IDLE, not total duration, for the same reason
// as the openai-compatible path's 30 s idle bound (which this deliberately equals, so the answer
// lane's idle bound is one number rather than two that can silently drift apart): a long but healthy
// answer must not be killed for taking a while, only for producing nothing at all.
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000

// The exact (allowlisted) request we send. Constructed field-by-field — never a spread of any
// request-derived object — so nothing extra can leak in.
interface ClaudeRequest {
  model: string
  system: string
  messages: { role: 'user'; content: string }[]
  max_tokens: number
  thinking: { type: 'adaptive' }
}

// The raw-event stream a Claude messages stream yields. Injected so tests use a fake (no real call).
// `signal` is threaded through so the client itself owns the deadline (family 8's fix shape) rather
// than a caller having to remember to pass one; a fake that ignores it is still bounded from the
// consumer side below (Promise.race against the idle deadline), so tests never need to honour it.
//
// Only the fields read below are declared: a text delta, the stop reason on `message_delta`, and the
// in-band `error` event.
type RawEvent = {
  type: string
  delta?: { type?: string; text?: string; stop_reason?: string | null }
  error?: { type?: string; message?: string }
}
export type MessageStreamFn = (
  params: ClaudeRequest,
  signal?: AbortSignal,
) => AsyncIterable<RawEvent>

// Default stream fn: the real SDK. `getKey` is resolved lazily per call from the SecretStore.
function sdkStream(getKey: () => string): MessageStreamFn {
  return (params, signal) => {
    const client = new Anthropic({ apiKey: getKey() })
    // The request is statically checked against the SDK's own parameter type: the allowlisted
    // ClaudeRequest is a narrow subset of it. Only the event stream is cast, to the narrow RawEvent
    // shape the loop below reads.
    const request: Anthropic.MessageStreamParams = params
    const events: AsyncIterable<Anthropic.MessageStreamEvent> = client.messages.stream(request, {
      signal,
    })
    return events as AsyncIterable<RawEvent>
  }
}

// Errors are not wrapped: a missing key, an HTTP error, a dropped connection, an in-band `error`
// event and the idle timeout all leave the generator as a thrown Error, and every caller must treat a
// throw as "no answer" (the answer generator falls back to its template). The SDK's errors carry the
// status and the API's error message, never the key or the request body.
export function createAnthropicStreamer(
  getKey: () => string,
  streamFn: MessageStreamFn = sdkStream(getKey),
  model: string = ANSWER_MODEL,
  // How long the call may produce nothing before it is aborted. Absent keeps DEFAULT_IDLE_TIMEOUT_MS.
  idleTimeoutMs: number = DEFAULT_IDLE_TIMEOUT_MS,
): TextStreamFn {
  return async function* (input: StreamInput): AsyncIterable<string> {
    // One gate slot per SDK request; the idle timer starts only once it is held.
    const slot = await gateFor('anthropic').acquire('interactive')
    let outcome: SlotOutcome = { ok: false } // a consumer walking away is not a success
    const controller = new AbortController()
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    // The master gate, same shape as claude-cli-streamer.ts's `deadline`: abort() alone only asks a
    // well-behaved transport to give up — it does not by itself unstick a `for await` whose stream
    // implementation never looks at the signal, which is exactly the "never responds" test shape.
    // Racing every `next()` against this promise makes the bound hold regardless of what streamFn
    // does with the signal.
    let fail: (err: Error) => void = () => undefined
    const deadline = new Promise<never>((_resolve, reject) => {
      fail = reject
    })
    const arm = (): void => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        controller.abort()
        fail(new Error(`Anthropic request produced nothing for ${idleTimeoutMs}ms (idle timeout)`))
      }, idleTimeoutMs)
      idleTimer.unref?.()
    }
    try {
      arm()
      const stream = streamFn(
        {
          model,
          system: input.system,
          messages: [{ role: 'user', content: input.userText }],
          max_tokens: MAX_TOKENS,
          thinking: { type: 'adaptive' },
        },
        controller.signal,
      )
      const iterator = stream[Symbol.asyncIterator]()
      for (;;) {
        const next = await Promise.race([iterator.next(), deadline])
        arm() // a raw event arrived — even a non-text one — so the peer is alive; reset the clock
        if (next.done) {
          outcome = { ok: true }
          break
        }
        const event = next.value
        if (
          event.type === 'content_block_delta' &&
          event.delta?.type === 'text_delta' &&
          event.delta.text
        ) {
          yield event.delta.text
        } else if (event.type === 'error') {
          // An in-band error must not end the stream as if the answer were complete.
          throw new Error(
            `Anthropic stream error: ${event.error?.type ?? 'unknown'}: ${event.error?.message ?? ''}`,
          )
        } else if (event.type === 'message_delta' && event.delta?.stop_reason === 'max_tokens') {
          // The text stream has no channel for "cut off", so the truncation is at least said here.
          logger.warn(`Anthropic answer was cut off at max_tokens (${MAX_TOKENS})`)
        }
      }
    } catch (err) {
      outcome = failureOutcome(err)
      throw err
    } finally {
      clearTimeout(idleTimer)
      slot.release(outcome)
    }
  }
}
