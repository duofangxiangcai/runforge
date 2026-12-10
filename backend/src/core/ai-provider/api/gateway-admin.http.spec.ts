import type { INestApplication } from '@nestjs/common'
import { MODULE_METADATA } from '@nestjs/common/constants'
import { Test } from '@nestjs/testing'
import type { AddressInfo } from 'node:net'
import { AuditStore } from '../../audit/audit.store'
import { AuthService } from '../../governance/auth.service'
import { RegistryService } from '../../registry/registry.service'
import { startMockUpstream, type MockUpstream } from '../../testing/mock-upstream'
import { TOKEN_SECRET, gatewayHarness, provider } from '../__fixtures__/gateway-harness'
import { AiProviderService } from '../ai-provider.service'
import { AiProviderTester } from '../ai-provider.tester'
import { MODEL_GATEWAY, MODEL_GATEWAY_ADMIN } from '../gateway.service'
import { mintToken } from '../tokens'
import { AiProviderApiModule } from './ai-provider-api.module'

// Over HTTP, with the module's own controller order: the page routes share `/ai-providers` with
// `GET /:id` and `PUT /:id`, and Express matches in registration order.
const KEY = 'SENTINEL-1c7f30d4-http-key'

describe('/ai-providers over HTTP', () => {
  let app: INestApplication
  let base: string
  let mock: MockUpstream
  const h = gatewayHarness()

  beforeAll(async () => {
    mock = await startMockUpstream({ key: KEY })
    await h.addProvider(provider('up1', mock.url), KEY)
    const gateway = await h.start()
    const auth = new AuthService()
    auth.register('tok-alice', { username: 'alice', role: 'CN Developer', side: 'CN' })
    const audit = new AuditStore()
    const service = new AiProviderService(h.repo, h.secrets, new RegistryService(), audit)
    const controllers = Reflect.getMetadata(
      MODULE_METADATA.CONTROLLERS,
      AiProviderApiModule,
    ) as never[]
    const moduleRef = await Test.createTestingModule({
      controllers,
      providers: [
        { provide: AuthService, useValue: auth },
        { provide: AuditStore, useValue: audit },
        { provide: AiProviderService, useValue: service },
        { provide: AiProviderTester, useValue: new AiProviderTester(service, h.secrets) },
        { provide: MODEL_GATEWAY_ADMIN, useValue: gateway },
        { provide: MODEL_GATEWAY, useValue: gateway },
      ],
    }).compile()
    app = moduleRef.createNestApplication({ logger: false })
    await app.listen(0, '127.0.0.1')
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/ai-providers`
  })

  afterAll(async () => {
    await app.close()
    await h.stopAll()
    await mock.close()
  })

  const call = async (method: string, path: string, body?: unknown, bearer = 'tok-alice') => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, text: await res.text() }
  }

  it('GET /routes, /state, /calls and /import-report reach the page routes, not GET /:id', async () => {
    for (const path of ['/routes', '/state', '/calls?outcome=refused&limit=5', '/import-report']) {
      const res = await call('GET', path)
      expect({ path, status: res.status }).toEqual({ path, status: 200 })
    }
    expect((await call('GET', '/calls?limit=0')).status).toBe(400)
  })

  it('PUT /settings is the settings route, not PUT /:id', async () => {
    const res = await call('PUT', '/settings', { verificationMode: true })
    expect(res.status).toBe(200)
    expect(await h.repo.get('settings')).toBeUndefined()
  })

  it('PUT /routes/* sets the default route, and a purpose id with a colon is one path segment', async () => {
    expect((await call('PUT', '/routes/*', { providerId: 'up1', modelId: 'm1' })).status).toBe(200)
    const tier = encodeURIComponent('textgen:relay')
    expect(
      (await call('PUT', `/routes/${tier}`, { providerId: 'up1', modelId: 'm1' })).status,
    ).toBe(200)
    const rows = JSON.parse((await call('GET', '/routes')).text) as { id: string; own: unknown }[]
    expect(rows.find((r) => r.id === '*')?.own).toMatchObject({ providerId: 'up1' })
    expect(rows.find((r) => r.id === 'textgen:relay')?.own).toMatchObject({
      providerId: 'up1',
    })
  })

  it('statuses: unknown purpose 404, env-routed 409, refused write keeps its code', async () => {
    expect((await call('PUT', '/routes/nope', { providerId: 'up1', modelId: 'm1' })).status).toBe(
      404,
    )
    expect(
      (await call('PUT', '/routes/eval-judge', { providerId: 'up1', modelId: 'm1' })).status,
    ).toBe(409)
    const refused = await call('PUT', '/routes/kb-answer', { providerId: 'gone', modelId: 'm1' })
    expect(refused.status).toBe(400)
    expect(JSON.parse(refused.text)).toMatchObject({ code: 'provider-disabled' })
  })

  it('I-10: a gateway token as the session bearer is a 401 on every page route', async () => {
    const token = mintToken(TOKEN_SECRET, {
      k: 'attempt',
      a: 1,
      p: ['kb-answer'],
      exp: Date.now() + 60_000,
    })
    for (const [method, path] of [
      ['GET', ''],
      ['GET', '/routes'],
      ['GET', '/state'],
      ['PUT', '/settings'],
    ]) {
      expect((await call(method, path, method === 'PUT' ? {} : undefined, token)).status).toBe(401)
    }
  })

  it('K13: no response body carries the key', async () => {
    const bodies = await Promise.all([
      call('GET', ''),
      call('GET', '/up1'),
      call('GET', '/routes'),
      call('GET', '/state'),
      call('GET', '/calls'),
      call('GET', '/up1/prices'),
      call('POST', '/up1/test'),
    ])
    expect(bodies.map((b) => b.status)).toEqual([200, 200, 200, 200, 200, 200, 201])
    for (const b of bodies) expect(b.text).not.toContain(KEY)
  })
})
