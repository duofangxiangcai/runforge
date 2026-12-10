import { Logger } from '@nestjs/common'
import { chatText } from '../model-http/chat-stream'
import { registerVerificationLock } from '../model-http/verification'
import { startMockUpstream, type MockUpstream } from '../testing/mock-upstream'
import { TOKEN_SECRET, gatewayHarness, provider, settled } from './__fixtures__/gateway-harness'
import type { GatewayService } from './gateway.service'
import { GatewayRefusal, type RefusalCode } from './refusal'
import { REVIEW_MAX_TOKENS } from './purposes'
import { mintToken, verifyToken } from './tokens'

const KEY = 'sk-spec-0123456789abcdef'
const SENTINEL = `SENTINEL-${crypto.randomUUID()}`
const input = { system: 'You answer.', userText: 'Say done.' }
const fast = { sleep: async () => undefined }

async function refusalOf(p: Promise<unknown>): Promise<GatewayRefusal> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  )
  if (!(err instanceof GatewayRefusal))
    throw new Error(`expected a GatewayRefusal, got ${String(err)}`)
  return err
}

// I-19: every log line the gateway and the transport write during this suite.
const captured: string[] = []
const levels = ['log', 'warn', 'error', 'debug', 'verbose'] as const
beforeAll(() => {
  for (const level of levels) {
    jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      captured.push(args.map(String).join(' '))
    })
    jest.spyOn(Logger, level).mockImplementation((...args: unknown[]) => {
      captured.push(args.map(String).join(' '))
    })
  }
})
afterAll(() => {
  jest.restoreAllMocks()
  expect(captured.length).toBeGreaterThan(0)
  for (const line of captured) {
    expect(line).not.toContain('aiw1.')
    expect(line).not.toContain(SENTINEL)
    expect(line).not.toContain(KEY)
  }
})

