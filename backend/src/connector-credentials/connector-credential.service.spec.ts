import { BadRequestException, NotFoundException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import { InMemoryConnectorCredentialStore } from './connector-credential'
import { ConnectorAccess } from './connector-access.service'
import { ConnectorCredentialService } from './connector-credential.service'
import { OAuthFlowStore } from './oauth/oauth-flow-store'
import { InMemoryOAuthStateStore } from './oauth/oauth-state.store'

const WANG: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }
const NOW = '2026-06-10T00:00:00.000Z'

function make() {
  const store = new InMemoryConnectorCredentialStore()
  const audit = new AuditStore()
  const gov = new GovernanceService(audit)
  gov.registerWrite('connector.credential.store')
  const revokeAtSystem = jest.fn(async () => 'revoked' as const)
  const flows = new OAuthFlowStore()
  const svc = new ConnectorCredentialService(
    store,
    gov,
    new ConnectorAccess(store, undefined, revokeAtSystem),
    flows,
  )
  return { store, svc, audit, revokeAtSystem, flows }
}

describe('ConnectorCredentialService', () => {
  it('stores and reports status without leaking the secret', async () => {
    const { svc } = make()
    const out = await svc.store(WANG, 'erpnext', { apiKey: 'k', apiSecret: 's' }, NOW)
    expect(out).toEqual({ configured: true, kind: 'manual', updatedAt: NOW })
    expect(await svc.status(WANG, 'erpnext')).toEqual({
      configured: true,
      kind: 'manual',
      updatedAt: NOW,
    })
  })

  it('stores a manual credential tagged as manual', async () => {
    const { store, svc } = make()
    await svc.store(WANG, 'erpnext', { apiKey: ' k ', apiSecret: 's' }, NOW)
    expect(await store.resolve('wang', 'erpnext')).toEqual({
      kind: 'manual',
      apiKey: 'k',
      apiSecret: 's',
    })
  })

  // E5: a pasted token is bound to the host in effect when it is stored.
  it('stamps a manual token with the origin of the base URL in effect', async () => {
    const store = new InMemoryConnectorCredentialStore()
    const gov = new GovernanceService(new AuditStore())
    gov.registerWrite('connector.credential.store')
    const access = new ConnectorAccess(store, undefined, undefined, undefined, (c) =>
      c === 'gitlab' ? 'https://gitlab.example' : null,
    )
    const svc = new ConnectorCredentialService(store, gov, access, new OAuthFlowStore())
    await svc.store(WANG, 'gitlab', { apiKey: 'glpat', apiSecret: '' }, NOW)
    await svc.store(WANG, 'erpnext', { apiKey: 'k', apiSecret: 's' }, NOW)
    expect(await store.resolve('wang', 'gitlab')).toMatchObject({
      origin: 'https://gitlab.example',
    })
    expect(await store.resolve('wang', 'erpnext')).not.toHaveProperty('origin')
  })

  it('reports an OAuth grant by its account, never by its token', async () => {
    const { store, svc } = make()
    const grant = {
      kind: 'oauth' as const,
      accessToken: 'tok-access',
      refreshToken: 'tok-refresh',
      expiresAt: NOW,
      accountEmail: 'wang@example.com',
      accountId: '7',
    }
    await store.provide('wang', 'gitlab', grant, NOW)
    const status = await svc.status(WANG, 'gitlab')
    expect(status).toEqual({
      configured: true,
      kind: 'oauth',
      accountEmail: 'wang@example.com',
      needsReconnect: false,
      updatedAt: NOW,
    })
    expect(JSON.stringify(status)).not.toContain('tok-')
  })

  it('rejects an unsupported connector id', async () => {
    const { svc } = make()
    await expect(svc.store(WANG, 'sap', { apiKey: 'k', apiSecret: 's' }, NOW)).rejects.toThrow(
      NotFoundException,
    )
  })

  it('rejects an empty apiKey or apiSecret', async () => {
    const { svc } = make()
    await expect(svc.store(WANG, 'erpnext', { apiKey: '', apiSecret: 's' }, NOW)).rejects.toThrow(
      BadRequestException,
    )
    await expect(svc.store(WANG, 'erpnext', { apiKey: 'k', apiSecret: ' ' }, NOW)).rejects.toThrow(
      BadRequestException,
    )
  })

  it('stores a jira credential (email + API token) and rejects a missing token', async () => {
    const { store, svc } = make()
    const status = await svc.store(WANG, 'jira', { apiKey: 'a@b.c', apiSecret: 't' }, NOW)
    expect(status).toEqual({ configured: true, kind: 'manual', updatedAt: NOW })
    expect(await store.resolve('wang', 'jira')).toEqual({
      kind: 'manual',
      apiKey: 'a@b.c',
      apiSecret: 't',
    })
    await expect(svc.store(WANG, 'jira', { apiKey: 'a@b.c', apiSecret: '' }, NOW)).rejects.toThrow(
      BadRequestException,
    )
  })

  it('reports and clears a jira credential like any manual token', async () => {
    const { svc, revokeAtSystem } = make()
    await svc.store(WANG, 'jira', { apiKey: 'a@b.c', apiSecret: 't' }, NOW)
    expect(await svc.status(WANG, 'jira')).toEqual({
      configured: true,
      kind: 'manual',
      updatedAt: NOW,
    })
    expect(await svc.revoke(WANG, 'jira')).toEqual({ configured: false })
    expect(await svc.status(WANG, 'jira')).toEqual({ configured: false })
    expect(revokeAtSystem).not.toHaveBeenCalled()
  })

  it('revokes', async () => {
    const { svc } = make()
    await svc.store(WANG, 'erpnext', { apiKey: 'k', apiSecret: 's' }, NOW)
    expect(await svc.revoke(WANG, 'erpnext')).toEqual({ configured: false })
    expect(await svc.status(WANG, 'erpnext')).toEqual({ configured: false })
  })

  it('revoking a manual token touches no system', async () => {
    const { svc, audit, revokeAtSystem } = make()
    await svc.store(WANG, 'erpnext', { apiKey: 'k', apiSecret: 's' }, NOW)
    await svc.revoke(WANG, 'erpnext')
    expect(revokeAtSystem).not.toHaveBeenCalled()
    expect(audit.list({}).map((r) => r.action)).toContain('connector.credential.revoke')
  })

  it('disconnecting an OAuth grant revokes it at the system, deletes the row and is audited', async () => {
    const { store, svc, audit, revokeAtSystem } = make()
    const grant = {
      kind: 'oauth' as const,
      accessToken: 'tok-access',
      refreshToken: 'tok-refresh',
      expiresAt: NOW,
      accountEmail: 'wang@example.com',
      accountId: '7',
    }
    await store.provide('wang', 'gitlab', grant, NOW)
    expect(await svc.revoke(WANG, 'gitlab')).toEqual({ configured: false })
    expect(revokeAtSystem).toHaveBeenCalledWith('gitlab', grant)
    expect(await store.status('wang', 'gitlab')).toEqual({ configured: false })
    const rows = audit.list({})
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'connector.oauth.disconnect',
          target: 'gitlab',
          outcome: 'ok',
        }),
      ]),
    )
    expect(JSON.stringify(rows)).not.toContain('tok-')
  })

  // Spec addendum: Disconnect stops the automatic reconnect; clearing a manual token does not.
  it('disconnecting an OAuth grant stops the automatic reconnect, clearing a manual token does not', async () => {
    const { store, svc, flows } = make()
    await store.provide(
      'wang',
      'gitlab',
      {
        kind: 'oauth',
        accessToken: 'tok-access',
        refreshToken: 'tok-refresh',
        expiresAt: NOW,
        accountEmail: 'wang@example.com',
        accountId: '7',
      },
      NOW,
    )
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'k', apiSecret: 's' }, NOW)
    await svc.revoke(WANG, 'gitlab')
    await svc.revoke(WANG, 'erpnext')
    expect(await flows.isDisconnected('wang', 'gitlab')).toBe(true)
    expect(await flows.isDisconnected('wang', 'erpnext')).toBe(false)
  })

  // N7: the Disconnect mark is written before the row goes, so a failed mark leaves the grant in
  // place and a retry is a Disconnect again, not a Clear that never marks.
  it('a Disconnect whose state write fails once is still durable after the retry', async () => {
    const store = new InMemoryConnectorCredentialStore()
    const gov = new GovernanceService(new AuditStore())
    const state = new InMemoryOAuthStateStore()
    jest.spyOn(state, 'setDisconnected').mockRejectedValueOnce(new Error('connection terminated'))
    const flows = new OAuthFlowStore(state)
    const svc = new ConnectorCredentialService(
      store,
      gov,
      new ConnectorAccess(
        store,
        undefined,
        jest.fn(async () => 'revoked' as const),
      ),
      flows,
    )
    await store.provide(
      'wang',
      'gitlab',
      {
        kind: 'oauth',
        accessToken: 'tok-access',
        refreshToken: 'tok-refresh',
        expiresAt: NOW,
        accountEmail: 'wang@example.com',
        accountId: '7',
      },
      NOW,
    )
    await expect(svc.revoke(WANG, 'gitlab')).rejects.toThrow('connection terminated')
    expect((await svc.status(WANG, 'gitlab')).kind).toBe('oauth')
    expect(await svc.revoke(WANG, 'gitlab')).toEqual({ configured: false })
    expect(await flows.blocked('wang', 'gitlab')).toBe('disconnected')
  })

  it('a row that cannot be decrypted can still be cleared', async () => {
    const { store, svc } = make()
    await store.provide('wang', 'gitlab', { kind: 'manual', apiKey: 'p', apiSecret: '' }, NOW)
    jest.spyOn(store, 'read').mockRejectedValue(new Error('unable to authenticate data'))
    expect(await svc.status(WANG, 'gitlab')).toEqual({ configured: true, updatedAt: NOW })
    expect(await svc.revoke(WANG, 'gitlab')).toEqual({ configured: false })
    expect(await store.status('wang', 'gitlab')).toEqual({ configured: false })
  })

  // E32: the read that decides between Disconnect and Clear runs inside the envelope, so a failing
  // database leaves an audit row instead of a bare 500.
  it('a store failure while clearing is audited', async () => {
    const { store, svc, audit } = make()
    jest.spyOn(store, 'read').mockRejectedValue(new Error('connection terminated'))
    jest.spyOn(store, 'status').mockRejectedValue(new Error('connection terminated'))
    await expect(svc.revoke(WANG, 'gitlab')).rejects.toThrow('connection terminated')
    expect(audit.list({})).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: 'gitlab', outcome: 'error', actor: 'wang' }),
      ]),
    )
  })

  it('stores a gitlab token-only credential (apiSecret optional)', async () => {
    const { svc } = make()
    const status = await svc.store(WANG, 'gitlab', { apiKey: 'glpat-xxx', apiSecret: '' }, NOW)
    expect(status).toEqual({ configured: true, kind: 'manual', updatedAt: NOW })
    expect(await svc.status(WANG, 'gitlab')).toEqual({
      configured: true,
      kind: 'manual',
      updatedAt: NOW,
    })
  })

  it('rejects a gitlab credential with a blank token', async () => {
    const { svc } = make()
    await expect(svc.store(WANG, 'gitlab', { apiKey: ' ', apiSecret: '' }, NOW)).rejects.toThrow(
      /apiKey/,
    )
  })

  // Family 7 (ops/scan/p1-families.md #7): REQUIRED is a plain object literal, so before the
  // Object.hasOwn guard, `REQUIRED['constructor']` etc. returned the inherited Object.prototype
  // member instead of undefined — `assertSupported` would have let a connector id spelled exactly
  // like one of these through as "supported". Reflected off the runtime, not hand-listed, so a new
  // Object.prototype member picked up by a future engine is covered automatically.
  describe.each(Object.getOwnPropertyNames(Object.prototype))(
    'a connector id named %s (an Object.prototype member)',
    (member) => {
      it('is rejected as unsupported, not treated as a real connector', async () => {
        const { svc } = make()
        await expect(svc.store(WANG, member, { apiKey: 'k', apiSecret: 's' }, NOW)).rejects.toThrow(
          NotFoundException,
        )
      })
    },
  )
})
