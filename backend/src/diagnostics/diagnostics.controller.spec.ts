import type { INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { PG_POOL } from '../core/db/database.module'
import { AccessGuard } from '../core/governance/access.guard'
import { AuthGuard } from '../core/governance/auth.guard'
import { AuthService } from '../core/governance/auth.service'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import { GovernanceService } from '../core/governance/governance.service'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { DiagnosticsController } from './diagnostics.controller'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { AiProviderService, AiProviderTester, MODEL_GATEWAY_ADMIN } from '../core/ai-provider'
import { KB_STORE } from '../core/kb/kb.module'
import { IntegrationSettingsService } from '../integration-settings-api/integration-settings.service'
import { FrappeClientFactory } from '../relay/frappe-client.factory'
import { AccessCheckService } from './access-check.service'
import { DiagnosticsService } from './diagnostics.service'

describe('DiagnosticsController', () => {
  let app: INestApplication
  let base: string
  let admin: string
  let viewer: string
  const accessRun = jest.fn(async (_identity: unknown) => ({ ranAt: 'now', checks: [] }))
  const govern = jest.fn(async (_opts: unknown, fn: () => unknown) => fn())

  beforeAll(async () => {
    const schema = process.env.DB_SCHEMA || 'app'
    const mod = await Test.createTestingModule({
      controllers: [DiagnosticsController],
      providers: [
        AuthService,
        DiagnosticsService,
        { provide: AccessCheckService, useValue: { run: accessRun } },
        { provide: ConnectorAccess, useValue: { jiraAuthHeader: async () => null } },
        {
          provide: IntegrationSettingsService,
          useValue: { runConnectionTest: async () => ({ results: [] }) },
        },
        { provide: AiProviderService, useValue: { list: async () => [] } },
        { provide: AiProviderTester, useValue: { test: async () => ({ ok: true, latencyMs: 0 }) } },
        {
          provide: MODEL_GATEWAY_ADMIN,
          useValue: {
            state: async () => ({ tokenSecretMissing: false, blocked: [], unpricedPaidRoutes: [] }),
          },
        },
        { provide: KB_STORE, useValue: {} },
        {
          provide: FrappeClientFactory,
          useValue: { configured: false, resolve: async () => null },
        },
        { provide: GovernanceService, useValue: { govern } },
        { provide: IntegrationSettings, useValue: { seenSecrets: () => [], env: () => ({}) } },
        { provide: PG_POOL, useValue: { query: async () => ({ rows: [{ s: schema }] }) } },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: AccessGuard },
      ],
    }).compile()
    app = mod.createNestApplication()
    await app.init()
    await app.listen(0)
    base = await app.getUrl()
    admin = mod.get(AuthService).issueSession({ username: 'a', role: ADMIN_ROLE })
    viewer = mod.get(AuthService).issueSession({ username: 'v', role: 'Viewer' })
  })
  afterAll(async () => {
    await app.close()
  })
  beforeEach(() => govern.mockClear())

  const run = (token: string, body: unknown) =>
    fetch(`${base}/diagnostics/run`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  it('refuses a non-admin with a 403', async () => {
    expect((await run(viewer, {})).status).toBe(403)
  })

  it('runs the probes for an admin', async () => {
    const res = await run(admin, { frontendCommit: 'a1b2c3d' })
    expect(res.status).toBe(200)
    const report = await res.json()
    expect(typeof report.ranAt).toBe('string')
    expect(report.role).toBeDefined()
    const ids = report.checks.map((c: { id: string }) => c.id)
    expect(ids).toEqual(expect.arrayContaining(['version', 'db.app']))
    expect(report.checks.find((c: { id: string }) => c.id === 'db.app').status).toBe('ok')
  })

  it('rejects an over-long frontendCommit with a 400', async () => {
    expect((await run(admin, { frontendCommit: 'x'.repeat(65) })).status).toBe(400)
  })

  it('governs the run once as diagnostics.run on all', async () => {
    await run(admin, {})
    expect(govern).toHaveBeenCalledTimes(1)
    expect(govern.mock.calls[0][0]).toMatchObject({ action: 'diagnostics.run', target: 'all' })
    expect(govern.mock.calls[0][0]).not.toHaveProperty('write')
  })

  describe('POST /diagnostics/me', () => {
    const me = (token: string, body: unknown = {}) =>
      fetch(`${base}/diagnostics/me`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    it('is reachable for role user and passes the caller identity', async () => {
      const user = app.get(AuthService).issueSession({ username: 'u', role: 'user' })
      const res = await me(user)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ranAt: 'now', checks: [] })
      expect(accessRun.mock.calls.at(-1)?.[0]).toMatchObject({ username: 'u' })
    })

    it('rejects a body that names anything with a 400', async () => {
      expect((await me(admin, { username: 'other' })).status).toBe(400)
    })
  })
})
