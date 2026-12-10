import { Test } from '@nestjs/testing'
import type { INestApplication } from '@nestjs/common'
import { AuthService } from '../core/governance/auth.service'
import { APP_GUARD } from '@nestjs/core'
import { AuthGuard } from '../core/governance/auth.guard'
import { RelayController } from './relay.controller'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { GitLabProjectsService } from './gitlab-projects.service'
import { RelayService } from './relay.service'

// The identity route over REAL HTTP. relay.controller.spec.ts calls the handler directly and reads
// its return value, so it can prove the service was asked — but it never sees what Nest puts on the
// wire. That gap is what let this route ship broken: a handler returning a bare `string` is sent by
// Express as `text/html` with an unquoted body, so the browser client's `res.json()` threw and the
// caller's identity was silently dropped. Every other relay route returns an object and is therefore
// serialized as JSON; this test pins that this one is too.
describe('GET /api/relay/whoami (over HTTP)', () => {
  let app: INestApplication
  let baseUrl: string

  const relayStub = {
    whoAmI: () => Promise.resolve('becker@de.example.com'),
  }

  beforeAll(async () => {
    const auth = new AuthService()
    auth.register('demo-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
    const moduleRef = await Test.createTestingModule({
      controllers: [RelayController],
      providers: [
        { provide: AuthService, useValue: auth },
        { provide: RelayService, useValue: relayStub },
        // Unconfigured, because this suite is about HTTP transport rather than the repo picker: the
        // service then answers `{ configured: false }` without touching the network.
        {
          provide: GitLabProjectsService,
          useValue: new GitLabProjectsService(new IntegrationSettings([], {})),
        },
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    app.setGlobalPrefix('api')
    await app.listen(0)
    baseUrl = await app.getUrl()
  })

  afterAll(async () => {
    await app?.close()
  })

  it('answers with JSON a browser client can parse', async () => {
    const res = await fetch(`${baseUrl}/api/relay/whoami`, {
      headers: { Authorization: 'Bearer demo-wang' },
    })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    // The assertion that actually reproduces the bug: this threw a SyntaxError on the bare string.
    await expect(res.json()).resolves.toEqual({ email: 'becker@de.example.com' })
  })
})
