import { BadGatewayException, ServiceUnavailableException } from '@nestjs/common'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import {
  InMemoryConnectorCredentialStore,
  type ConnectorSecret,
} from '../connector-credentials/connector-credential'
import type { Identity } from '../core/governance/identity'
import { CoverageService, type CoverageConfig } from './coverage.service'
import { InMemoryCoverageSnapshotStore, type CoverageSnapshot } from './coverage-snapshot'

const ADMIN: Identity = { username: 'admin', role: 'Admin', side: 'DE' }
const DEV: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }

const SNAP: CoverageSnapshot = {
  asOf: '2026-06-22T09:00:00Z',
  org: { covered: 132, total: 198 },
  authors: [
    { email: 'wanghao@example.com', name: 'Wang Hao', covered: 11, total: 22 },
    { email: 'liyumeng@example.com', name: 'Li Yumeng', covered: 33, total: 44 },
  ],
  repos: [],
}

const CONFIG: CoverageConfig = {
  gitlabBaseUrl: 'http://gitlab.test',
  triggerUrl: 'http://host.test/refresh',
  triggerToken: 'secret',
}

// Minimal fetch fake: route /user to a configured identity, the trigger to a snapshot.
function fakeFetch(routes: {
  user?: unknown
  trigger?: unknown
  userStatus?: number
}): typeof fetch {
  return (async (input: string) => {
    if (String(input).endsWith('/api/v4/user')) {
      return {
        ok: (routes.userStatus ?? 200) < 400,
        status: routes.userStatus ?? 200,
        json: async () => routes.user,
      }
    }
    return { ok: true, status: 200, json: async () => routes.trigger }
  }) as unknown as typeof fetch
}

describe('CoverageService', () => {
  const setup = async (opts: {
    snapshot?: CoverageSnapshot
    devToken?: boolean
    devSecret?: ConnectorSecret
    f?: typeof fetch
  }) => {
    const store = new InMemoryCoverageSnapshotStore()
    if (opts.snapshot) await store.save(opts.snapshot)
    const connectors = new InMemoryConnectorCredentialStore()
    const devSecret: ConnectorSecret | undefined = opts.devToken
      ? { kind: 'manual', apiKey: 'glpat-x', apiSecret: '' }
      : opts.devSecret
    if (devSecret) await connectors.provide('wang', 'gitlab', devSecret, 'now')
    const f = opts.f ?? fakeFetch({})
    return new CoverageService(store, new ConnectorAccess(connectors), CONFIG, f)
  }

  it('returns null when no snapshot has been collected yet', async () => {
    const svc = await setup({})
    expect(await svc.viewFor(ADMIN)).toBeNull()
  })

  it('Admin gets the org aggregate (everyone combined) without needing a token', async () => {
    const svc = await setup({ snapshot: SNAP })
    const v = await svc.viewFor(ADMIN)
    expect(v).toMatchObject({ scope: 'org', covered: 132, total: 198, pct: 66.7 })
    expect(v!.authors).toHaveLength(2)
  })

  it('a developer sees only their own row, matched via their /settings GitLab token', async () => {
    const f = fakeFetch({ user: { commit_email: 'wanghao@example.com' } })
    const svc = await setup({ snapshot: SNAP, devToken: true, f })
    const v = await svc.viewFor(DEV)
    expect(v).toMatchObject({ scope: 'self', matched: true, covered: 11, total: 22, pct: 50 })
    expect(v!.authors).toBeUndefined()
  })

  it('reads the identity of an OAuth grant with a bearer header', async () => {
    const seen: Record<string, string>[] = []
    const inner = fakeFetch({ user: { commit_email: 'wanghao@example.com' } })
    const f = ((url: string, init?: RequestInit) => {
      seen.push(init?.headers as Record<string, string>)
      return inner(url, init)
    }) as typeof fetch
    const devSecret: ConnectorSecret = {
      kind: 'oauth',
      accessToken: 'oauth-at',
      refreshToken: 'oauth-rt',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      accountEmail: 'wanghao@example.com',
      accountId: '1',
    }
    const svc = await setup({ snapshot: SNAP, devSecret, f })
    expect(await svc.viewFor(DEV)).toMatchObject({ scope: 'self', matched: true })
    expect(seen[0]).toEqual({ Authorization: 'Bearer oauth-at' })
  })

  it('a developer with no GitLab token configured gets an empty self view', async () => {
    const svc = await setup({ snapshot: SNAP, devToken: false })
    const v = await svc.viewFor(DEV)
    expect(v).toMatchObject({ scope: 'self', matched: false, covered: 0, total: 0 })
  })

  it('refresh triggers the host batch and persists the returned snapshot', async () => {
    const fresh: CoverageSnapshot = { ...SNAP, asOf: '2026-06-23T09:00:00Z' }
    const f = fakeFetch({ trigger: fresh })
    const svc = await setup({ f })
    const saved = await svc.refresh()
    expect(saved.asOf).toBe('2026-06-23T09:00:00Z')
    // and it's now the latest the dashboard reads
    expect((await svc.viewFor(ADMIN))!.asOf).toBe('2026-06-23T09:00:00Z')
  })

  it('refresh fails loudly when no trigger is configured', async () => {
    const store = new InMemoryCoverageSnapshotStore()
    const svc = new CoverageService(
      store,
      new ConnectorAccess(new InMemoryConnectorCredentialStore()),
      {
        ...CONFIG,
        triggerUrl: '',
      },
    )
    // A 503 that names the missing setting, not a bare 500: the AI-Ops card shows the reason.
    const err = await svc.refresh().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ServiceUnavailableException)
    expect((err as Error).message).toMatch(/not configured.*COVERAGE_TRIGGER_URL/)
  })

  it('refresh answers 502 with the host status when the host batch fails', async () => {
    const f = (async () => ({ ok: false, status: 504 })) as unknown as typeof fetch
    const svc = await setup({ f })
    const err = await svc.refresh().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BadGatewayException)
    expect((err as Error).message).toMatch(/504/)
  })

  // L-0144: an unreachable host makes fetch throw, which used to escape as a bare 500.
  it('refresh answers 502 naming the cause when the trigger host is unreachable', async () => {
    const f = (async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:8088'), {
          code: 'ECONNREFUSED',
        }),
      })
    }) as unknown as typeof fetch
    const svc = await setup({ f })
    const err = await svc.refresh().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BadGatewayException)
    expect((err as Error).message).toBe(
      'coverage trigger unreachable: fetch failed (ECONNREFUSED: connect ECONNREFUSED 10.0.0.1:8088)',
    )
  })

  it('refresh answers 502 when the trigger host answers without JSON', async () => {
    const f = (async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON')
      },
    })) as unknown as typeof fetch
    const svc = await setup({ f })
    const err = await svc.refresh().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BadGatewayException)
    expect((err as Error).message).toMatch(/returned no JSON: Unexpected token/)
  })
})
