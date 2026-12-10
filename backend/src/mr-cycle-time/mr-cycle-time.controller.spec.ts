import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { InMemoryConnectorCredentialStore } from '../connector-credentials/connector-credential'
import { MrCycleTimeController } from './mr-cycle-time.controller'
import { MrCycleTimeService, type MrCycleTimeConfig } from './mr-cycle-time.service'

const CONFIG: MrCycleTimeConfig = {
  gitlabBaseUrl: 'http://gl.test',
  group: 'example',
  adminToken: 'glpat-admin',
  sinceDays: 90,
  kw: 4,
}

// Relative to now, not a fixed date: the controller reads the clock itself (no `nowMs` seam), so a
// pinned pair walks out of the trailing `sinceDays` window as time passes and the average silently
// becomes `null`/0 — a red suite whose cause is the calendar. 4 days ago → 2 days ago = 2.0 days,
// comfortably inside the 90-day window CONFIG declares.
const DAY_MS = 86_400_000
function fakeGitLab(nowMs = Date.now()): typeof fetch {
  return (async (url: string) => {
    const page = Number(new URL(url).searchParams.get('page'))
    const body =
      page === 1
        ? [
            {
              created_at: new Date(nowMs - 4 * DAY_MS).toISOString(),
              merged_at: new Date(nowMs - 2 * DAY_MS).toISOString(),
            },
          ]
        : []
    return { ok: true, status: 200, json: async () => body }
  }) as unknown as typeof fetch
}

describe('MrCycleTimeController (BFF — authenticated, governed, role-aware)', () => {
  let controller: MrCycleTimeController
  let audit: AuditStore

  const build = (config: MrCycleTimeConfig, f: typeof fetch) => {
    audit = new AuditStore()
    const governance = new GovernanceService(audit)
    const auth = new AuthService()
    auth.register('tok-ops', { username: 'admin', role: 'Admin', side: 'DE' })
    auth.register('tok-dev', { username: 'wang', role: 'CN Developer', side: 'CN' })
    const svc = new MrCycleTimeService(
      new ConnectorAccess(new InMemoryConnectorCredentialStore()),
      config,
      f,
    )
    controller = new MrCycleTimeController(auth, governance, svc)
  }

  it('rejects unauthenticated reads', () => {
    build(CONFIG, fakeGitLab())
    expect(() => controller.view(undefined)).toThrow(UnauthorizedException)
  })

  it('503s when the source is not configured', async () => {
    build({ ...CONFIG, gitlabBaseUrl: '' }, fakeGitLab())
    await expect(controller.view('Bearer tok-ops')).rejects.toThrow(ServiceUnavailableException)
  })

  it('serves the org average to the Admin role and audits the read', async () => {
    build(CONFIG, fakeGitLab())
    const v = await controller.view('Bearer tok-ops')
    expect(v).toMatchObject({ scope: 'org', avgDays: 2, count: 1 })
    expect(audit.list({ action: 'ai_ops.mr_cycle_time.read' })[0].outcome).toBe('ok')
  })

  it('serves a self view to a non-admin', async () => {
    build(CONFIG, fakeGitLab())
    const v = await controller.view('Bearer tok-dev')
    expect(v.scope).toBe('self')
  })
})
