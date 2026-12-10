import http from 'node:http'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { startMockUpstream, type MockUpstream } from '../testing/mock-upstream'
import { SecretStore } from '../secrets/secret-store'
import type { AiProviderService } from './ai-provider.service'
import { AiProviderTester } from './ai-provider.tester'
import type { AiProviderView, ProviderHealth } from './ai-provider.types'

// The provider test is a free probe (design R-27, T3): one `GET` of the model listing, never a
// completion, so pressing it can cost nothing. Its error text is redacted before it is stored or
// returned (K18), and its result names what it proved.
const KEY = 'SENTINEL-6f1e0c2a-probe-key'

function view(baseUrl: string, over: Partial<AiProviderView> = {}): AiProviderView {
  return {
    id: 'p1',
    displayName: 'P1',
    providerType: 'openai-compatible',
    baseUrl,
    location: 'cloud',
    status: 'enabled',
    builtin: false,
    authRef: 'aiprovider/p1',
    authKind: 'bearer',
    defaultModelId: 'm1',
    models: [{ modelId: 'm1', displayName: 'M1', enabled: true }],
    tags: [],
    updatedAt: new Date(0).toISOString(),
    updatedBy: 'test',
    credentialSet: true,
    ...over,
  }
}

function testerFor(v: AiProviderView, key: string | undefined = KEY, timeoutMs?: number) {
  const recorded: ProviderHealth[] = []
  const service = {
    get: async () => v,
    recordHealth: async (_id: string, health: ProviderHealth) => void recorded.push(health),
  } as unknown as AiProviderService
  const secrets = new SecretStore()
  if (key) secrets.provide(v.authRef, { kind: 'bearer', value: key })
  return { tester: new AiProviderTester(service, secrets, timeoutMs), recorded }
}

describe('AiProviderTester: the free probe', () => {
  let mock: MockUpstream

  beforeEach(async () => {
    mock = await startMockUpstream({ key: KEY })
  })
  afterEach(async () => {
    await mock.close()
  })

  it('lists the models and sends no completion (R-27, T3)', async () => {
    const { tester, recorded } = testerFor(view(mock.url))
    const result = await tester.test('p1')
    expect(result).toMatchObject({ ok: true, proved: 'credential accepted' })
    expect(mock.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /models',
      'GET /models',
    ])
    expect(mock.requests[0].headers.authorization).toBe(`Bearer ${KEY}`)
    expect(mock.requests[1].headers.authorization).toBeUndefined()
    expect(recorded[0]).toMatchObject({ lastTestStatus: 'ok' })
  })

  it('asks a claude provider at /v1/models with x-api-key', async () => {
    const { tester } = testerFor(view(mock.url, { providerType: 'claude' }))
    expect(await tester.test('p1')).toMatchObject({ ok: true })
    expect(mock.requests[0].path).toBe('/v1/models')
    expect(mock.requests[0].headers['x-api-key']).toBe(KEY)
  })

  it('a public model list proves the endpoint only, not the credential', async () => {
    await mock.mode('public-models')
    const { tester } = testerFor(view(mock.url))
    expect(await tester.test('p1')).toMatchObject({ ok: true, proved: 'endpoint reachable' })
  })

  it('a rejected credential fails, and the key the upstream echoes is not stored (K18)', async () => {
    await mock.mode('key-echo')
    const { tester, recorded } = testerFor(view(mock.url))
    const result = await tester.test('p1')
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/credential rejected \(401\)/)
    expect(JSON.stringify(result)).not.toContain(KEY)
    expect(recorded[0].lastTestStatus).toBe('fail')
    expect(recorded[0].lastError).toBeDefined()
    expect(recorded[0].lastError).not.toContain(KEY)
  })

  it('a 403 is a forbidden request, not a rejected credential', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end('{"error":{"type":"forbidden","message":"Request not allowed"}}')
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    try {
      const { port } = server.address() as AddressInfo
      const result = await testerFor(view(`http://127.0.0.1:${port}`)).tester.test('p1')
      expect(result.ok).toBe(false)
      expect(result.error).toMatch(/^request forbidden \(403\)/)
    } finally {
      await new Promise((done) => server.close(done))
    }
  })

  it('a 404 on a structurally free provider is reachable; on any other provider it fails', async () => {
    await mock.mode('no-models')
    expect(await testerFor(view(mock.url)).tester.test('p1')).toMatchObject({
      ok: true,
      proved: 'endpoint reachable',
    })
    // A proxy makes the route not structurally free (I-13), whatever its base URL.
    const paid = view(mock.url, { proxyUrl: 'http://proxy.invalid:3128' })
    expect(await testerFor(paid).tester.test('p1')).toMatchObject({ ok: false })
  })
})

describe('AiProviderTester: a peer that never answers', () => {
  let server: Server
  let port = 0
  const accepted: Socket[] = []

  beforeAll(
    () =>
      new Promise<void>((resolve) => {
        server = createServer((socket) => accepted.push(socket))
        server.listen(0, '127.0.0.1', () => {
          port = (server.address() as { port: number }).port
          resolve()
        })
      }),
  )
  afterAll(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of accepted) socket.destroy()
        server.close(() => resolve())
      }),
  )

  it('resolves ok:false within its timeout instead of hanging', async () => {
    const { tester, recorded } = testerFor(view(`http://127.0.0.1:${port}`), KEY, 150)
    const result = await tester.test('p1')
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/no answer within 150 ms/)
    expect(recorded[0].lastTestStatus).toBe('fail')
  }, 5_000)
})
