import type { PurposeDecl } from '../purposes'

// R-37: a purpose added to `PURPOSES` reaches the Routes tab with no other change. The fixture adds
// one declaration to the real list (and to `declOf`, which `purposes.ts` builds from the same list).
const EXTRA: PurposeDecl = {
  id: 'fixture-new-consumer',
  class: 'interactive',
  wire: 'text',
  tools: false,
  labelKey: 'ai.purpose.fixture-new-consumer',
}

jest.mock('../purposes', () => {
  const actual = jest.requireActual<typeof import('../purposes')>('../purposes')
  return {
    ...actual,
    PURPOSES: [...actual.PURPOSES, EXTRA],
    declOf: (id: string) => (id === EXTRA.id ? EXTRA : actual.declOf(id)),
  }
})

import { AuditStore } from '../../audit/audit.store'
import { AuthService } from '../../governance/auth.service'
import { RegistryService } from '../../registry/registry.service'
import { startMockUpstream, type MockUpstream } from '../../testing/mock-upstream'
import { gatewayHarness, provider } from '../__fixtures__/gateway-harness'
import { AiProviderService } from '../ai-provider.service'
import { GatewayAdminController } from './gateway-admin.controller'

describe('R-37: a new purpose is listed and routable without any other change', () => {
  let mock: MockUpstream
  const h = gatewayHarness()

  beforeAll(async () => {
    mock = await startMockUpstream()
  })
  afterAll(async () => {
    await h.stopAll()
    await mock.close()
  })

  it('GET routes lists it, PUT routes assigns it, and a call on it is served', async () => {
    await h.addProvider(provider('up1', mock.url), 'k-r37')
    const gateway = await h.start()
    const auth = new AuthService()
    auth.register('tok', { username: 'alice', role: 'CN Developer', side: 'CN' })
    const audit = new AuditStore()
    const service = new AiProviderService(h.repo, h.secrets, new RegistryService(), audit)
    const admin = new GatewayAdminController(auth, audit, service, gateway)

    const before = (await admin.routes('Bearer tok')).find((r) => r.id === EXTRA.id)
    expect(before).toMatchObject({ kind: 'purpose', readOnly: false, state: 'not configured' })

    await admin.putRoute(EXTRA.id, { providerId: 'up1', modelId: 'm1' }, 'Bearer tok')
    const after = (await admin.routes('Bearer tok')).find((r) => r.id === EXTRA.id)
    expect(after).toMatchObject({ state: 'ok', route: { providerId: 'up1', modelId: 'm1' } })
    await gateway.text({ purpose: EXTRA.id }, { system: 's', userText: 'u' })
    expect(mock.requests.filter((r) => r.method === 'POST')).toHaveLength(1)
  })
})
