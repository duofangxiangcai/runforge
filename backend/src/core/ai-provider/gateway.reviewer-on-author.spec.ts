import { gatewayHarness, provider } from './__fixtures__/gateway-harness'
import { GatewayRefusal } from './refusal'

// A reviewer that rides on the author token (a subagent of the author's CLI: opencode's reviewers,
// claude-code's single reviewer at implementing) is checked for independence on every call, against
// the token's own author purpose, as a reviewer token is against its `ap` (design record
// 2026-11-09-single-reviewer-on-claude-code).

const live = { isLive: async () => true, running: async () => 1 }

describe('a reviewer purpose on the author token', () => {
  let h: ReturnType<typeof gatewayHarness>
  afterEach(() => h.stopAll())

  async function setUp(reviewerOn: 'a' | 'b') {
    h = gatewayHarness()
    await h.addProvider(provider('a', 'http://127.0.0.1:9', { providerType: 'claude' }), 'ka')
    await h.addProvider(provider('b', 'http://127.0.0.2:9', { providerType: 'claude' }), 'kb')
    await h.route('attempt-agent:claude-code', 'a')
    await h.route('inner-review:claude-code', reviewerOn)
    const g = await h.start()
    g.registerAttemptLiveness(live)
    const { token } = g.grantAttempt(
      {
        attemptId: 9,
        purposes: ['attempt-agent:claude-code', 'inner-review:claude-code'],
        ttlMs: 60_000,
      },
      'http://pod',
    )
    const payload = await g.authenticate(token as string)
    if (payload instanceof GatewayRefusal) throw payload
    return { g, payload }
  }

  it('is refused per call when it resolves to the author model', async () => {
    const { g, payload } = await setUp('a')
    expect(await g.openPassthrough('anthropic', payload, 'inner-review:claude-code')).toMatchObject(
      { code: 'not-independent' },
    )
    // The author's own calls are not a reviewer's.
    expect(
      await g.openPassthrough('anthropic', payload, 'attempt-agent:claude-code'),
    ).toMatchObject({ route: { providerId: 'a' } })
  })

  it('is routed to the reviewer model when that is another one', async () => {
    const { g, payload } = await setUp('b')
    expect(await g.openPassthrough('anthropic', payload, 'inner-review:claude-code')).toMatchObject(
      { route: { providerId: 'b' }, ctx: { purpose: 'inner-review:claude-code' } },
    )
  })
})
