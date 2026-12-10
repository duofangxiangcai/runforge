import { LeadTimeService } from './lead-time.service'
import type { MrCycleTimeConfig } from './mr-cycle-time.service'

const CONFIG: MrCycleTimeConfig = {
  gitlabBaseUrl: 'http://gl',
  group: 'g',
  adminToken: 't',
  sinceDays: 90,
  kw: 4,
}

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response

// Fake GitLab: the group merged-MR list, then per-MR commits keyed by iid.
function fakeFetch(mrs: unknown[], commitsByIid: Record<number, unknown[]>): typeof fetch {
  return (async (url: string) => {
    if (url.includes('/merge_requests?')) return ok(mrs)
    const m = /merge_requests\/(\d+)\/commits/.exec(url)
    if (m) return ok(commitsByIid[Number(m[1])] ?? [])
    return ok([])
  }) as unknown as typeof fetch
}

describe('LeadTimeService (KPI #11 first-commit→merge lead time)', () => {
  it('returns null when GitLab is not configured', async () => {
    const svc = new LeadTimeService({ ...CONFIG, adminToken: '' }, fakeFetch([], {}))
    expect(await svc.medianLeadDays()).toBeNull()
  })

  it('computes the median lead time (days) from each MR earliest commit → merge', async () => {
    const mrs = [
      { iid: 1, project_id: 9, merged_at: '2026-06-10T00:00:00Z' },
      { iid: 2, project_id: 9, merged_at: '2026-06-10T00:00:00Z' },
      { iid: 3, project_id: 9, merged_at: '2026-06-10T00:00:00Z' },
    ]
    const commits = {
      1: [{ authored_date: '2026-06-08T00:00:00Z' }], // 2d
      2: [{ authored_date: '2026-06-06T00:00:00Z' }, { authored_date: '2026-06-09T00:00:00Z' }], // earliest → 4d
      3: [{ authored_date: '2026-06-04T00:00:00Z' }], // 6d
    }
    const svc = new LeadTimeService(CONFIG, fakeFetch(mrs, commits))
    expect(await svc.medianLeadDays()).toBe(4) // median(2,4,6)
  })

  it('returns null when there are no merged MRs', async () => {
    const svc = new LeadTimeService(CONFIG, fakeFetch([], {}))
    expect(await svc.medianLeadDays()).toBeNull()
  })

  it('caches within the TTL', async () => {
    let calls = 0
    const f = (async (url: string) => {
      calls++
      if (url.includes('/merge_requests?'))
        return ok([{ iid: 1, project_id: 9, merged_at: '2026-06-10T00:00:00Z' }])
      return ok([{ authored_date: '2026-06-08T00:00:00Z' }])
    }) as unknown as typeof fetch
    const svc = new LeadTimeService(CONFIG, f)
    expect(await svc.medianLeadDays(1_000)).toBe(2)
    const after = calls
    expect(await svc.medianLeadDays(1_000 + 30_000)).toBe(2) // cached → no new calls
    expect(calls).toBe(after)
  })

  // E24: the config's getters follow the integration settings; a base-URL save must not be answered
  // from the old host's cache.
  it('reads again after the configuration changed, within the TTL', async () => {
    const urls: string[] = []
    const f = (async (url: string) => {
      urls.push(url)
      if (url.includes('/merge_requests?'))
        return ok([{ iid: 1, project_id: 9, merged_at: '2026-06-10T00:00:00Z' }])
      return ok([{ authored_date: '2026-06-08T00:00:00Z' }])
    }) as unknown as typeof fetch
    const config = { ...CONFIG }
    const svc = new LeadTimeService(config, f)
    await svc.medianLeadDays(1_000)
    config.gitlabBaseUrl = 'http://moved'
    await svc.medianLeadDays(1_000 + 30_000)
    expect(urls.some((u) => u.startsWith('http://moved/'))).toBe(true)
  })

  it('returns null when the GitLab read fails', async () => {
    const f = (async () => ({
      ok: false,
      status: 502,
      json: async () => ({}),
    })) as unknown as typeof fetch
    expect(await new LeadTimeService(CONFIG, f).medianLeadDays()).toBeNull()
  })
})
