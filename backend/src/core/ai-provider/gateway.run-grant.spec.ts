import { Logger } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import type { AddressInfo } from 'node:net'
import { startMockUpstream, type MockUpstream } from '../testing/mock-upstream'
import { TOKEN_SECRET, gatewayHarness, provider, settled } from './__fixtures__/gateway-harness'
import { ModelGatewayController } from './api/model-gateway.controller'
import { MODEL_GATEWAY, type GatewayService } from './gateway.service'
import type { RunLiveness } from './index'
import { GatewayRefusal } from './refusal'
import { verifyToken, type TokenPayload } from './tokens'

// A documentation run's grant (k 'run'): an attempt author's model access with the run as the
// subject, plus a purpose-less run-route token. Both live only while the bound RunLiveness reports
// the run; the author token is metered under `run:<id>` and booked as the run.

const KEY = 'sk-spec-run-grant-0123456789'
const RUN = 'run-7f3a'
const PURPOSE = 'docs-workspace'

describe('GatewayService run grants', () => {
  let mock: MockUpstream
  let h: ReturnType<typeof gatewayHarness>
  const logged: string[] = []
  const live = new Set<string>()
  const port: RunLiveness = { isLive: (runId) => live.has(runId) }
  const payloadOf = (t: string | undefined) => verifyToken(TOKEN_SECRET, t ?? '', 0)
  const grant = {
    runId: RUN,
    ticketId: 'T-9',
    purposes: [PURPOSE],
    maxTokens: 40_000,
    ttlMs: 60_000,
  }

  const started = async (): Promise<GatewayService> => {
    const g = await h.start()
    g.bindRunLiveness(port)
    return g
  }

  beforeAll(() => {
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      })
      jest.spyOn(Logger, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      })
    }
  })
  beforeEach(async () => {
    live.clear()
    live.add(RUN)
    mock = await startMockUpstream({ key: KEY })
    h = gatewayHarness()
    await h.addProvider(provider('cl1', mock.url, { providerType: 'claude' }), KEY)
    await h.route(PURPOSE, 'cl1')
  })
  afterEach(async () => {
    await h.stopAll()
    await mock.close()
  })
  afterAll(() => {
    jest.restoreAllMocks()
    for (const line of logged) expect(line).not.toContain('aiw1.')
  })

  it('mints a run token whose calls are admitted while the run is live', async () => {
    const g = await started()
    const before = Date.now()
    const access = g.grantRun(grant, 'http://backend:3002/')
    expect(access.openaiBaseUrl).toBe('http://backend:3002/api/ai/v1')
    expect(access.anthropicBaseUrl).toBe('http://backend:3002/api/ai')
    expect(access.subscription).toBeUndefined()
    expect(access.reviewToken).toBeUndefined()
    const p = payloadOf(access.token)
    expect(p).toEqual({
      k: 'run',
      u: RUN,
      t: 'T-9',
      p: [PURPOSE],
      m: 40_000,
      r: 'author',
      exp: expect.any(Number),
    })
    expect(p!.exp).toBeGreaterThanOrEqual(before + 60_000)
    expect(p!.exp).toBeLessThanOrEqual(Date.now() + 60_000)

    const token = await g.authenticate(access.token!, PURPOSE)
    if (token instanceof GatewayRefusal) throw token
    const entry = await g.openPassthrough('anthropic', token, PURPOSE)
    if (entry instanceof GatewayRefusal) throw entry
    expect(entry.row).toMatchObject({ callerKind: 'run', callerRef: `run:${RUN}`, ticketId: 'T-9' })
    expect(entry.row.attemptId).toBeUndefined()
  })

  it('the run-route token carries no purpose and is refused on /api/ai', async () => {
    const g = await started()
    const access = g.grantRun(grant, 'http://pod')
    const p = payloadOf(access.runToken)
    expect(p).toEqual({ k: 'run', u: RUN, p: [], exp: expect.any(Number) })
    // Same expiry as the model credential.
    expect(p!.exp).toBe(payloadOf(access.token)!.exp)
    // A valid credential for the run's own routes ...
    const token = await g.authenticate(access.runToken)
    expect(token).toMatchObject({ k: 'run', u: RUN, p: [] })
    // ... and none for a model call: every purpose is outside its empty scope.
    expect(await g.authenticate(access.runToken, PURPOSE)).toMatchObject({ code: 'token-scope' })
    const entry = await g.openPassthrough('anthropic', token as TokenPayload, PURPOSE)
    expect(entry).toMatchObject({ code: 'token-scope' })
    expect(h.ledger().at(-1)).toMatchObject({
      callerKind: 'run',
      callerRef: `run:${RUN}`,
      outcome: 'refused',
      reason: 'token-scope',
    })
  })

  it('refuses the token once the run liveness says no', async () => {
    const g = await started()
    const { token, runToken } = g.grantRun(grant, 'http://pod')
    expect(await g.authenticate(token!, PURPOSE)).toMatchObject({ k: 'run' })
    live.delete(RUN)
    for (const t of [token!, runToken]) {
      expect(await g.authenticate(t)).toMatchObject({ code: 'token-invalid' })
    }
    // Live for another run only, a throwing port and a non-true answer: all fail closed.
    g.bindRunLiveness({ isLive: (runId) => runId === 'run-other' })
    expect(await g.authenticate(runToken)).toMatchObject({ code: 'token-invalid' })
    g.bindRunLiveness({
      isLive: () => {
        throw new Error('registry gone')
      },
    })
    expect(await g.authenticate(runToken)).toMatchObject({ code: 'token-invalid' })
    g.bindRunLiveness({ isLive: () => 'yes' as unknown as boolean })
    expect(await g.authenticate(runToken)).toMatchObject({ code: 'token-invalid' })
  })

  it('refuses a run token without a bound RunLiveness, whatever the other ports say', async () => {
    const minted = (await started()).grantRun(grant, 'http://pod').runToken
    const g = await h.start()
    g.registerAttemptLiveness({ isLive: async () => true, running: async () => 0 })
    g.bindHostLiveness({ isLive: () => true })
    expect(await g.authenticate(minted)).toMatchObject({ code: 'token-invalid' })
  })

  it('hands a login route the subscription instead of a token', async () => {
    const oauthToken = 'sk-ant-oat01-spec-run-subscription'
    const model = 'sonnet'
    // On a loopback base URL, so the jest verification lock lets the login route through.
    await h.addProvider(
      provider('claude', 'http://127.0.0.1:9', {
        providerType: 'claude',
        authKind: 'token',
        authMode: 'cli-login',
        models: [{ modelId: model, displayName: model, enabled: true }],
      }),
      oauthToken,
    )
    await h.route(PURPOSE, 'claude', model)
    const g = await started()
    const access = g.grantRun(grant, 'http://pod')
    expect(access.subscription).toEqual({ oauthToken, model })
    expect(access.token).toBeUndefined()
    // The run's own routes still get their credential.
    expect(payloadOf(access.runToken)).toMatchObject({ k: 'run', u: RUN, p: [] })
  })

  it('meters the token under run:<id> with m', async () => {
    const g = await started()
    const reserve = jest.spyOn(
      (g as unknown as { budgets: { reserve: (r: unknown) => unknown } }).budgets,
      'reserve',
    )
    const moduleRef = await Test.createTestingModule({
      controllers: [ModelGatewayController],
      providers: [{ provide: MODEL_GATEWAY, useValue: g }],
    }).compile()
    const app = moduleRef.createNestApplication({ logger: false })
    app.setGlobalPrefix('api')
    await app.listen(0, '127.0.0.1')
    try {
      const { port: httpPort } = app.getHttpServer().address() as AddressInfo
      const { token } = g.grantRun(grant, `http://127.0.0.1:${httpPort}`)
      const r = await fetch(`http://127.0.0.1:${httpPort}/api/ai/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': token! },
        body: JSON.stringify({
          model: PURPOSE,
          max_tokens: 64,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      })
      await r.text()
      expect(r.status).toBe(200)
      await settled()
      expect(reserve.mock.calls[0][0]).toMatchObject({
        attempt: { key: `run:${RUN}`, limit: 40_000 },
      })
      expect(h.ledger().at(-1)).toMatchObject({
        callerKind: 'run',
        callerRef: `run:${RUN}`,
        outcome: 'ok',
      })
    } finally {
      reserve.mockRestore()
      await app.close()
    }
  })

  it('forgets the run:<id> budget scope of a settled run', async () => {
    const g = await started()
    const forget = jest.spyOn(
      (g as unknown as { budgets: { forget: (k: string) => void } }).budgets,
      'forget',
    )
    g.forgetRun(RUN)
    expect(forget).toHaveBeenCalledWith(`run:${RUN}`)
    forget.mockRestore()
  })

  it('refuses liveness-unbound before bindRunLiveness', async () => {
    const g = await h.start()
    // The attempt port does not stand in for the run port.
    g.registerAttemptLiveness({ isLive: async () => true, running: async () => 0 })
    expect(() => g.grantRun(grant, 'http://pod')).toThrow(
      expect.objectContaining({ code: 'liveness-unbound' }),
    )
    const keyless = await h.start(true, null)
    keyless.bindRunLiveness(port)
    expect(() => keyless.grantRun(grant, 'http://pod')).toThrow(
      expect.objectContaining({ code: 'gateway-secret-missing' }),
    )
  })
})
