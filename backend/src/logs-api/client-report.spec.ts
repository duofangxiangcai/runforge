import {
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
  Logger,
} from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { ThrottlerModule } from '@nestjs/throttler'
import { AuthAccountStore } from '../core/governance/auth-account.store'
import { AuthService } from '../core/governance/auth.service'
import { ClientReportThrottleGuard } from './client-report-throttle.guard'
import { LogsController, VICTORIALOGS_CLIENT } from './logs.controller'

const ID = '0b8a2f9e-6c1d-4c6e-9a53-1f2b3c4d5e6f'
const report = (over: Record<string, unknown> = {}) => ({
  kind: 'vue-error',
  message: 'boom',
  route: '/runs',
  at: '2026-10-22T10:00:00.000Z',
  ...over,
})

// Stands in for the global AuthGuard: sets the identity the throttle guard keys on.
class FakeAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ identity?: unknown; headers: any }>()
    const name = req.headers['x-user']
    if (name) req.identity = { username: String(name), role: 'Member', side: 'DE' }
    return true
  }
}

async function start(on = true) {
  const mod = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 30 }] })],
    controllers: [LogsController],
    providers: [
      { provide: APP_GUARD, useClass: FakeAuthGuard },
      {
        provide: AuthService,
        useValue: { authenticate: () => ({ username: 'a', role: 'Member' }) },
      },
      { provide: AuthAccountStore, useValue: {} },
      { provide: VICTORIALOGS_CLIENT, useValue: on ? {} : null },
      ClientReportThrottleGuard,
    ],
  }).compile()
  const app: INestApplication = mod.createNestApplication()
  await app.listen(0, '127.0.0.1')
  const base = await app.getUrl()
  const post = (body: unknown, user = 'alice') =>
    fetch(`${base}/logs/client`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user': user, 'user-agent': 'jest-ua' },
      body: JSON.stringify(body),
    })
  return { app, post }
}

describe('POST /logs/client', () => {
  let app: INestApplication
  afterEach(async () => {
    jest.restoreAllMocks()
    await app.close()
  })

  it('logs one line per report: error, or warn for api-error', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    const s = await start()
    app = s.app
    const res = await s.post({
      reports: [report({ stack: 's' }), report({ kind: 'api-error', requestId: ID, status: 503 })],
    })
    expect(res.status).toBe(204)
    expect(error).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'client',
        client: expect.objectContaining({
          kind: 'vue-error',
          route: '/runs',
          userAgent: 'jest-ua',
        }),
      }),
      'boom',
    )
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        client: expect.objectContaining({ kind: 'api-error', requestId: ID, status: 503 }),
      }),
      'boom',
    )
  })

  it('rejects 21 reports, a 9000-char stack, a non-UUID request id', async () => {
    const s = await start()
    app = s.app
    expect((await s.post({ reports: Array.from({ length: 21 }, () => report()) })).status).toBe(400)
    expect((await s.post({ reports: [report({ stack: 'x'.repeat(9000) })] })).status).toBe(400)
    expect((await s.post({ reports: [report({ requestId: 'nope' })] })).status).toBe(400)
    expect((await s.post({ reports: [] })).status).toBe(400)
  })

  it('switch off answers 404', async () => {
    const s = await start(false)
    app = s.app
    expect((await s.post({ reports: [report()] })).status).toBe(404)
  })

  it('throttles the 31st request in a minute, per user', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation()
    const s = await start()
    app = s.app
    for (let i = 0; i < 30; i++) expect((await s.post({ reports: [report()] })).status).toBe(204)
    expect((await s.post({ reports: [report()] })).status).toBe(429)
    expect((await s.post({ reports: [report()] }, 'bob')).status).toBe(204)
  })
})
