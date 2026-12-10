import { UnauthorizedException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { InMemoryConnectorCredentialStore } from './connector-credential'
import { ConnectorAccess } from './connector-access.service'
import { ConnectorCredentialController } from './connector-credential.controller'
import { ConnectorCredentialService } from './connector-credential.service'
import { OAuthFlowStore } from './oauth/oauth-flow-store'

function make() {
  const auth = new AuthService()
  auth.register('demo-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
  const gov = new GovernanceService(new AuditStore())
  gov.registerWrite('connector.credential.store')
  const store = new InMemoryConnectorCredentialStore()
  const svc = new ConnectorCredentialService(
    store,
    gov,
    new ConnectorAccess(store),
    new OAuthFlowStore(),
  )
  return { ctrl: new ConnectorCredentialController(auth, svc) }
}

const BEARER = 'Bearer demo-wang'

describe('ConnectorCredentialController', () => {
  it('PUT stores and GET reports status; neither returns the secret', async () => {
    const { ctrl } = make()
    const put = await ctrl.put('erpnext', { apiKey: 'KEY', apiSecret: 'SECRET' }, BEARER)
    expect(put.configured).toBe(true)
    expect(JSON.stringify(put)).not.toContain('SECRET')

    const got = await ctrl.get('erpnext', BEARER)
    expect(got).toEqual({ configured: true, kind: 'manual', updatedAt: put.updatedAt })
    expect(JSON.stringify(got)).not.toMatch(/KEY|SECRET/)
  })

  it('DELETE clears', async () => {
    const { ctrl } = make()
    await ctrl.put('erpnext', { apiKey: 'k', apiSecret: 's' }, BEARER)
    expect(await ctrl.remove('erpnext', BEARER)).toEqual({ configured: false })
    expect((await ctrl.get('erpnext', BEARER)).configured).toBe(false)
  })

  it('rejects an unauthenticated request', () => {
    const { ctrl } = make()
    // identify() runs (and throws) synchronously at the front of the envelope, before any promise.
    expect(() => ctrl.get('erpnext', undefined)).toThrow(UnauthorizedException)
  })
})
