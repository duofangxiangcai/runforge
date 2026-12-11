import { BadRequestException } from '@nestjs/common'
import { FrappeStatusError } from '../core/connectors/frappe'
import type { AccountListItem } from '../core/governance/auth-account.store'
import { ERPNEXT_DOCTYPES_USED } from '../relay/erpnext-doctypes'
import { ERPNEXT_CREDENTIAL_MISSING_CODE } from '../relay/frappe-client.factory'
import { AccessCheckService } from './access-check.service'

const identity = { username: 'ann', role: 'user' } as never
const uuid = '3f2a9c1e-1111-4222-8333-444455556666'

function account(over: Partial<AccountListItem> = {}): AccountListItem {
  return {
    username: 'ann',
    name: 'Ann',
    role: 'user',
    side: 'example',
    authSource: 'sso',
    groups: ['/devs'],
    lastLoginAt: '2026-11-01T00:00:00.000Z',
    ...over,
  } as AccountListItem
}

interface Setup {
  acct?: AccountListItem | null
  header?: string | null
  stored?: boolean
  factoryError?: Error
  client?: Record<string, unknown>
}

function build(o: Setup = {}) {
  const client = {
    whoAmI: async () => 'ann',
    listDocs: async () => [{ name: 'X-1' }],
    hasPermission: async () => true,
    ...o.client,
  }
  const svc = new AccessCheckService(
    { govern: async (_: unknown, fn: () => unknown) => fn() } as never,
    { accountOf: async () => (o.acct === undefined ? account() : o.acct) } as never,
    { mapping: async () => ({ '/devs': 'user' }) } as never,
    { hasStored: async () => o.stored ?? false } as never,
    {
      resolve: async () => {
        if (o.factoryError) throw o.factoryError
        return { client, personal: o.header === undefined ? 'token k:s' : o.header }
      },
    } as never,
  )
  return svc
}

const byId = async (svc: AccessCheckService, id: string) =>
  (await svc.check(identity)).find((c) => c.id === id)!

