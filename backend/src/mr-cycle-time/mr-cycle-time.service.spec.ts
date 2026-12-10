import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { InMemoryConnectorCredentialStore } from '../connector-credentials/connector-credential'
import type { Identity } from '../core/governance/identity'
import { MrCycleTimeService, type MrCycleTimeConfig } from './mr-cycle-time.service'

const ADMIN: Identity = { username: 'admin', role: 'Admin', side: 'DE' }
const DEV: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }

const CONFIG: MrCycleTimeConfig = {
  gitlabBaseUrl: 'http://gl.test',
  group: 'example',
  adminToken: 'glpat-admin',
  sinceDays: 90,
  kw: 4,
}

const NOW = Date.parse('2026-06-23T06:00:00Z')

// Two merged MRs (2.0d + 1.5d → mean 1.8); records which token header and scope each call carried.
function fakeGitLab(opts: { tokens?: string[]; scopes?: string[] }): typeof fetch {
  return (async (url: string, init?: { headers?: Record<string, string> }) => {
    opts.tokens?.push(init?.headers?.['PRIVATE-TOKEN'] ?? init?.headers?.Authorization ?? '')
    opts.scopes?.push(new URL(url).searchParams.get('scope') ?? '')
    const page = Number(new URL(url).searchParams.get('page'))
    const body =
      page === 1
        ? [
            { created_at: '2026-05-25T08:00:00Z', merged_at: '2026-05-27T08:00:00Z' },
            { created_at: '2026-05-25T08:00:00Z', merged_at: '2026-05-26T20:00:00Z' },
          ]
        : []
    return { ok: true, status: 200, json: async () => body }
  }) as unknown as typeof fetch
}

describe('MrCycleTimeService', () => {
  const setup = (opts: { f: typeof fetch; config?: Partial<MrCycleTimeConfig> }) => {
    const connectors = new InMemoryConnectorCredentialStore()
    const svc = new MrCycleTimeService(
      new ConnectorAccess(connectors),
      { ...CONFIG, ...opts.config },
      opts.f,
    )
    return { svc, connectors }
  }

  it('returns null when the source is not configured (BFF maps to 503)', async () => {
    const { svc } = setup({ f: fakeGitLab({}), config: { gitlabBaseUrl: '' } })
    expect(await svc.viewFor(ADMIN, NOW)).toBeNull()
  })

  it('Admin → org average over the whole group, read with the .env token (scope=all)', async () => {
    const tokens: string[] = []
    const scopes: string[] = []
    const { svc } = setup({ f: fakeGitLab({ tokens, scopes }) })
    const v = await svc.viewFor(ADMIN, NOW)
    expect(v).toMatchObject({ scope: 'org', avgDays: 1.8, count: 2, target: 4 })
    expect(tokens).toContain('glpat-admin')
    expect(scopes).toContain('all')
  })

  it('developer → self average, read with their /settings PAT (scope=assigned_to_me)', async () => {
    const tokens: string[] = []
    const scopes: string[] = []
    const { svc, connectors } = setup({ f: fakeGitLab({ tokens, scopes }) })
    await connectors.provide(
      'wang',
      'gitlab',
      { kind: 'manual', apiKey: 'glpat-wang', apiSecret: '' },
      'now',
    )
    const v = await svc.viewFor(DEV, NOW)
    expect(v).toMatchObject({ scope: 'self', avgDays: 1.8, count: 2, matched: true })
    expect(tokens).toContain('glpat-wang')
    expect(tokens).not.toContain('glpat-admin')
    expect(scopes).toContain('assigned_to_me')
  })

  it('developer with an OAuth grant → self average, read with a bearer header', async () => {
    const tokens: string[] = []
    const { svc, connectors } = setup({ f: fakeGitLab({ tokens }) })
    await connectors.provide(
      'wang',
      'gitlab',
      {
        kind: 'oauth',
        accessToken: 'oauth-wang',
        refreshToken: 'oauth-rt',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        accountEmail: 'wang@cn.example.com',
        accountId: '1',
      },
      'now',
    )
    const v = await svc.viewFor(DEV, NOW)
    expect(v).toMatchObject({ scope: 'self', count: 2, matched: true })
    expect(tokens).toEqual(expect.arrayContaining(['Bearer oauth-wang']))
    expect(tokens).not.toContain('oauth-wang')
  })

  it('developer with no GitLab token → empty self view (no error)', async () => {
    const { svc } = setup({ f: fakeGitLab({}) })
    const v = await svc.viewFor(DEV, NOW)
    expect(v).toMatchObject({ scope: 'self', avgDays: null, count: 0, matched: false })
  })

  it('Admin read failure returns null → BFF 503, never a 500', async () => {
    const f = (async () => ({
      ok: false,
      status: 404,
      json: async () => ({}),
    })) as unknown as typeof fetch
    const { svc } = setup({ f })
    expect(await svc.viewFor(ADMIN, NOW)).toBeNull()
  })

  it('a developer whose own PAT is rejected gets an empty self view, not an error', async () => {
    const f = (async () => ({
      ok: false,
      status: 401,
      json: async () => ({}),
    })) as unknown as typeof fetch
    const { svc, connectors } = setup({ f })
    await connectors.provide(
      'wang',
      'gitlab',
      { kind: 'manual', apiKey: 'glpat-bad', apiSecret: '' },
      'now',
    )
    const v = await svc.viewFor(DEV, NOW)
    expect(v).toMatchObject({ scope: 'self', avgDays: null, count: 0, matched: false })
  })

  it('caches within the TTL (a second read does not re-hit GitLab)', async () => {
    const tokens: string[] = []
    const { svc } = setup({ f: fakeGitLab({ tokens }) })
    await svc.viewFor(ADMIN, NOW)
    const calls = tokens.length
    await svc.viewFor(ADMIN, NOW + 1_000)
    expect(tokens).toHaveLength(calls)
  })

  // E24: the config's getters follow the integration settings; a save must not be answered from
  // the cache of the previous configuration.
  it('reads again after the configuration changed, within the TTL', async () => {
    const tokens: string[] = []
    const config = { ...CONFIG }
    const svc = new MrCycleTimeService(
      new ConnectorAccess(new InMemoryConnectorCredentialStore()),
      config,
      fakeGitLab({ tokens }),
    )
    await svc.viewFor(ADMIN, NOW)
    const calls = tokens.length
    config.adminToken = 'rotated-admin-token'
    await svc.viewFor(ADMIN, NOW + 1_000)
    expect(tokens.length).toBeGreaterThan(calls)
    expect(tokens).toContain('rotated-admin-token')
  })
})
