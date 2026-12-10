import { Logger, type INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import type { AddressInfo } from 'node:net'
import { TURN_SCHEMA } from '../model-http/tool-turn'
import { startBridgeMock, startBridgeRoute, type BridgeMock } from '../testing/bridge-mock'
import { tempDir } from '../testing/temp-dir'
import { TOKEN_SECRET, gatewayHarness, provider } from './__fixtures__/gateway-harness'
import { ModelGatewayController } from './api/model-gateway.controller'
import { MODEL_GATEWAY, type GatewayService } from './gateway.service'
import { mintToken } from './tokens'

// I-15 (R-94, R-06): the bridge-serving session sees the request files it sees today. The gateway
// sends to the unchanged bridge controller (provider row `bridge`) and never adds or rewrites
// `metadata.purpose`: a token caller's label is dropped, an in-process `ChatInput.purpose` is kept.

const BRIDGE_TOKEN = 'SENTINEL-bridge-token-15c0ffee'
const CHAT = '/api/ai/v1/chat/completions'

// The body `chat-stream.ts` posts for a panel lane (model-bridge.spec.ts), with the Pod's model name.
const LANE_BODY = {
  model: 'inner-review',
  stream: true,
  stream_options: { include_usage: true },
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'judge this' },
  ],
  response_format: {
    type: 'json_schema',
    json_schema: { name: 'verdict', strict: false, schema: { type: 'object' } },
  },
}

// Today's request file for that body (model-bridge.spec.ts "turns the harness chat body into a
// queue request"), the model being the bridge route's model id.
const golden = (over: Record<string, unknown> = {}) => ({
  id: expect.stringMatching(/^\d+-[0-9a-f]{8}$/),
  model: 'sonnet',
  system: 'sys',
  user: 'judge this',
  responseFormat: { name: 'verdict', schema: { type: 'object' } },
  purpose: null,
  deadline: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
  ...over,
})

describe('bridge request files through the gateway (I-15 golden)', () => {
  let app: INestApplication
  let base: string
  let bridge: BridgeMock
  let route: { url: string; close(): Promise<void> }
  let g: GatewayService
  const h = gatewayHarness()

  const laneToken = () =>
    mintToken(TOKEN_SECRET, {
      k: 'attempt',
      a: 7,
      r: 'review',
      p: ['inner-review'],
      exp: Date.now() + 600_000,
    })
  const lane = async (body: Record<string, unknown>): Promise<void> => {
    const res = await fetch(`${base}${CHAT}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${laneToken()}` },
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('bridge-answer')
  }

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined)
    }
    const dir = tempDir()
    bridge = startBridgeMock(dir, { pollMs: 10, answer: () => 'bridge-answer' })
    route = await startBridgeRoute(dir, BRIDGE_TOKEN)
    await h.addProvider(
      provider('bridge', route.url, {
        billing: 'free',
        toolsSupported: false,
        defaultModelId: 'sonnet',
        models: [{ modelId: 'sonnet', displayName: 'sonnet', enabled: true }],
      }),
      BRIDGE_TOKEN,
    )
    for (const purpose of ['inner-review', 'textgen:relay', 'agent-executor', 'mr-review']) {
      await h.route(purpose, 'bridge', 'sonnet')
    }
    g = await h.start(true, TOKEN_SECRET)
    g.registerAttemptLiveness({ isLive: async () => true, running: async () => 1 })
    const moduleRef = await Test.createTestingModule({
      controllers: [ModelGatewayController],
      providers: [{ provide: MODEL_GATEWAY, useValue: g }],
    }).compile()
    app = moduleRef.createNestApplication({ logger: false })
    app.setGlobalPrefix('api')
    await app.listen(0, '127.0.0.1')
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`
  })

  afterEach(() => {
    bridge.requests.length = 0
  })

  afterAll(async () => {
    bridge.stop()
    await route.close()
    await app.close()
    await h.stopAll()
    jest.restoreAllMocks()
  })

  it('inner-review through the pass-through equals the golden; (a) no metadata -> purpose null', async () => {
    await lane(LANE_BODY)
    expect(bridge.requests).toEqual([golden()])
    expect(Object.keys(bridge.requests[0])).toEqual(Object.keys(golden()))
  })

  it("(b) an attempt token's metadata.purpose is dropped -> purpose null", async () => {
    // Another user text: the bridge shares an identical open request instead of queueing it again.
    const messages = [LANE_BODY.messages[0], { role: 'user', content: 'judge this too' }]
    await lane({ ...LANE_BODY, messages, metadata: { purpose: 'agent:product-owner' } })
    expect(bridge.requests).toEqual([golden({ user: 'judge this too' })])
  })

  it('textgen:relay in-process equals the golden of a plain text call', async () => {
    const r = await g.text({ purpose: 'textgen:relay' }, { system: 'sys', userText: 'judge this' })
    expect(r.text).toBe('bridge-answer')
    expect(bridge.requests).toEqual([golden({ responseFormat: null })])
  })

  it('(c) an in-process agent:product-owner call keeps its purpose', async () => {
    await g.text(
      { purpose: 'agent-executor' },
      { system: 'sys', userText: 'judge this', purpose: 'agent:product-owner' },
    )
    expect(bridge.requests).toEqual([
      golden({ responseFormat: null, purpose: 'agent:product-owner' }),
    ])
  })

  it('(d) an OCR-shaped assistant_turn call -> purpose null', async () => {
    await g.text(
      { purpose: 'mr-review' },
      { system: 'sys', userText: 'judge this' },
      { responseFormat: TURN_SCHEMA },
    )
    expect(bridge.requests).toEqual([
      golden({ responseFormat: { name: 'assistant_turn', schema: TURN_SCHEMA.schema } }),
    ])
  })
})
