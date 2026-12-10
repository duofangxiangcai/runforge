import { AuditStore } from '../../audit/audit.store'
import type { KbOwners } from '../kb-owners'
import type { NotificationEvent, NotificationPort } from '../../../notification/notification.port'
import type { CorpusPage } from '../write/write-shapes'
import {
  FreshnessScanService,
  FRESHNESS_ACTION,
  digestOf,
  summaryOf,
} from './freshness-scan.service'
import type { FreshnessReport } from './freshness-scan'
import type { GitProbe } from './git-probe'

const SINCE = '2026-01-01T00:00:00.000Z'
const ROOT = '/srv/code/sampleapp-core'

const owners = (kbOwner: string): KbOwners => ({
  version: 1,
  layers: {
    L1: { owner: 'unassigned' },
    L2: { owner: 'unassigned' },
    L3: { owner: 'unassigned' },
    machinery: { owner: 'unassigned' },
    L5: { owner: 'unassigned' },
  },
  wikis: [{ wiki: 'general-wiki', kbOwner, products: [] }],
})

const page: CorpusPage = {
  wiki: 'general-wiki',
  path: 'a.md',
  layer: 'L5',
  content: "---\ncode-paths: ['sampleapp-core:src/**']\n---\n# a\n",
}

function harness(kbOwner: string, probe: Partial<GitProbe> = {}) {
  const published: NotificationEvent[] = []
  const notifications: NotificationPort = {
    publish: async (event) => {
      published.push(event)
    },
  }
  const audit = new AuditStore()
  const service = new FreshnessScanService({
    owners: owners(kbOwner),
    corpus: { pages: async () => [page], page: async () => page },
    lastEdited: async () => '2026-02-01T00:00:00Z',
    roots: [ROOT],
    probe: {
      filesMatching: async () => ['src/a.ts'],
      commitsSince: async () => 2,
      ...probe,
    },
    notifications,
    audit,
    now: () => new Date('2026-10-12T00:00:00Z'),
  })
  return { service, published, audit }
}

const rows = (audit: AuditStore) =>
  audit.queryDurable({ actions: [FRESHNESS_ACTION], since: SINCE, limit: 10 })

