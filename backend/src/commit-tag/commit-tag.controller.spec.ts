import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { InMemoryConnectorCredentialStore } from '../connector-credentials/connector-credential'
import { CommitTagController } from './commit-tag.controller'
import { CommitTagService, type CommitTagConfig } from './commit-tag.service'

const CONFIG: CommitTagConfig = {
  gitlabBaseUrl: 'http://gl.test',
  group: 'example',
  adminToken: 'glpat-admin',
  sinceDays: 90,
}

function fakeGitLab(): typeof fetch {
  return (async (url: string) => {
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
    if (url.includes('/groups/')) return ok(url.includes('page=1') ? [{ id: 1 }] : [])
    if (url.includes('/repository/commits'))
      return ok(
        url.includes('page=1')
          ? [
              {
                id: 'a',
                author_email: 'm@de.example.com',
                author_name: 'M',
                message: 'x\n\nAI-Contribution: human',
              },
            ]
          : [],
      )
    return { ok: false, status: 404, json: async () => ({}) }
  }) as unknown as typeof fetch
}

describe('CommitTagController (BFF — authenticated, governed, role-aware)', () => {
  let controller: CommitTagController
  let audit: AuditStore

  const build = (config: CommitTagConfig, f: typeof fetch) => {
    audit = new AuditStore()
    const governance = new GovernanceService(audit)
    const auth = new AuthService()
    auth.register('tok-ops', { username: 'admin', role: 'Admin', side: 'DE' })
    auth.register('tok-dev', { username: 'wang', role: 'CN Developer', side: 'CN' })
    const svc = new CommitTagService(
      new ConnectorAccess(new InMemoryConnectorCredentialStore()),
      config,
      f,
    )
    controller = new CommitTagController(auth, governance, svc)
  }

  it('rejects unauthenticated reads', () => {
    build(CONFIG, fakeGitLab())
    expect(() => controller.view(undefined)).toThrow(UnauthorizedException)
  })

  it('503s when the source is not configured', async () => {
    build({ ...CONFIG, gitlabBaseUrl: '' }, fakeGitLab())
    await expect(controller.view('Bearer tok-ops')).rejects.toThrow(ServiceUnavailableException)
  })

  it('serves the org aggregate to the Admin role and audits the read', async () => {
    build(CONFIG, fakeGitLab())
    const v = await controller.view('Bearer tok-ops')
    expect(v).toMatchObject({ scope: 'org', tagged: 1, total: 1 })
    expect(audit.list({ action: 'ai_ops.commit_tag.read' })[0].outcome).toBe('ok')
  })

  it('serves only the caller-scoped (self) view to a non-admin', async () => {
    build(CONFIG, fakeGitLab())
    const v = await controller.view('Bearer tok-dev')
    expect(v.scope).toBe('self')
    expect(v.authors).toBeUndefined()
  })
})
