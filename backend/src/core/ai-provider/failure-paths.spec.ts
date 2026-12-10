// I-03: no silent switch. Two enabled upstreams, A (the route) and B (another provider); A fails in
// each way it can, and the caller gets a typed refusal while B never sees a request.
import { startMockUpstream, type MockMode, type MockUpstream } from '../testing/mock-upstream'
import { gatewayHarness, provider, settled } from './__fixtures__/gateway-harness'
import { GatewayRefusal, type RefusalCode } from './refusal'

const input = { system: 'You answer.', userText: 'Say done.' }
// Retries without backoff waits; a stall is noticed after 100 ms instead of 180 s.
const opts = { sleep: async () => undefined, firstOutputMs: 100, idleMs: 1_000 }

describe('I-03 failure paths F1..F9', () => {
  let a: MockUpstream
  let b: MockUpstream
  let h: ReturnType<typeof gatewayHarness>

  beforeEach(async () => {
    a = await startMockUpstream()
    b = await startMockUpstream()
    h = gatewayHarness()
    await h.addProvider(provider('a', `${a.url}/v1`), 'sk-a-0123456789abcdef')
    await h.addProvider(provider('b', `${b.url}/v1`), 'sk-b-0123456789abcdef')
    await h.route('textgen:relay', 'a')
    await h.route('textgen:handoff', 'b')
  })
  afterEach(async () => {
    await h.stopAll()
    await a.mode('ok')
    await a.close()
    await b.close()
  })

  const paths: [string, MockMode | 'disabled', RefusalCode][] = [
    ['F1 A refuses (disabled)', 'disabled', 'provider-disabled'],
    ['F2 402', 'status-402', 'upstream-exhausted'],
    ['F3 401', 'status-401', 'upstream-credential-rejected'],
    ['F4 403', 'status-403', 'upstream-refused'],
    ['F5 5xx', 'status-500', 'upstream-unavailable'],
    ['F6 stall', 'stall', 'upstream-unavailable'],
    ['F7 mid-stream error', 'mid-stream-error', 'upstream-unavailable'],
    ['F8 refused connection', 'refused', 'upstream-unavailable'],
    ['F9 429 retries exhausted', 'status-429', 'rate-limited'],
  ]

  it.each(paths)('%s -> %s on A only; B untouched', async (_name, mode, code) => {
    if (mode === 'disabled') {
      await h.addProvider(provider('a', `${a.url}/v1`, { status: 'disabled' }))
    } else {
      // retry-after 0: the 20 rate-limited attempts run back to back instead of over the backoff.
      await a.mode(mode, mode === 'status-429' ? { retryAfter: 0 } : {})
    }
    const g = await h.start()
    // The streamer throws; it never returns null or an empty stream.
    let err: unknown
    let text = ''
    try {
      for await (const d of g.streamer({ purpose: 'textgen:relay' }, opts)(input)) text += d
    } catch (e) {
      err = e
    }
    await settled()
    expect(err).toBeInstanceOf(GatewayRefusal)
    expect((err as GatewayRefusal).code).toBe(code)
    expect(b.requests).toHaveLength(0)
    expect(h.ledger().length).toBeGreaterThan(0)
    for (const row of h.ledger()) expect(row.providerId).not.toBe('b')
    if (mode === 'disabled') expect(a.requests).toHaveLength(0)
    void text
  })

  it('R-121: a 403 does not block the provider; the next call reaches A again', async () => {
    await a.mode('status-403')
    const g = await h.start()
    await expect(g.text({ purpose: 'textgen:relay' }, input, opts)).rejects.toMatchObject({
      code: 'upstream-refused',
    })
    await settled()
    expect((await h.repo.get('a'))?.blockedReason).toBeUndefined()
    await a.mode('ok')
    expect((await g.text({ purpose: 'textgen:relay' }, input, opts)).text).toBe('DONE-stub')
    expect(a.requests).toHaveLength(2)
    expect(b.requests).toHaveLength(0)
  })
})