describe('FreshnessScanService', () => {
  it('sends the candidate list to the knowledge-base owner, as a principal', async () => {
    const { service, published } = harness('anna')

    await service.run()

    expect(published).toHaveLength(1)
    expect(published[0]).toMatchObject({
      kind: 'kb.freshness',
      audience: { kind: 'principal', principal: 'user:anna' },
      severity: 'warning',
    })
    expect(published[0].subject.summary).toContain('general-wiki/a.md')
    expect(published[0].subject.summary).toContain('sampleapp-core:src/**')
  })

  it('records the run, with the number of pages it examined, in the audit trail', async () => {
    const { service, audit } = harness('anna')

    await service.run()

    const [row] = await rows(audit)
    expect(row.actor).toBe('kb-freshness-bot')
    expect(row.target).toBe('general-wiki')
    expect(row.outcome).toBe('ok')
    expect(row.detail).toMatchObject({
      pagesExamined: 1,
      withoutRecord: 0,
      drift: 1,
      dangling: 0,
      unresolved: 0,
      delivery: 'sent',
    })
  })

  // An unowned wiki is the state of every deployment today (`kb-owners.json`). The scan still runs
  // and still says what it found, in the one place that exists; it just has nobody to tell.
  it('sends nothing when the owner is unassigned, and says so with the counts', async () => {
    const { service, published, audit } = harness('unassigned')

    await service.run()

    expect(published).toEqual([])
    const [row] = await rows(audit)
    expect(row.detail).toMatchObject({ delivery: 'no-addressee', drift: 1, pagesExamined: 1 })
  })

  it('sends nothing, and says what it examined, when there is nothing to report', async () => {
    const { service, published, audit } = harness('anna', { commitsSince: async () => 0 })

    await service.run()

    expect(published).toEqual([])
    const [row] = await rows(audit)
    expect(row.detail).toMatchObject({ delivery: 'nothing-to-report', pagesExamined: 1, drift: 0 })
  })

  it('does not notify again for the same findings, and does for a changed set', async () => {
    const same = harness('anna')
    await same.service.run()
    await same.service.run()
    // Absorbing an equal key is the notification outbox's property (`on conflict (dedupe_key) do
    // nothing`); the service's part is to send the same key.
    expect(same.published[0].dedupeKey).toBe(same.published[1].dedupeKey)

    const changed = harness('anna')
    await changed.service.run()
    const second = new FreshnessScanService({
      owners: owners('anna'),
      corpus: { pages: async () => [page], page: async () => page },
      lastEdited: async () => '2026-02-01T00:00:00Z',
      roots: [ROOT],
      probe: { filesMatching: async () => [], commitsSince: async () => 0 },
      notifications: { publish: async (e) => void changed.published.push(e) },
      audit: changed.audit,
    })
    await second.run()
    expect(changed.published[1].dedupeKey).not.toBe(changed.published[0].dedupeKey)
  })

  it('keeps going and records an error row when a wiki cannot be scanned', async () => {
    const audit = new AuditStore()
    const published: NotificationEvent[] = []
    const twoWikis = owners('anna')
    twoWikis.wikis.push({ wiki: 'other-wiki', kbOwner: 'anna', products: [] })
    const service = new FreshnessScanService({
      owners: twoWikis,
      corpus: {
        pages: async ([wiki]) => {
          if (wiki === 'general-wiki') throw new Error('store down')
          return [{ ...page, wiki }]
        },
        page: async () => undefined,
      },
      lastEdited: async () => '2026-02-01T00:00:00Z',
      roots: [ROOT],
      probe: { filesMatching: async () => ['x'], commitsSince: async () => 1 },
      notifications: { publish: async (e) => void published.push(e) },
      audit,
    })

    await expect(service.run()).resolves.toHaveLength(1)

    const byTarget = Object.fromEntries((await rows(audit)).map((r) => [r.target, r]))
    expect(byTarget['general-wiki'].outcome).toBe('error')
    expect(byTarget['general-wiki'].detail).toMatchObject({ message: 'store down' })
    expect(byTarget['other-wiki'].outcome).toBe('ok')
    expect(published).toHaveLength(1)
  })

  it('says no-pages, not nothing-to-report, when the wiki name matches no page', async () => {
    const audit = new AuditStore()
    const published: NotificationEvent[] = []
    const service = new FreshnessScanService({
      owners: owners('anna'),
      corpus: { pages: async () => [], page: async () => undefined },
      lastEdited: async () => undefined,
      roots: [ROOT],
      probe: { filesMatching: async () => [], commitsSince: async () => 0 },
      notifications: { publish: async (e) => void published.push(e) },
      audit,
    })

    await service.run()

    expect(published).toEqual([])
    const [row] = await rows(audit)
    expect(row.outcome).toBe('ok')
    expect(row.detail).toMatchObject({ delivery: 'no-pages', pagesExamined: 0 })
  })

  it('notifies about references it could not check, and dedupes the same set', async () => {
    const { service, published, audit } = harness('anna', {
      filesMatching: async () => {
        throw new Error('boom')
      },
    })

    await service.run()
    await service.run()

    expect(published).toHaveLength(2)
    expect(published[0].dedupeKey).toBe(published[1].dedupeKey)
    expect(published[0].subject.title).toBe(
      'Knowledge freshness: general-wiki — 0 drift, 0 dangling, 1 unchecked',
    )
    expect(published[0].subject.summary).toContain('could not be checked: general-wiki/a.md')
    expect(published[0].subject.summary).toContain('git failed: boom')
    const [row] = await rows(audit)
    expect(row.detail).toMatchObject({
      delivery: 'sent',
      unresolved: 1,
      editedAtBasis: 'index-first-seen',
    })
  })

  it('records delivery as failed, and does not throw, when publishing fails', async () => {
    const audit = new AuditStore()
    const service = new FreshnessScanService({
      owners: owners('anna'),
      corpus: { pages: async () => [page], page: async () => page },
      lastEdited: async () => '2026-02-01T00:00:00Z',
      roots: [ROOT],
      probe: { filesMatching: async () => ['x'], commitsSince: async () => 1 },
      notifications: {
        publish: async () => {
          throw new Error('outbox down')
        },
      },
      audit,
    })

    await expect(service.run()).resolves.toHaveLength(1)
    const [row] = await rows(audit)
    expect(row.detail).toMatchObject({ delivery: 'failed' })
  })
})

describe('summaryOf and digestOf', () => {
  const base: FreshnessReport = {
    wiki: 'w',
    ranAt: '2026-10-12T00:00:00.000Z',
    pagesExamined: 30,
    withoutRecord: 0,
    drift: [],
    dangling: [],
    unresolved: [],
  }

  it('lists at most ten findings and says how many more there are', () => {
    const drift = Array.from({ length: 13 }, (_, i) => ({
      page: `w/p${i}.md`,
      repo: 'r',
      glob: 'src/**',
      commits: 1,
    }))

    const summary = summaryOf({ ...base, drift })

    expect(summary).toContain('w/p9.md')
    expect(summary).not.toContain('w/p10.md')
    expect(summary).toContain('3 more')
  })

  it('does not change with the run time, and does change with the findings', () => {
    const one = { ...base, drift: [{ page: 'w/a.md', repo: 'r', glob: 'g', commits: 1 }] }

    expect(digestOf({ ...one, ranAt: 'later' })).toBe(digestOf(one))
    expect(digestOf({ ...one, drift: [] })).not.toBe(digestOf(one))
  })

  it('changes with what is unchecked', () => {
    const u = { page: 'w/a.md', repo: 'r', glob: 'g', reason: 'x' }

    expect(digestOf({ ...base, unresolved: [u] })).not.toBe(digestOf(base))
    expect(digestOf({ ...base, unresolved: [{ ...u, reason: 'y' }] })).toBe(
      digestOf({ ...base, unresolved: [u] }),
    )
  })

  it('does not change when the same page gains commits, which is not a new finding', () => {
    const a = { ...base, drift: [{ page: 'w/a.md', repo: 'r', glob: 'g', commits: 1 }] }
    const b = { ...base, drift: [{ page: 'w/a.md', repo: 'r', glob: 'g', commits: 7 }] }

    expect(digestOf(a)).toBe(digestOf(b))
  })
})