describe('AccessCheckService', () => {
  describe('me.account', () => {
    it('ok with mapped groups', async () => {
      expect((await byId(build(), 'me.account')).status).toBe('ok')
    })
    it('warns on SSO with no groups', async () => {
      expect((await byId(build({ acct: account({ groups: [] }) }), 'me.account')).status).toBe(
        'warn',
      )
    })
    it('warns naming an unmapped Entra id', async () => {
      const c = await byId(build({ acct: account({ groups: [uuid, '/devs'] }) }), 'me.account')
      expect(c.status).toBe('warn')
      expect(c.reason).toContain(uuid)
      expect(c.hint).toContain('send group names through the Keycloak groups mapper'.slice(5))
    })
    it('does not treat an unmapped nested path as an id', async () => {
      const c = await byId(build({ acct: account({ groups: ['/devs/backend'] }) }), 'me.account')
      expect(c.reason).toContain('/devs/backend')
      expect(c.hint).not.toContain('Keycloak')
    })
    it('warns when none of the groups is mapped, naming where mappings are set', async () => {
      const c = await byId(
        build({ acct: account({ groups: ['/workbench-demo/side-cn'] }) }),
        'me.account',
      )
      expect(c.status).toBe('warn')
      expect(c.reason).toContain('none of your groups is mapped to a role: /workbench-demo/side-cn')
      expect(c.hint).toContain('Group role mapping')
    })
    it('says so when no group is mapped at all', async () => {
      const svc = build({ acct: account({ groups: ['/workbench-demo/ai-workbench-admins'] }) })
      ;(svc as unknown as { groupRoles: { mapping: () => Promise<object> } }).groupRoles.mapping =
        async () => ({})
      const c = await byId(svc, 'me.account')
      expect(c.status).toBe('warn')
      expect(c.hint).toContain('No group is mapped to a workbench role yet')
    })
    it('stays ok when one group is mapped and another is not', async () => {
      const c = await byId(
        build({ acct: account({ groups: ['/devs', '/workbench-demo/side-cn'] }) }),
        'me.account',
      )
      expect(c.status).toBe('ok')
      expect(c.reason).toContain('unmapped groups: /workbench-demo/side-cn')
    })
    it('local account is ok', async () => {
      const c = await byId(
        build({ acct: account({ authSource: 'local', groups: [] }) }),
        'me.account',
      )
      expect(c).toMatchObject({ status: 'ok', reason: 'local account' })
    })
  })

  describe('me.erpnext.credential', () => {
    it.each([
      ['token k:s', false, 'ok', 'personal (manual)'],
      ['Bearer t', false, 'ok', 'personal (oauth)'],
      [null, false, 'warn', 'deployment key'],
    ])('%s -> %s', async (header, stored, status, label) => {
      const c = await byId(build({ header, stored }), 'me.erpnext.credential')
      expect(c.status).toBe(status)
      expect(c.reason).toContain(label)
    })
    const missing = () =>
      new BadRequestException({
        message: 'No ERPNext credential',
        code: ERPNEXT_CREDENTIAL_MISSING_CODE,
      })
    it('stored but unusable fails', async () => {
      const c = await byId(
        build({ factoryError: missing(), stored: true }),
        'me.erpnext.credential',
      )
      expect(c.status).toBe('fail')
      expect(c.reason).toContain('stored but unusable')
    })
    it('none fails with a connect hint', async () => {
      const c = await byId(build({ factoryError: missing() }), 'me.erpnext.credential')
      expect(c.status).toBe('fail')
      expect(c.reason).toContain('none')
      expect(c.hint).toContain('Connect ERPNext')
    })
  })

  it('answers not-configured rows, not a throw, without ERPNEXT_BASE_URL', async () => {
    const svc = build({
      factoryError: new BadRequestException('ERPNext base URL is not configured'),
    })
    const rows = await svc.check(identity)
    expect(rows.filter((r) => r.id.startsWith('me.erpnext')).map((r) => r.status)).toEqual([
      'not-configured',
      'not-configured',
    ])
  })

  it('names the service account on the credential row under the deployment key', async () => {
    const svc = build({ header: null, client: { whoAmI: async () => 'svc@x' } })
    const c = await byId(svc, 'me.erpnext.credential')
    expect(c.status).toBe('warn')
    expect(c.reason).toContain('service account svc@x')
    const unread = build({
      header: null,
      client: { whoAmI: async () => Promise.reject(new Error('x')) },
    })
    expect((await byId(unread, 'me.erpnext.credential')).reason).not.toContain('service account')
  })

  describe('me.erpnext.user', () => {
    it('warns when the ERPNext user differs, naming both', async () => {
      const c = await byId(build({ client: { whoAmI: async () => 'Bob@x' } }), 'me.erpnext.user')
      expect(c.status).toBe('warn')
      expect(c.reason).toContain('Bob@x')
      expect(c.reason).toContain('ann')
    })
    it('matches case-insensitively', async () => {
      const c = await byId(build({ client: { whoAmI: async () => 'ANN' } }), 'me.erpnext.user')
      expect(c.status).toBe('ok')
    })
    it('names the service account under the deployment key', async () => {
      const c = await byId(
        build({ header: null, client: { whoAmI: async () => 'svc@x' } }),
        'me.erpnext.user',
      )
      expect(c.status).toBe('ok')
      expect(c.reason).toContain('service account svc@x')
    })
  })

  describe('doctype rows', () => {
    const id = 'me.erpnext.doctype:HD Ticket'
    it('has one row per used doctype', async () => {
      const ids = (await build().check(identity)).map((c) => c.id)
      for (const d of ERPNEXT_DOCTYPES_USED) expect(ids).toContain(`me.erpnext.doctype:${d}`)
    })
    it('ok when read and write allowed, naming the credential', async () => {
      const c = await byId(build(), id)
      expect(c.status).toBe('ok')
      expect(c.reason).toContain('personal (manual)')
    })
    it('fails on 403 read', async () => {
      const listDocs = async () => {
        throw new FrappeStatusError(403, 'denied')
      }
      const c = await byId(build({ client: { listDocs } }), id)
      expect(c).toMatchObject({ status: 'fail' })
      expect(c.reason).toContain('ERPNext role missing for HD Ticket')
    })
    it('warns on 429', async () => {
      const listDocs = async () => {
        throw new FrappeStatusError(429, 'slow')
      }
      const c = await byId(build({ client: { listDocs } }), id)
      expect(c.status).toBe('warn')
      expect(c.reason).toContain('rate limited, retry')
    })
    it('warns on an empty written doctype', async () => {
      const c = await byId(build({ client: { listDocs: async () => [] } }), id)
      expect(c.status).toBe('warn')
      expect(c.reason).toContain('write not checked: no document')
    })
    it('fails when has_permission answers false or 403', async () => {
      for (const hasPermission of [
        async () => false,
        async () => {
          throw new FrappeStatusError(403, 'no')
        },
      ]) {
        const c = await byId(build({ client: { hasPermission } }), id)
        expect(c.status).toBe('fail')
        expect(c.reason).toContain('ERPNext role missing write on HD Ticket')
      }
    })
    it.each([404, 417])('ok with a note when has_permission answers %i', async (status) => {
      const hasPermission = async () => {
        throw new FrappeStatusError(status, 'x')
      }
      const c = await byId(build({ client: { hasPermission } }), id)
      expect(c.status).toBe('warn')
      expect(c.reason).toContain('write not checked: has_permission unavailable')
    })
    it('keeps remote error bodies out of the reason', async () => {
      const listDocs = async () => {
        throw new FrappeStatusError(500, 'ERPNext 500: Traceback secret-body')
      }
      const c = await byId(build({ client: { listDocs } }), id)
      expect(c.status).toBe('fail')
      expect(c.reason).toContain('ERPNext 500')
      expect(c.reason).not.toContain('secret-body')
    })
    it('does not ask has_permission for a read-only doctype', async () => {
      const hasPermission = jest.fn()
      const c = await byId(build({ client: { hasPermission } }), 'me.erpnext.doctype:HD Agent')
      expect(c.status).toBe('ok')
      expect(hasPermission.mock.calls.map((a) => a[0])).not.toContain('HD Agent')
    })
  })
  it('names the error class, not its text, for a non-HTTP failure', async () => {
    const listDocs = async () => {
      throw new TypeError('secret-text')
    }
    const c = await byId(build({ client: { listDocs } }), 'me.erpnext.doctype:HD Ticket')
    expect(c.status).toBe('fail')
    expect(c.reason).toContain('TypeError')
    expect(c.reason).not.toContain('secret-text')
  })

  it('carries a failed ERPNext probe on every named row', async () => {
    const svc = build({ factoryError: new Error('boom') })
    const rows = (await svc.check(identity)).filter((r) => r.id.startsWith('me.erpnext'))
    expect(rows.map((r) => r.id)).toEqual([
      'me.erpnext.credential',
      'me.erpnext.user',
      ...ERPNEXT_DOCTYPES_USED.map((d) => `me.erpnext.doctype:${d}`),
    ])
    for (const r of rows) expect(r).toMatchObject({ status: 'fail', reason: 'boom' })
  })
})
