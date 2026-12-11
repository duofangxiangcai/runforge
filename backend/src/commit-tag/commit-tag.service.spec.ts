import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { InMemoryConnectorCredentialStore } from '../connector-credentials/connector-credential'
import type { Identity } from '../core/governance/identity'
import { CommitTagService, type CommitTagConfig } from './commit-tag.service'

const ADMIN: Identity = { username: 'admin', role: 'Admin', side: 'DE' }
const DEV: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }

const CONFIG: CommitTagConfig = {
  gitlabBaseUrl: 'http://gl.test',
  group: 'example',
  adminToken: 'glpat-admin',
  sinceDays: 90,
}

const NOW = Date.parse('2026-06-23T06:00:00Z')

// Route /user to a configured identity, group projects + commits to a fixed fixture. `tokens` records
// which token header each call carried so the test can prove Admin used .env and the dev used
// their own.
function fakeGitLab(opts: {
  userEmail?: string
  userStatus?: number
  tokens?: string[]
}): typeof fetch {
  const tagged = (id: string, email: string, name: string) => ({
    id,
    author_email: email,
    author_name: name,
    message: 'feat: x\n\nAI-Contribution: ai-auto',
  })
  const untagged = (id: string, email: string, name: string) => ({
    id,
    author_email: email,
    author_name: name,
    message: 'fix: x',
  })
  return (async (url: string, init?: { headers?: Record<string, string> }) => {
    opts.tokens?.push(init?.headers?.['PRIVATE-TOKEN'] ?? init?.headers?.Authorization ?? '')
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
    if (url.endsWith('/api/v4/user')) {
      return {
        ok: (opts.userStatus ?? 200) < 400,
        status: opts.userStatus ?? 200,
        json: async () => ({ commit_email: opts.userEmail }),
      }
    }
    if (url.includes('/groups/')) return ok(url.includes('page=1') ? [{ id: 1 }] : [])
    if (url.includes('/repository/commits')) {
      return ok(
        url.includes('page=1')
          ? [
              tagged('a', 'wang@cn.example.com', 'L. Wang'),
              untagged('b', 'wang@cn.example.com', 'L. Wang'),
              tagged('c', 'becker@de.example.com', 'M. Becker'),
            ]
          : [],
      )
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }) as unknown as typeof fetch
}

describe('CommitTagService', () => {
  const setup = (opts: {
    devToken?: boolean
    f: typeof fetch
    config?: Partial<CommitTagConfig>
  }) => {
    const connectors = new InMemoryConnectorCredentialStore()
    const config = { ...CONFIG, ...opts.config }
    const svc = new CommitTagService(new ConnectorAccess(connectors), config, opts.f)
    return { svc, connectors }
  }

  it('returns null when the source is not configured (BFF maps to 503)', async () => {
    const { svc } = setup({ f: fakeGitLab({}), config: { gitlabBaseUrl: '' } })
    expect(await svc.viewFor(ADMIN, NOW)).toBeNull()
  })

  it('Admin gets the org aggregate + per-author rows, read with the .env token', async () => {
    const tokens: string[] = []
    const { svc } = setup({ f: fakeGitLab({ tokens }) })
    const v = await svc.viewFor(ADMIN, NOW)
    expect(v).toMatchObject({ scope: 'org', tagged: 2, total: 3, pct: 66.7 })
    expect(v!.authors).toHaveLength(2)
    expect(tokens).toContain('glpat-admin') // used .env, never resolved a /settings PAT
  })

  it('a developer sees only their own row, matched via their /settings GitLab token', async () => {
    const tokens: string[] = []
    const { svc, connectors } = setup({
      f: fakeGitLab({ userEmail: 'wang@cn.example.com', tokens }),
    })
    await connectors.provide(
      'wang',
      'gitlab',
      { kind: 'manual', apiKey: 'glpat-wang', apiSecret: '' },
      'now',
    )
    const v = await svc.viewFor(DEV, NOW)
    expect(v).toMatchObject({ scope: 'self', matched: true, tagged: 1, total: 2, pct: 50 })
    expect(v!.authors).toBeUndefined()
    expect(tokens).toContain('glpat-wang') // read with the dev's own PAT, not the .env one
    expect(tokens).not.toContain('glpat-admin')
  })

  it('a developer with an OAuth grant reads their row with a bearer header', async () => {
    const tokens: string[] = []
    const { svc, connectors } = setup({
      f: fakeGitLab({ userEmail: 'wang@cn.example.com', tokens }),
    })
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
    expect(v).toMatchObject({ scope: 'self', matched: true, tagged: 1, total: 2 })
    expect(tokens.length).toBeGreaterThan(0)
    expect(new Set(tokens)).toEqual(new Set(['Bearer oauth-wang']))
  })

  it('a developer with no GitLab token configured gets an empty self view (no error)', async () => {
    const { svc } = setup({ f: fakeGitLab({}) })
    const v = await svc.viewFor(DEV, NOW)
    expect(v).toMatchObject({ scope: 'self', matched: false, tagged: 0, total: 0 })
  })

  it('Admin read failure (misconfigured group / GitLab unreachable) returns null → BFF 503, never a 500', async () => {
    const f = (async (url: string) => {
      if (url.includes('/groups/')) return { ok: false, status: 404, json: async () => ({}) }
      return { ok: true, status: 200, json: async () => [] }
    }) as unknown as typeof fetch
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
    expect(v).toMatchObject({ scope: 'self', matched: false, tagged: 0, total: 0 })
  })

  it('caches within the TTL (a second read does not re-hit GitLab)', async () => {
    const tokens: string[] = []
    const { svc } = setup({ f: fakeGitLab({ tokens }) })
    await svc.viewFor(ADMIN, NOW)
    const calls = tokens.length
    await svc.viewFor(ADMIN, NOW + 1_000) // within 60s TTL
    expect(tokens).toHaveLength(calls)
  })

  // E24: the config's getters follow the integration settings; a save must not be answered from
  // the cache of the previous configuration.
  it('reads again after the configuration changed, within the TTL', async () => {
    const tokens: string[] = []
    const config = { ...CONFIG }
    const svc = new CommitTagService(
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
