import { Logger } from '@nestjs/common'
import { gatewayHarness, provider, TOKEN_SECRET } from './__fixtures__/gateway-harness'
import type { GatewayService } from './gateway.service'
import { verifyToken } from './tokens'

// I-01, the gateway half (K1/K2/K4/K10 start here): every provider credential is a sentinel, and
// what the gateway hands an attempt Pod (the grant, its tokens' payloads, a renewed token) holds none
// of it, while `keyMatcher` finds each key in its exact and base64 form and nothing in a grant. The
// k8s half (adapters, buildEnv, warm answers, the tripwire) is harness/credential-tripwire.spec.ts,
// the claim half harness/attempt/claim.service.spec.ts; the module boundary keeps them apart.
const KEYS = {
  oa: `SENTINEL-${crypto.randomUUID()}`,
  rv: `SENTINEL-${crypto.randomUUID()}`,
}
const b64 = (s: string) => Buffer.from(s).toString('base64').replace(/=+$/, '')

const captured: string[] = []
beforeAll(() => {
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      captured.push(args.map(String).join(' '))
    })
  }
})
afterAll(() => {
  jest.restoreAllMocks()
  for (const line of captured)
    for (const key of Object.values(KEYS)) expect(line).not.toContain(key)
})

describe('sentinel suite: the gateway hands out no provider key', () => {
  let h: ReturnType<typeof gatewayHarness>
  let g: GatewayService

  beforeEach(async () => {
    h = gatewayHarness()
    await h.addProvider(provider('oa', 'http://127.0.0.1:9/v1'), KEYS.oa)
    await h.addProvider(provider('rv', 'http://127.0.0.1:9/v1'), KEYS.rv)
    for (const p of ['attempt-agent:claude-code', 'attempt-agent:opencode']) await h.route(p, 'oa')
    for (const p of ['inner-review', 'inner-review:opencode']) await h.route(p, 'rv')
    g = await h.start()
    g.registerAttemptLiveness({ isLive: async () => true, running: async () => 1 })
  })
  afterEach(() => h.stopAll())

  const grants = () => [
    g.grantAttempt(
      { attemptId: 1, purposes: ['attempt-agent:claude-code'], ttlMs: 60_000, reviewer: true },
      'http://backend:3002',
    ),
    g.grantAttempt(
      {
        attemptId: 2,
        purposes: ['attempt-agent:opencode', 'inner-review:opencode'],
        ttlMs: 60_000,
      },
      'http://backend:3002',
    ),
    g.grantAttempt({ attemptId: 3, purposes: [], ttlMs: 60_000, reviewer: true }, 'http://pod'),
  ]

  it('grants, token payloads and renewed tokens hold only aiw1. tokens, no key', () => {
    for (const access of grants()) {
      const tokens = [access.token, access.reviewToken].filter((t) => t !== undefined)
      expect(tokens.length).toBeGreaterThan(0)
      const renewed = tokens.map((t) => g.renewAttemptToken(t, Date.now() + 120_000))
      const payloads = [...tokens, ...renewed].map((t) => verifyToken(TOKEN_SECRET, t ?? '', 0))
      expect(payloads).not.toContain(null)
      const text = JSON.stringify({ access, renewed, payloads })
      for (const t of [...tokens, ...renewed]) expect(t).toMatch(/^aiw1\./)
      for (const key of Object.values(KEYS)) {
        expect(text).not.toContain(key)
        expect(text).not.toContain(b64(key))
      }
      expect(g.keyMatcher(text)).toBeNull()
    }
  })

  it('keyMatcher names the provider of a key, exact or base64, and never returns the key', () => {
    expect(g.keyMatcher(`env X=${KEYS.oa};`)).toBe('oa')
    expect(g.keyMatcher(`{"auth":"${b64(KEYS.rv)}"}`)).toBe('rv')
    expect(g.keyMatcher('nothing here')).toBeNull()
  })
})
