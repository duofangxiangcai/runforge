import { AuditStore } from '../audit/audit.store'
import { KbReadService } from './kb-read.service'
import type { SearchResult } from './kb-shape'

const SINCE = '2026-01-01T00:00:00.000Z'

function result(overrides: Partial<SearchResult> = {}): SearchResult {
  return { query: 'q', asOf: SINCE, indexVersion: 1, hits: [], reranked: false, ...overrides }
}

function service(search: SearchResult, audit?: AuditStore) {
  const fake = { search: async () => search }
  return new KbReadService({} as never, fake as never, {} as never, audit)
}

async function rows(audit: AuditStore, action: string) {
  return audit.queryDurable({ actions: [action], since: SINCE, limit: 10 })
}

describe('KbReadService.searchKb records what a search did not find', () => {
  it('records a search that returned nothing, with the query length and not its text', async () => {
    const audit = new AuditStore()

    await service(result(), audit).searchKb('where is the sepa mandate', 'jack')

    const found = await rows(audit, 'kb.search.empty')
    expect(found).toHaveLength(1)
    expect(found[0].actor).toBe('jack')
    expect(found[0].detail).toEqual({ queryLength: 25 })
    expect(JSON.stringify(found[0])).not.toContain('sepa mandate')
  })

  it('records a degraded empty search apart from an empty one', async () => {
    const audit = new AuditStore()

    await service(result({ degraded: { reason: 'index-empty' } }), audit).searchKb('abc', 'jack')

    expect(await rows(audit, 'kb.search.empty')).toEqual([])
    const found = await rows(audit, 'kb.search.degraded')
    expect(found).toHaveLength(1)
    expect(found[0].detail).toEqual({ queryLength: 3, reason: 'index-empty' })
  })

  it('records nothing when there are hits', async () => {
    const audit = new AuditStore()
    const hit = { via: { documentId: 'd', anchor: '' } } as never

    await service(result({ hits: [hit] }), audit).searchKb('abc', 'jack')

    expect(await rows(audit, 'kb.search.empty')).toEqual([])
  })

  it('still returns the result when the audit write throws', async () => {
    const audit = new AuditStore()
    jest.spyOn(audit, 'append').mockImplementation(() => {
      throw new Error('audit down')
    })
    const search = result()

    await expect(service(search, audit).searchKb('abc', 'jack')).resolves.toBe(search)
  })

  it('works without an audit store', async () => {
    const search = result()
    await expect(service(search).searchKb('abc', 'jack')).resolves.toBe(search)
  })

  // `multiQuerySearch` fans one question out into several variants, each its own `searchKb` call.
  // Recording per variant would count one unanswered question three to five times, so the fan-out
  // callers switch the per-call row off and record the merged result once.
  it('records nothing for a variant whose caller will record the question', async () => {
    const audit = new AuditStore()

    await service(result(), audit).searchKb('abc', 'jack', undefined, { record: false })

    expect(await rows(audit, 'kb.search.empty')).toEqual([])
  })

  it('records one row for a question when asked to, whatever its length', async () => {
    const audit = new AuditStore()

    service(result(), audit).recordNoHits('where is the sepa mandate', 'jack', result())

    const found = await rows(audit, 'kb.search.empty')
    expect(found).toHaveLength(1)
    expect(found[0].detail).toEqual({ queryLength: 25 })
  })
})
