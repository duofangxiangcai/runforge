import * as callGate from '../../model-http/call-gate'
import { CallGate } from '../../model-http/call-gate'
import { Logger } from '@nestjs/common'
import {
  ANSWER_MODEL,
  createAnthropicStreamer,
  DEFAULT_IDLE_TIMEOUT_MS,
  type MessageStreamFn,
} from './anthropic-streamer'

describe('createAnthropicStreamer', () => {
  it('builds a Claude request from only system+messages+model+generation params, never user identity', async () => {
    let captured: Record<string, unknown> | undefined
    const fakeStream: MessageStreamFn = (params) => {
      captured = params as unknown as Record<string, unknown>
      // Minimal Anthropic-style raw event stream with two text deltas.
      return (async function* () {
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello ' } }
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'world' } }
        yield { type: 'message_stop' }
      })()
    }
    const streamer = createAnthropicStreamer(() => 'sk-test', fakeStream)

    const out: string[] = []
    for await (const d of streamer({ system: 'SYS', userText: 'hi' })) out.push(d)
    expect(out.join('')).toBe('hello world')

    // spec §6 red line: payload field allowlist; no metadata / no user identity fields.
    expect(captured).toBeDefined()
    const allowed = new Set(['model', 'system', 'messages', 'max_tokens', 'thinking'])
    expect(Object.keys(captured!).every((k) => allowed.has(k))).toBe(true)
    expect('metadata' in captured!).toBe(false)
    expect(captured!.model).toBe('claude-opus-4-8')
    expect(captured!.system).toBe('SYS')
    expect(captured!.messages).toEqual([{ role: 'user', content: 'hi' }])
  })

  it("defaults to a stated, non-zero idle timeout, equal to the openai-compatible path's default", () => {
    expect(DEFAULT_IDLE_TIMEOUT_MS).toBeGreaterThan(0)
    expect(DEFAULT_IDLE_TIMEOUT_MS).toBe(30_000)
  })
})

// scan family 8 ("an outbound call has no timeout"). "Never responds" here means a `MessageStreamFn`
// that returns an async iterable whose `next()` never resolves — the fake analogue of a peer that
// accepts the connection and then never answers, and it deliberately never reaches the real network
// or even the real SDK. It also ignores the AbortSignal on purpose: the bound has to hold from the
// CONSUMER side (Promise.race against the idle deadline in the implementation), not merely because a
// well-behaved transport happens to honour abort() — a fake or a future SDK version that does not
// must not be able to hang this call.
describe('createAnthropicStreamer — a peer that never answers must not hang the caller', () => {
  it('rejects within the idle deadline', async () => {
    let signal: AbortSignal | undefined
    const neverResolves: MessageStreamFn = (_params, s) => {
      signal = s
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise(() => undefined), // never settles
        }),
      }
    }
    const streamer = createAnthropicStreamer(() => 'sk-test', neverResolves, 'claude-x', 120)
    const drain = async (): Promise<void> => {
      const it = streamer({ system: 's', userText: 'u' })[Symbol.asyncIterator]()
      await it.next() // one pull is enough to exercise the loop
    }
    await expect(drain()).rejects.toThrow(/idle timeout/)
    // The client still owns the signal and aborts it — a real transport underneath would have its
    // connection torn down even though this fake ignores the signal.
    expect(signal?.aborted).toBe(true)
  }, 5_000)
})

// The "two things to get right" case, mirrored from the former openai streamer spec: idle, not total. A fake
// stream that yields three events spaced out in real time (each gap under the idle bound, total
// duration well over it) must complete normally.
describe('createAnthropicStreamer — a slow-but-alive stream outlives the idle bound', () => {
  it('completes normally even though the whole call runs longer than the idle timeout', async () => {
    const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
    const dribbling: MessageStreamFn = () => {
      return (async function* () {
        for (const text of ['a', 'b', 'c']) {
          await wait(60) // < the 120ms idle bound below
          yield { type: 'content_block_delta', delta: { type: 'text_delta', text } }
        }
      })()
    }
    const streamer = createAnthropicStreamer(() => 'sk-test', dribbling, 'claude-x', 120)
    const out: string[] = []
    for await (const d of streamer({ system: 's', userText: 'u' })) out.push(d)
    expect(out.join('')).toBe('abc') // ~180ms total, well past the 120ms idle bound
  }, 5_000)
})

describe('createAnthropicStreamer, the anthropic gate', () => {
  let gate: CallGate
  beforeEach(() => {
    gate = new CallGate(
      't',
      { max: 1, reserve: 0, adaptive: true },
      { logger: { log: jest.fn(), warn: jest.fn(), debug: jest.fn() } },
    )
    jest.spyOn(callGate, 'gateFor').mockReturnValue(gate)
  })
  afterEach(() => jest.restoreAllMocks())

  it('holds a slot while streaming and releases on success and on early stop', async () => {
    let during = -1
    const fake: MessageStreamFn = () =>
      (async function* () {
        during = gate.inFlightCount
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'a' } }
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'b' } }
      })()
    const streamer = createAnthropicStreamer(() => 'k', fake)
    for await (const _ of streamer({ system: 's', userText: 'u' })) void _
    expect(during).toBe(1)
    expect(gate.inFlightCount).toBe(0)
    for await (const _ of streamer({ system: 's', userText: 'u' })) {
      void _
      break
    }
    expect(gate.inFlightCount).toBe(0)
  })

  it('releases a 429 as rate-limited with its retry-after', async () => {
    const release = jest.fn()
    jest.spyOn(gate, 'acquire').mockResolvedValue({ release, signal: new AbortController().signal })
    const fake: MessageStreamFn = () =>
      (async function* () {
        yield { type: 'ping' }
        throw Object.assign(new Error('slow down'), {
          status: 429,
          headers: { 'retry-after': '7' },
        })
      })()
    const streamer = createAnthropicStreamer(() => 'k', fake)
    await expect(
      (async () => {
        for await (const _ of streamer({ system: 's', userText: 'u' })) void _
      })(),
    ).rejects.toThrow('slow down')
    expect(release).toHaveBeenCalledWith({ ok: false, rateLimited: true, retryAfterMs: 7000 })
  })
})

describe('createAnthropicStreamer non-text events', () => {
  afterEach(() => jest.restoreAllMocks())

  it('throws on an in-band error event instead of ending as a complete answer', async () => {
    const fake: MessageStreamFn = () =>
      (async function* () {
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'part' } }
        yield { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }
      })()
    const out: string[] = []
    await expect(
      (async () => {
        for await (const d of createAnthropicStreamer(
          () => 'k',
          fake,
        )({
          system: 's',
          userText: 'u',
        }))
          out.push(d)
      })(),
    ).rejects.toThrow('overloaded_error: Overloaded')
    expect(out).toEqual(['part'])
  })

  it('logs a max_tokens truncation', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const fake: MessageStreamFn = () =>
      (async function* () {
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'cut' } }
        yield { type: 'message_delta', delta: { stop_reason: 'max_tokens' } }
        yield { type: 'message_stop' }
      })()
    for await (const _d of createAnthropicStreamer(() => 'k', fake)({ system: 's', userText: 'u' }))
      void _d
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('max_tokens'))
  })

  it('defaults to ANSWER_MODEL, the one model literal', async () => {
    let model: string | undefined
    const fake: MessageStreamFn = (params) => {
      model = params.model
      return (async function* () {
        yield { type: 'message_stop' }
      })()
    }
    for await (const _d of createAnthropicStreamer(() => 'k', fake)({ system: 's', userText: 'u' }))
      void _d
    expect(model).toBe(ANSWER_MODEL)
  })
})
