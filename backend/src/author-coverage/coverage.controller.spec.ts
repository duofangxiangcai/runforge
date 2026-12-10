import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { InMemoryConnectorCredentialStore } from '../connector-credentials/connector-credential'
import { CoverageController } from './coverage.controller'
import { CoverageService, type CoverageConfig } from './coverage.service'
import { InMemoryCoverageSnapshotStore, type CoverageSnapshot } from './coverage-snapshot'

const SNAP: CoverageSnapshot = {
  asOf: '2026-06-22T09:00:00Z',
  org: { covered: 132, total: 198 },
  authors: [{ email: 'wanghao@example.com', name: 'Wang Hao', covered: 11, total: 22 }],
  repos: [],
}

const CONFIG: CoverageConfig = {
  gitlabBaseUrl: 'http://gitlab.test',
  triggerUrl: 'http://host.test/refresh',
  triggerToken: 'secret',
}

describe('CoverageController (BFF — authenticated, governed, role-aware)', () => {
  let controller: CoverageController
  let audit: AuditStore
  let store: InMemoryCoverageSnapshotStore
  let fetchImpl: typeof fetch

  const build = () => {
    audit = new AuditStore()
    const governance = new GovernanceService(audit)
    governance.registerWrite('ai_ops.coverage.refresh')
    const auth = new AuthService()
    auth.register('tok-ops', { username: 'admin', role: 'Admin', side: 'DE' })
    auth.register('tok-dev', { username: 'wang', role: 'CN Developer', side: 'CN' })
    const connectors = new ConnectorAccess(new InMemoryConnectorCredentialStore())
    const svc = new CoverageService(store, connectors, CONFIG, fetchImpl)
    controller = new CoverageController(auth, governance, svc)
  }

  beforeEach(async () => {
    store = new InMemoryCoverageSnapshotStore()
    fetchImpl = (async () => ({
      ok: true,
      status: 200,
      json: async () => SNAP,
    })) as unknown as typeof fetch
    build()
  })

  it('rejects unauthenticated reads', () => {
    expect(() => controller.view(undefined)).toThrow(UnauthorizedException)
  })

  it('returns 503 before the first snapshot', async () => {
    await expect(controller.view('Bearer tok-ops')).rejects.toThrow(ServiceUnavailableException)
  })

  it('serves the org aggregate to the AI-Ops role', async () => {
    await store.save(SNAP)
    const v = await controller.view('Bearer tok-ops')
    expect(v).toMatchObject({ scope: 'org', covered: 132, total: 198 })
  })

  it('serves only the caller-scoped view to a non-admin', async () => {
    await store.save(SNAP)
    const v = await controller.view('Bearer tok-dev')
    expect(v.scope).toBe('self')
    expect(v.authors).toBeUndefined()
  })

  it('lets the AI-Ops role refresh (triggers the host batch, persists, audits the write)', async () => {
    const saved = await controller.refresh('Bearer tok-ops')
    expect(saved.asOf).toBe(SNAP.asOf)
    expect(await store.latest()).not.toBeNull()
    expect(audit.list({ action: 'ai_ops.coverage.refresh' })[0].outcome).toBe('ok')
  })
})
