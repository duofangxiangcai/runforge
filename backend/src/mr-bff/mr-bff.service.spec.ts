import { AuditStore } from '../core/audit/audit.store'
import { GovernanceService } from '../core/governance/governance.service'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { InMemoryConnectorCredentialStore } from '../connector-credentials/connector-credential'
import { GitLabMrClientFactory } from './gitlab-mr-client'
import { MrBffService } from './mr-bff.service'

const identity = { username: 'u', role: 'Dev' }

function svc(baseUrl: string, fetchStub?: typeof fetch, seeded = false) {
  const store = new InMemoryConnectorCredentialStore()
  if (seeded)
    void store.provide(
      'u',
      'gitlab',
      { kind: 'manual', apiKey: 'glpat', apiSecret: '' },
      '2026-06-22T00:00:00Z',
    )
  const factory = new GitLabMrClientFactory(new ConnectorAccess(store), () => baseUrl, fetchStub)
  return new MrBffService(factory, new GovernanceService(new AuditStore()))
}

it('list returns configured:false and no items when unconfigured', async () => {
  expect(await svc('').list(identity)).toEqual({ configured: false, items: [] })
})

it('list returns configured:true items when a token is present', async () => {
  const f = (async () => ({
    ok: true,
    text: async () => JSON.stringify([]),
  })) as unknown as typeof fetch
  const out = await svc('https://gl', f, true).list(identity)
  expect(out).toEqual({ configured: true, items: [] })
})

it('comment is rejected when unconfigured (no silent default token)', async () => {
  await expect(svc('').comment(identity, 'workbench-demo/billing', '42', 'hi')).rejects.toThrow()
})