describe('GatewayService in-process calls', () => {
  let mock: MockUpstream
  let h: ReturnType<typeof gatewayHarness>

  beforeEach(async () => {
    mock = await startMockUpstream({ key: KEY })
    h = gatewayHarness()
    await h.addProvider(provider('a', `${mock.url}/v1`), KEY)
    await h.route('textgen:relay', 'a')
  })
  afterEach(async () => {
    await h.stopAll()
    await mock.close()
  })

  it('answers through the routed upstream and books one ok row', async () => {
    const g = await h.start()
    const r = await g.text({ purpose: 'textgen:relay', ref: 'spec' }, input)
    await settled()
    expect(r.text).toBe('DONE-stub')
    expect(r.usage).toEqual({ promptTokens: 42, completionTokens: 7, cachedTokens: undefined })
    expect(mock.requests).toHaveLength(1)
    expect(mock.requests[0].headers.authorization).toBe(`Bearer ${KEY}`)
    expect(h.ledger()).toMatchObject([
      { outcome: 'ok', providerId: 'a', requestedModel: 'textgen:relay', tokensCounted: 49 },
    ])
    expect(g.inFlightCounts().backend).toBe(0)
  })

  it('records the in-process agent of the call context on the row, null without one', async () => {
    const g = await h.start()
    const agent = { id: 'agent:doc-review', version: 'v-1' }
    await g.text({ purpose: 'textgen:relay', agent }, input)
    await g.text({ purpose: 'textgen:relay' }, input)
    await settled()
    expect(h.ledger()).toMatchObject([
      { agentId: 'agent:doc-review', agentVersion: 'v-1' },
      { agentId: null, agentVersion: null },
    ])
  })

  it('I-06: a transport retry (503, then ok) is the same row, attempts 2', async () => {
    const g = await h.start()
    await mock.mode('status-503')
    // The retry's backoff is where the upstream recovers, so the second attempt meets 'ok'.
    const r = await g.text({ purpose: 'textgen:relay' }, input, {
      sleep: async () => mock.mode('ok'),
    })
    await settled()
    expect(r.text).toBe('DONE-stub')
    expect(mock.requests).toHaveLength(2)
    expect(h.ledger()).toMatchObject([{ outcome: 'ok', providerId: 'a', attempts: 2 }])
  })

  it('streams through streamer() and stream() alike', async () => {
    const g = await h.start()
    let text = ''
    for await (const d of g.streamer({ purpose: 'textgen:relay' })(input)) text += d
    for await (const d of g.stream({ purpose: 'textgen:relay' }, input)) text += d
    expect(text).toBe('DONE-stubDONE-stub')
  })

  describe('I-02: a refused call never reaches an upstream and books one refused row', () => {
    const cases: [
      RefusalCode,
      string,
      (hh: typeof h) => Promise<void>,
      Record<string, unknown>?,
    ][] = [
      ['purpose-unassigned', 'no route', async () => undefined, { purpose: 'textgen:handoff' }],
      [
        'provider-disabled',
        'disabled provider',
        (hh) => hh.addProvider(provider('a', `${mock.url}/v1`, { status: 'disabled' }), KEY),
      ],
      [
        'model-disabled',
        'disabled model',
        (hh) =>
          hh.addProvider(
            provider('a', `${mock.url}/v1`, {
              models: [{ modelId: 'm1', displayName: 'm1', enabled: false }],
            }),
            KEY,
          ),
      ],
      [
        'credential-missing',
        'no key',
        async (hh) => {
          await hh.addProvider(provider('nokey', `${mock.url}/v1`))
          await hh.route('textgen:relay', 'nokey')
        },
      ],
      [
        'wire-mismatch',
        'tool purpose on a text provider',
        (hh) => hh.route('attempt-agent:claude-code', 'a'),
        { purpose: 'attempt-agent:claude-code' },
      ],
      ['local-only', 'cloud provider', async () => undefined, { localOnly: true }],
      [
        'paid-call-denied',
        'non-loopback upstream under the verification lock',
        (hh) => hh.addProvider(provider('a', 'https://api.example.com/v1'), KEY),
      ],
      [
        'price-missing',
        'money budget without a price',
        (hh) => hh.addProvider(provider('a', `${mock.url}/v1`, { budgetUsd: 5 }), KEY),
      ],
      [
        'budget-account',
        'token budget below the reservation',
        (hh) => hh.addProvider(provider('a', `${mock.url}/v1`, { budgetTokens: 10 }), KEY),
      ],
      [
        'upstream-exhausted',
        'provider blocked by an earlier 402',
        (hh) =>
          hh.addProvider(
            provider('a', `${mock.url}/v1`, { blockedReason: 'upstream-exhausted' }),
            KEY,
          ),
      ],
      [
        'upstream-credential-rejected',
        'provider blocked by an earlier 401',
        (hh) =>
          hh.addProvider(
            provider('a', `${mock.url}/v1`, { blockedReason: 'upstream-credential-rejected' }),
            KEY,
          ),
      ],
    ]

    // Every row carries its ctx: jest reads a fourth parameter with no value as a `done` callback.
    const rows = cases.map(([code, why, arrange, ctx]) => [code, why, arrange, ctx ?? {}] as const)
    it.each(rows)('%s (%s)', async (code, _why, arrange, ctx) => {
      await arrange(h)
      const g = await h.start()
      const refusal = await refusalOf(g.text({ purpose: 'textgen:relay', ...ctx } as never, input))
      expect(refusal.code).toBe(code)
      expect(mock.requests).toHaveLength(0)
      expect(h.ledger()).toMatchObject([{ outcome: 'refused', reason: code }])
    })

    it('gateway-instance-busy on a second instance of the schema', async () => {
      const g = await h.start(false)
      const refusal = await refusalOf(g.text({ purpose: 'textgen:relay' }, input))
      expect(refusal.code).toBe('gateway-instance-busy')
      expect(refusal.httpStatus).toBe(503)
      expect(mock.requests).toHaveLength(0)
      expect(h.ledger()).toMatchObject([{ outcome: 'refused', reason: 'gateway-instance-busy' }])
    })

    it('ledger-unavailable when the admission INSERT fails: nothing sent', async () => {
      const g = await h.start()
      h.db.failInserts(true)
      const refusal = await refusalOf(g.text({ purpose: 'textgen:relay' }, input))
      expect(refusal.code).toBe('ledger-unavailable')
      expect(mock.requests).toHaveLength(0)
      expect(h.ledger()).toHaveLength(0)
    })
  })

  it('I-22: after onModuleDestroy a call is refused upstream-unavailable, booked shutting-down', async () => {
    const g = await h.start()
    await g.onModuleDestroy()
    const refusal = await refusalOf(g.text({ purpose: 'textgen:relay' }, input))
    expect(refusal.code).toBe('upstream-unavailable')
    expect(mock.requests).toHaveLength(0)
    expect(h.ledger()).toMatchObject([{ outcome: 'refused', reason: 'shutting-down' }])
    expect(await g.check({ purpose: 'textgen:relay' })).toMatchObject({ code: 'shutting-down' })
  })

  describe('I-17: an upstream 402 or 401 blocks the provider', () => {
    it.each([
      ['status-402', 'upstream-exhausted'],
      ['status-401', 'upstream-credential-rejected'],
    ] as const)(
      '%s -> %s, the next call refused before the mock, also after a re-init',
      async (mode, code) => {
        const g = await h.start()
        await mock.mode(mode)
        const first = await refusalOf(
          g.text({ purpose: 'textgen:relay' }, input, { maxTokens: 500 }),
        )
        expect(first.code).toBe(code)
        await settled()
        expect((await h.repo.get('a'))?.blockedReason).toBe(code)
        expect((await h.repo.get('a'))?.blockedAt).toEqual(expect.any(String))
        expect(h.ledger()[0]).toMatchObject({ outcome: 'error', reason: mode })
        expect(h.ledger()[0].detail).toContain('forwarded max_tokens 500')

        await mock.mode('ok')
        expect((await refusalOf(g.text({ purpose: 'textgen:relay' }, input))).code).toBe(code)
        const again = await h.start() // module re-init on the same tables
        expect((await refusalOf(again.text({ purpose: 'textgen:relay' }, input))).code).toBe(code)
        expect(mock.requests).toHaveLength(1)
      },
    )
  })

  it('I-07: a duplicated usage chunk is counted once', async () => {
    const g = await h.start()
    await mock.mode('duplicate-usage')
    await g.text({ purpose: 'textgen:relay' }, input)
    await settled()
    expect(h.ledger()).toMatchObject([
      { tokensIn: 42, tokensOut: 7, tokensCounted: 49, tokensEstimated: false },
    ])
  })

  it.each(['missing-usage', 'nan-usage'] as const)(
    'I-08: %s is estimated, flagged and never 0',
    async (mode) => {
      const g = await h.start()
      await mock.mode(mode)
      await g.text({ purpose: 'textgen:relay' }, input)
      await settled()
      const [row] = h.ledger()
      expect(row).toMatchObject({ outcome: 'ok', tokensEstimated: true })
      expect(row.tokensCounted).toBeGreaterThan(0)
    },
  )

  it('R-54: the account budget refuses before the upstream would answer 402', async () => {
    await h.addProvider(
      provider('a', `${mock.url}/v1`, {
        budgetTokens: 900,
        models: [{ modelId: 'm1', displayName: 'm1', enabled: true, maxOutputTokens: 100 }],
      }),
      KEY,
    )
    const g = await h.start()
    let upstreamSpend = 0
    const codes: string[] = []
    for (let i = 0; i < 5; i++) {
      // The "account": answers 402 once spend passes 1 000 tokens.
      if (upstreamSpend > 1_000) await mock.mode('status-402')
      mock.script([{ text: 'ok', usage: { input: 250, output: 50 } }])
      try {
        await g.text({ purpose: 'textgen:relay' }, input, { maxTokens: 100 })
        upstreamSpend += 300
        codes.push('ok')
      } catch (e) {
        codes.push((e as GatewayRefusal).code)
      }
      await settled()
    }
    expect(codes).toEqual(['ok', 'ok', 'ok', 'budget-account', 'budget-account'])
    expect(mock.requests).toHaveLength(3)
    expect((await h.repo.get('a'))?.blockedReason).toBeUndefined()
  })

  it('I-19: no key and no sentinel in a ledger row or a refusal message (key echoed upstream)', async () => {
    const sentinelMock = await startMockUpstream({ key: SENTINEL })
    try {
      await h.addProvider(provider('s', `${sentinelMock.url}/v1`), SENTINEL)
      await h.route('textgen:handoff', 's')
      const g = await h.start()
      await sentinelMock.mode('key-echo')
      const messages: string[] = []
      for (const mode of ['key-echo', 'status-403', 'status-500'] as const) {
        await sentinelMock.mode(mode)
        await g
          .text({ purpose: 'textgen:handoff', ref: `lane ${SENTINEL}` }, input)
          .catch((e: Error) => {
            messages.push(e.message)
          })
      }
      await settled()
      const dump = JSON.stringify(h.ledger()) + messages.join('\n')
      expect(dump).not.toContain(SENTINEL)
      expect(dump).not.toContain('aiw1.')
    } finally {
      await sentinelMock.close()
    }
  })

  it('check() dry-runs resolve and budgets: no row, no reservation, no request', async () => {
    await h.addProvider(provider('a', `${mock.url}/v1`, { budgetTokens: 1_000 }), KEY)
    const g = await h.start()
    expect(await g.check({ purpose: 'textgen:relay' }, 500)).toBeNull()
    expect(await g.check({ purpose: 'textgen:relay' }, 5_000)).toMatchObject({
      code: 'budget-account',
    })
    expect(await g.check({ purpose: 'textgen:handoff' })).toMatchObject({
      code: 'purpose-unassigned',
    })
    expect(h.ledger()).toHaveLength(0)
    expect(mock.requests).toHaveLength(0)
  })

  it('routeOf is synchronous and key-free; wireOf names the wire', async () => {
    const g: GatewayService = await h.start()
    const route = g.routeOf({ purpose: 'textgen:relay' })
    expect(route).toMatchObject({ providerId: 'a', modelId: 'm1', model: 'a/m1', wire: 'openai' })
    expect(JSON.stringify(route)).not.toContain(KEY)
    expect(await g.wireOf({ purpose: 'textgen:relay' })).toBe('openai')
    await expect(g.wireOf({ purpose: 'textgen:handoff' })).rejects.toMatchObject({
      code: 'purpose-unassigned',
    })
  })

  it('keyMatcher names the provider whose key occurs, never the key', async () => {
    const g = await h.start()
    expect(g.keyMatcher(`X=${KEY}`)).toBe('a')
    expect(g.keyMatcher(Buffer.from(KEY).toString('base64'))).toBe('a')
    expect(g.keyMatcher('clean')).toBeNull()
  })

  it('grantAttempt refuses liveness-unbound until a liveness port is registered', async () => {
    const g = await h.start()
    expect(() => g.grantAttempt({ attemptId: 1, purposes: [], ttlMs: 1 }, 'http://pod')).toThrow(
      expect.objectContaining({ code: 'liveness-unbound' }),
    )
  })

  it('I-23: without CONNECTOR_SECRET_KEY grantAttempt refuses gateway-secret-missing, no token verifies', async () => {
    const g = await h.start(true, null)
    g.registerAttemptLiveness({ isLive: async () => true, running: async () => 0 })
    expect(() => g.grantAttempt({ attemptId: 1, purposes: [], ttlMs: 1 }, 'http://pod')).toThrow(
      expect.objectContaining({ code: 'gateway-secret-missing' }),
    )
    const token = mintToken(TOKEN_SECRET, {
      k: 'client',
      p: ['textgen:relay'],
      exp: Date.now() + 60_000,
    })
    expect(await g.authenticate(token)).toMatchObject({ code: 'token-invalid' })
    // The state strip (GET /ai-providers/state) says so.
    expect(await g.state()).toMatchObject({ tokenSecretMissing: true })
    const keyed = await h.start(false)
    expect(await keyed.state()).toMatchObject({ tokenSecretMissing: false })
  })

  describe('Task 5.1: grantAttempt, launch check, requeue renewal', () => {
    const live = { isLive: async () => true, running: async () => 1 }
    const payloadOf = (t: string | undefined) =>
      verifyToken(TOKEN_SECRET, t ?? '', 0) as unknown as Record<string, unknown>

    it('mints the author and the reviewer token and the two base URLs', async () => {
      const g = await h.start()
      g.registerAttemptLiveness(live)
      const before = Date.now()
      const access = g.grantAttempt(
        {
          attemptId: 7,
          ticketId: 'T-1',
          jobRunId: 3,
          purposes: ['attempt-agent:claude-code'],
          maxTokens: 500_000,
          ttlMs: 60_000,
          reviewer: true,
        },
        'http://backend:3002/',
      )
      expect(access.openaiBaseUrl).toBe('http://backend:3002/api/ai/v1')
      expect(access.anthropicBaseUrl).toBe('http://backend:3002/api/ai')
      expect(access.token).toMatch(/^aiw1\./)
      expect(payloadOf(access.token)).toMatchObject({
        k: 'attempt',
        a: 7,
        t: 'T-1',
        j: 3,
        p: ['attempt-agent:claude-code'],
        m: 500_000,
        r: 'author',
      })
      const review = payloadOf(access.reviewToken)
      expect(review).toMatchObject({
        k: 'attempt',
        a: 7,
        p: ['inner-review'],
        m: REVIEW_MAX_TOKENS,
        r: 'review',
        ap: 'attempt-agent:claude-code',
      })
      expect(review.exp as number).toBeGreaterThanOrEqual(before + 60_000)
      expect(await g.authenticate(access.reviewToken!, 'inner-review')).toMatchObject({ a: 7 })
      expect(await g.authenticate(access.token!, 'inner-review')).toMatchObject({
        code: 'token-scope',
      })
    })

    // A-57 reversed (developer, 2026-10-30): a claude-code author routed to a claude CLI login runs on
    // that login's subscription token in the Pod, past the gateway; the reviewer stays on the gateway.
    describe('a claude-code author on a claude CLI login (subscription)', () => {
      const OAUTH = 'sk-ant-oat01-spec-subscription-token'
      // On a loopback base URL, so the jest verification lock lets the login route through.
      const cliLogin = () =>
        provider('claude', 'http://127.0.0.1:9', {
          providerType: 'claude',
          authKind: 'token',
          authMode: 'cli-login',
          models: [{ modelId: 'sonnet', displayName: 'sonnet', enabled: true }],
        })
      const grant = { attemptId: 9, purposes: ['attempt-agent:claude-code'], ttlMs: 60_000 }

      it('routes the author to the login and hands out its token and model, not an author token', async () => {
        await h.addProvider(cliLogin(), OAUTH)
        await h.route('attempt-agent:claude-code', 'claude', 'sonnet')
        await h.route('inner-review', 'a')
        const g = await h.start()
        g.registerAttemptLiveness(live)
        expect(await g.check({ purpose: 'attempt-agent:claude-code' })).toBeNull()
        const access = g.grantAttempt({ ...grant, reviewer: true }, 'http://pod')
        expect(access.subscription).toEqual({ oauthToken: OAUTH, model: 'sonnet' })
        expect(access.token).toBeUndefined()
        expect(payloadOf(access.reviewToken)).toMatchObject({
          p: ['inner-review'],
          ap: 'attempt-agent:claude-code',
        })
      })

      // The backend's own login token (LOGIN_CLI_ENV, the one a host claude on this route gets) when
      // the provider holds none, so a deployment that carries it in env sets nothing twice.
      describe('the backend login token as the fallback', () => {
        const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN
        afterEach(() => {
          if (saved === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN
          else process.env.CLAUDE_CODE_OAUTH_TOKEN = saved
        })
        const granted = async (credential?: string) => {
          await h.addProvider(cliLogin(), credential)
          await h.route('attempt-agent:claude-code', 'claude', 'sonnet')
          const g = await h.start()
          g.registerAttemptLiveness(live)
          return () => g.grantAttempt(grant, 'http://pod')
        }

        it('hands out the backend login token when the provider holds none', async () => {
          process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat01-backend-login'
          expect((await granted())().subscription).toEqual({
            oauthToken: 'sk-ant-oat01-backend-login',
            model: 'sonnet',
          })
        })

        it("prefers the provider's own token to the backend's", async () => {
          process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat01-backend-login'
          expect((await granted(OAUTH))().subscription?.oauthToken).toBe(OAUTH)
        })

        it('refuses credential-missing with neither, naming both ways to set one', async () => {
          delete process.env.CLAUDE_CODE_OAUTH_TOKEN
          expect(await granted()).toThrow(
            expect.objectContaining({
              code: 'credential-missing',
              message: expect.stringContaining('CLAUDE_CODE_OAUTH_TOKEN'),
            }),
          )
        })
      })

      it('keeps the token out of the tripwire, which would refuse the Pod it is meant for', async () => {
        await h.addProvider(cliLogin(), OAUTH)
        const g = await h.start()
        expect(g.keyMatcher(`CLAUDE_CODE_OAUTH_TOKEN=${OAUTH}`)).toBeNull()
        expect(g.keyMatcher(`X=${KEY}`)).toBe('a')
      })
    })

    it('a replay launch gets the reviewer token only, naming no author purpose', async () => {
      const g = await h.start()
      g.registerAttemptLiveness(live)
      const access = g.grantAttempt(
        { attemptId: 8, purposes: [], ttlMs: 60_000, reviewer: true },
        'http://pod',
      )
      expect(access.token).toBeUndefined()
      expect(payloadOf(access.reviewToken)).not.toHaveProperty('ap')
      const none = g.grantAttempt({ attemptId: 8, purposes: [], ttlMs: 60_000 }, 'http://pod')
      expect(none.token).toBeUndefined()
      expect(none.reviewToken).toBeUndefined()
    })

    it('check() with the author purpose refuses a reviewer on the author upstream', async () => {
      await h.route('attempt-agent:opencode', 'a')
      await h.route('inner-review:opencode', 'a')
      const g = await h.start()
      const ctx = { purpose: 'inner-review:opencode' }
      expect(await g.check(ctx)).toBeNull()
      expect(await g.check(ctx, 0, { authorPurpose: 'attempt-agent:opencode' })).toMatchObject({
        code: 'not-independent',
      })
    })

    it('renewAttemptToken re-signs an expired attempt token with a new exp, nothing else', async () => {
      const g = await h.start()
      const old = mintToken(TOKEN_SECRET, {
        k: 'attempt',
        a: 7,
        p: ['inner-review'],
        m: 9,
        r: 'review',
        exp: Date.now() - 1,
      })
      const exp = Date.now() + 120_000
      const renewed = g.renewAttemptToken(old, exp)
      expect(payloadOf(renewed ?? undefined)).toEqual({ ...payloadOf(old), exp })
      // The first signature character carries six full bits, so changing it always changes the HMAC
      // (the old '00' suffix left about one token in 256 unchanged, and the last character's low bits
      // are padding that base64url decoding drops).
      const at = old.lastIndexOf('.') + 1
      const tampered = `${old.slice(0, at)}${old[at] === 'A' ? 'B' : 'A'}${old.slice(at + 1)}`
      expect(g.renewAttemptToken(tampered, exp)).toBeNull()
      const internal = mintToken(TOKEN_SECRET, { k: 'internal', s: 's', p: ['x'], exp })
      expect(g.renewAttemptToken(internal, exp)).toBeNull()
    })
  })

  describe('I-10: authenticate', () => {
    const exp = () => Date.now() + 60_000
    const attempt = (a: number, p: string[], expAt = exp()) =>
      mintToken(TOKEN_SECRET, { k: 'attempt', a, p, exp: expAt })

    it('accepts a live attempt token in scope, tier suffixes included', async () => {
      const g = await h.start()
      g.registerAttemptLiveness({ isLive: async (id) => id === 7, running: async () => 1 })
      const t = attempt(7, ['attempt-agent:opencode'])
      expect(await g.authenticate(t, 'attempt-agent:opencode:strong')).toMatchObject({ a: 7 })
    })

    it('expired, ended attempt, unbound liveness, forged -> token-invalid; other purpose -> token-scope', async () => {
      const g = await h.start()
      const t = attempt(7, ['attempt-agent:opencode'])
      expect(await g.authenticate(t)).toMatchObject({ code: 'token-invalid' }) // no liveness port
      g.registerAttemptLiveness({ isLive: async (id) => id === 7, running: async () => 1 })
      expect(await g.authenticate(attempt(8, ['attempt-agent:opencode']))).toMatchObject({
        code: 'token-invalid',
      })
      expect(await g.authenticate(attempt(7, ['x'], Date.now() - 1))).toMatchObject({
        code: 'token-invalid',
      })
      expect(await g.authenticate(`${t.slice(0, -2)}00`)).toMatchObject({ code: 'token-invalid' })
      const scope = await g.authenticate(t, 'inner-review')
      expect(scope).toMatchObject({ code: 'token-scope', httpStatus: 403 })
      expect((scope as GatewayRefusal).message).not.toContain('aiw1.')
    })

    it('an internal token is dead without a live spawn id', async () => {
      const g = await h.start()
      const t = mintToken(TOKEN_SECRET, { k: 'internal', s: 'gone', p: ['kb-agentic'], exp: exp() })
      expect(await g.authenticate(t, 'kb-agentic')).toMatchObject({ code: 'token-invalid' })
    })
  })

  it('aborting a stream mid-way books the call aborted', async () => {
    const g = await h.start()
    await mock.mode('slow', { gapMs: 50, totalMs: 300 })
    mock.script([{ text: 'a long answer' }])
    for await (const _ of g.stream({ purpose: 'textgen:relay' }, input, fast)) break
    await settled()
    expect(h.ledger()).toMatchObject([{ outcome: 'aborted' }])
  })
})

// A-60: commit 5 is the cut-over: the gateway hands the DB switch to the transport at boot.
describe('GatewayService verification lock registration', () => {
  const savedWorker = process.env.JEST_WORKER_ID
  const paid = {
    providerId: 'paid',
    baseUrl: 'https://paid.example/v1',
    apiModel: 'm',
    apiKey: KEY,
  }
  const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'
  let fetchSpy: jest.SpyInstance
  let h: ReturnType<typeof gatewayHarness>

  beforeEach(() => {
    delete process.env.JEST_WORKER_ID // the jest lock would refuse on its own
    fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(sse, { status: 200 }))
    h = gatewayHarness()
    // No ai_gateway_setting row: the switch reads as on.
    const query = h.db.pool.query as unknown as (sql: string, p?: unknown[]) => Promise<unknown>
    Object.assign(h.db.pool, {
      query: (sql: string, p?: unknown[]) =>
        sql.includes('verification_mode')
          ? Promise.resolve({ rows: [], rowCount: 0 })
          : query(sql, p),
    })
  })
  afterEach(async () => {
    process.env.JEST_WORKER_ID = savedWorker
    registerVerificationLock(() => null)
    fetchSpy.mockRestore()
    await h.stopAll()
  })

  it('an initialised gateway with no settings row locks in-process sends (verification mode (db))', async () => {
    await h.start()
    await expect(chatText(paid, input, { callClass: 'interactive' })).rejects.toThrow(
      /verification mode \(db\)/,
    )
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
