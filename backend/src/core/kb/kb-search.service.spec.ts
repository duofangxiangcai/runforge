import { EMBEDDING_DIM, MockEmbedder } from './embedding'
import { InMemoryKbStore } from './in-memory-kb-store'
import { KbIngestor } from './kb-ingestor'
import { KbSearchService } from './kb-search.service'
import { KbVisibilityService } from './kb-visibility.service'
import { identityReranker } from './reranker'
import { iterate, MockSourceReader } from './source-reader'
import type { EmbedKind, Embedder } from './embedding'
import type { SearchHit } from './kb-shape'
import type { Reranker } from './reranker'

const at = '2026-06-08T00:00:00Z'

describe('KbSearchService', () => {
  const build = async (): Promise<{ store: InMemoryKbStore; search: KbSearchService }> => {
    const store = new InMemoryKbStore()
    await new KbIngestor(store, new MockSourceReader(), undefined, () => at).ingestAll()
    return { store, search: new KbSearchService(store, new KbVisibilityService()) }
  }

  it('reads the index version once for parallel variants and hands it to the store', async () => {
    const { store, search } = await build()
    const versionRead = jest.spyOn(store, 'indexVersion')
    const candidates = jest.spyOn(store, 'searchCandidates')
    await Promise.all(['alpha', 'beta', 'gamma'].map((q) => search.search(q, 'u')))
    expect(versionRead).toHaveBeenCalledTimes(1)
    const version = await store.indexVersion()
    expect(candidates.mock.calls.map((c) => (c as unknown[])[3])).toEqual([
      version,
      version,
      version,
    ])
  })

  it('serves hybrid hits with an "as of" and the producing index version', async () => {
    const { store, search } = await build()
    const result = await search.search('nightly billing run', 'wang')
    expect(result.asOf).toBe(at)
    expect(result.indexVersion).toBe(await store.indexVersion())
    expect(result.hits.length).toBeGreaterThan(0)
    expect(result.hits[0].via.url).toMatch(/^https:\/\//)
  })

  it('finds a German document from an English query (cross-lingual)', async () => {
    const { search } = await build()
    const hits = (await search.search('invoice billing', 'wang')).hits
    expect(hits.some((h) => h.source === 'confluence')).toBe(true)
  })

  it('memoises a repeated (query, version) and turns the cache over on re-ingest', async () => {
    const { store, search } = await build()
    // The load-bearing proof that the second call was actually served from the cache — not
    // recomputed to an equal-looking result — is that the real work underneath ran once. Object
    // identity used to stand in for this, but `{ ...cached, reranked: false }` (Task 4) makes a
    // cache hit return a fresh object on purpose, so identity can no longer be the signal.
    const asked = jest.spyOn(store, 'searchCandidates')
    const first = await search.search('sepa', 'wang')
    const second = await search.search('sepa', 'wang')
    expect(second).toEqual(first)
    expect(asked).toHaveBeenCalledTimes(1)
    expect(search.cacheSize).toBe(1)

    await new KbIngestor(
      store,
      {
        sources: () => ['confluence'],
        pull: () =>
          Promise.resolve({ mode: 'delta' as const, changes: iterate([]), commit: () => {} }),
      },
      undefined,
      () => at,
    ).ingestAll()
    await store.tombstone('confluence:billing/sepa-mandate', '2026-06-09T00:00:00Z')
    const third = await search.search('sepa', 'wang')
    expect(third).not.toBe(first)
    expect(third.indexVersion).toBe(await store.indexVersion())
  })

  it('misses the cache after a grant change at the same indexVersion (revocation takes effect)', async () => {
    const store = new InMemoryKbStore()
    await new KbIngestor(store, new MockSourceReader(), undefined, () => at).ingestAll()
    const visibility = new KbVisibilityService(['confluence'])
    const sepa = new Set(['confluence:billing/sepa-mandate'])
    visibility.applyGrants('confluence', new Map([['alice', sepa]]))
    const svc = new KbSearchService(store, visibility, new MockEmbedder())
    expect((await svc.search('sepa', 'alice', 5)).hits.some((h) => h.source === 'confluence')).toBe(
      true,
    )
    visibility.applyGrants('confluence', new Map([['alice', new Set<string>()]]))
    expect((await svc.search('sepa', 'alice', 5)).hits.some((h) => h.source === 'confluence')).toBe(
      false,
    )
  })

  it('returns an empty hit list for a blank query', async () => {
    const { search } = await build()
    expect((await search.search('   ', 'wang')).hits).toEqual([])
  })

  // The rerank seam (design 2026-08-04 §Task 4 / G3a). Off unless a Reranker is injected: no reranker
  // means the candidate pool is fetched at `limit`, exactly as before this seam existed.
  describe('rerank wiring', () => {
    const seededStore = async (): Promise<InMemoryKbStore> => {
      const store = new InMemoryKbStore()
      await new KbIngestor(store, new MockSourceReader(), undefined, () => at).ingestAll()
      return store
    }

    it('over-fetches the pool, reranks, and cuts to limit', async () => {
      const store = await seededStore()
      const asked = jest.spyOn(store, 'searchCandidates')
      const svc = new KbSearchService(
        store,
        new KbVisibilityService(),
        new MockEmbedder(),
        identityReranker,
        7,
      )
      const result = await svc.search('sepa', 'alice', 2)
      expect(asked.mock.calls[0][2]).toBe(7) // the pool, not the limit
      expect(asked.mock.calls[0][0].limit).toBe(7) // and the mirror inside the query agrees
      expect(result.hits.length).toBeLessThanOrEqual(2)
    })

    it('without a reranker, behaves exactly as before (no over-fetch)', async () => {
      const store = await seededStore()
      const asked = jest.spyOn(store, 'searchCandidates')
      const svc = new KbSearchService(store, new KbVisibilityService(), new MockEmbedder())
      await svc.search('sepa', 'alice', 2)
      expect(asked.mock.calls[0][2]).toBe(2)
      expect(asked.mock.calls[0][0].limit).toBe(2)
    })

    it('serves the same hits a plain search would when the reranker is the identity', async () => {
      const store = await seededStore()
      const plain = new KbSearchService(store, new KbVisibilityService(), new MockEmbedder())
      const reranked = new KbSearchService(
        store,
        new KbVisibilityService(),
        new MockEmbedder(),
        identityReranker,
        30,
      )
      // Identity rerank over a deeper pool still cuts back to the same top-`limit` RRF order.
      expect((await reranked.search('sepa', 'wang', 3)).hits).toEqual(
        (await plain.search('sepa', 'wang', 3)).hits,
      )
    })

    it('never widens the pool below the caller limit', async () => {
      const store = await seededStore()
      const asked = jest.spyOn(store, 'searchCandidates')
      const svc = new KbSearchService(
        store,
        new KbVisibilityService(),
        new MockEmbedder(),
        identityReranker,
        2,
      )
      await svc.search('sepa', 'alice', 9)
      expect(asked.mock.calls[0][2]).toBe(9)
    })

    it('does not call the reranker at all for a blank query', async () => {
      const store = await seededStore()
      const reranker = { rerank: jest.fn() }
      const svc = new KbSearchService(
        store,
        new KbVisibilityService(),
        new MockEmbedder(),
        reranker,
      )
      expect((await svc.search('  ', 'alice')).hits).toEqual([])
      expect(reranker.rerank).not.toHaveBeenCalled()
    })
  })

  // design 2026-08-04 §6.1 / §11 — the most severe failure mode in the whole design: an unattended
  // harness that cannot tell "the KB doesn't say" from "the KB couldn't be reached" keeps editing code
  // with the confidence of having checked. Absence of `degraded` must therefore mean *trustworthy*.
  describe('degraded reporting', () => {
    const seeded = async (): Promise<InMemoryKbStore> => {
      const store = new InMemoryKbStore()
      await new KbIngestor(store, new MockSourceReader(), undefined, () => at).ingestAll()
      return store
    }

    // What a real TeiEmbedder outage looks like: a *dimension-matched* zero vector (so nothing
    // downstream NaNs) plus the degraded signal. The brief's 1024-wide vector would not match this
    // store's 64-dim corpus and would poison cosineSimilarity instead of exercising the signal.
    const brokenEmbedder = (degraded = true): Embedder => ({
      dimension: EMBEDDING_DIM,
      embed: async (_text: string, _kind: EmbedKind) => new Array(EMBEDDING_DIM).fill(0),
      lastEmbedDegraded: () => degraded,
    })

    // A reranker that behaves (identity order) but reports its own internal degradation — exactly
    // TeiReranker after a /rerank timeout: the hits look normal, they are simply unimproved.
    const quietlyDegradedReranker: Reranker = {
      rerank: (_q, hits, topK) => Promise.resolve(hits.slice(0, Math.max(0, topK))),
      lastRerankDegraded: () => true,
    }

    // A reranker that violates the contract by inventing a hit. rerankCandidates throws on this
    // rather than passing the full-text temporary hit through (Task 4); the service must absorb it.
    const foreign: SearchHit = {
      title: 'not from this search',
      source: 'gitlab',
      score: 99,
      citation: 'gitlab://ghost#anchor',
      snippet: 'x',
      via: { source: 'gitlab', documentId: 'ghost', anchor: 'anchor', url: 'https://x' },
    }
    const rogueReranker: Reranker = { rerank: () => Promise.resolve([foreign]) }

    it('flags embedder-unavailable instead of quietly returning lexical-only results', async () => {
      const svc = new KbSearchService(await seeded(), new KbVisibilityService(), brokenEmbedder())
      expect((await svc.search('sepa', 'alice', 5)).degraded).toEqual({
        reason: 'embedder-unavailable',
      })
    })

    it('says nothing when everything is healthy — absence of the field means "trustworthy"', async () => {
      const svc = new KbSearchService(await seeded(), new KbVisibilityService(), new MockEmbedder())
      expect((await svc.search('sepa', 'alice', 5)).degraded).toBeUndefined()
    })

    it('leaves the field absent for an embedder that reports itself healthy', async () => {
      const svc = new KbSearchService(
        await seeded(),
        new KbVisibilityService(),
        brokenEmbedder(false),
      )
      expect((await svc.search('sepa', 'alice', 5)).degraded).toBeUndefined()
    })

    it('an empty index is degraded, not an honest "not written down"', async () => {
      const svc = new KbSearchService(new InMemoryKbStore(), new KbVisibilityService())
      const result = await svc.search('sepa', 'alice', 5)
      expect(result.hits).toEqual([])
      expect(result.degraded).toEqual({ reason: 'index-empty' })
    })

    // The judgement is indexVersion === 0 (never once ingested), NOT hits.length === 0 — otherwise a
    // question the index genuinely has no answer to would be misreported as an outage.
    it('does not call a populated index degraded just because a query found nothing', async () => {
      const svc = new KbSearchService(await seeded(), new KbVisibilityService(), new MockEmbedder())
      const result = await svc.search('zzzznothingmatchesthis', 'alice', 5)
      expect(result.hits).toEqual([])
      expect(result.degraded).toBeUndefined()
    })

    it('reports reranker-unavailable when the reranker degraded inside its own transport', async () => {
      const svc = new KbSearchService(
        await seeded(),
        new KbVisibilityService(),
        new MockEmbedder(),
        quietlyDegradedReranker,
        30,
      )
      const result = await svc.search('sepa', 'alice', 3)
      expect(result.hits.length).toBeGreaterThan(0)
      expect(result.degraded).toEqual({ reason: 'reranker-unavailable' })
    })

    it('reports reranker-unavailable — and the un-reranked hits — when rerank breaks its contract', async () => {
      const store = await seeded()
      const svc = new KbSearchService(
        store,
        new KbVisibilityService(),
        new MockEmbedder(),
        rogueReranker,
        30,
      )
      const plain = new KbSearchService(store, new KbVisibilityService(), new MockEmbedder())

      const result = await svc.search('sepa', 'alice', 3)

      expect(result.degraded).toEqual({ reason: 'reranker-unavailable' })
      // The invented hit must not reach the caller, and neither may the full-text temporary hit
      // rerankCandidates builds for scoring — the fallback is the plain RRF order, snippets and all.
      expect(result.hits.map((h) => h.citation)).not.toContain(foreign.citation)
      expect(result.hits).toEqual((await plain.search('sepa', 'alice', 3)).hits)
    })

    it('never reports a reranker that was never asked to do anything', async () => {
      const svc = new KbSearchService(
        await seeded(),
        new KbVisibilityService(),
        new MockEmbedder(),
        quietlyDegradedReranker,
        30,
      )
      // Blank query → no candidates → rerankCandidates short-circuits without touching the reranker,
      // so a stale flag from an earlier call must not be attributed to this search.
      expect((await svc.search('   ', 'alice', 3)).degraded).toBeUndefined()
    })

    // ── precedence: `degraded` carries ONE reason, so concurrent faults must resolve deterministically.
    it('prefers embedder-unavailable over reranker-unavailable (one dead TEI host, both endpoints)', async () => {
      const svc = new KbSearchService(
        await seeded(),
        new KbVisibilityService(),
        brokenEmbedder(),
        quietlyDegradedReranker,
        30,
      )
      expect((await svc.search('sepa', 'alice', 3)).degraded).toEqual({
        reason: 'embedder-unavailable',
      })
    })

    it('prefers embedder-unavailable over index-empty (a dead embedder is why ingest wrote nothing)', async () => {
      const svc = new KbSearchService(
        new InMemoryKbStore(),
        new KbVisibilityService(),
        brokenEmbedder(),
      )
      expect((await svc.search('sepa', 'alice', 3)).degraded).toEqual({
        reason: 'embedder-unavailable',
      })
    })

    it('prefers index-empty over reranker-unavailable', async () => {
      const store = await seeded()
      // A populated corpus whose version counter reads 0 — pgvector's shape when kb_meta lost its row
      // while kb_chunk still holds data. Contrived, but it is the only way both signals are live at
      // once (a genuinely empty index yields no candidates, so the reranker is never consulted).
      jest.spyOn(store, 'indexVersion').mockResolvedValue(0)
      const svc = new KbSearchService(
        store,
        new KbVisibilityService(),
        new MockEmbedder(),
        quietlyDegradedReranker,
        30,
      )
      expect((await svc.search('sepa', 'alice', 3)).degraded).toEqual({ reason: 'index-empty' })
      jest.restoreAllMocks()
    })

    // The embedder twin of "never reports a reranker that was never asked to do anything". Without
    // the `q ?` guard on kb-search.service.ts's embedderDegraded read, a blank query that never calls
    // embed() inherits whatever the last real embed left on the flag.
    it('never reports an embedder that was never asked to do anything', async () => {
      const stale = brokenEmbedder(true)
      const svc = new KbSearchService(await seeded(), new KbVisibilityService(), stale)
      // A blank query short-circuits before embed(), so a flag standing at `true` from an earlier
      // call describes that call, not this one.
      expect((await svc.search('   ', 'alice', 3)).degraded).toBeUndefined()
    })

    // ── the wiped corpus: `index-empty`'s second shape. A `full` pull whose upstream returned a
    // successful but EMPTY listing tombstones everything the reader owns and BUMPS indexVersion, so
    // the old `version === 0` test could never see it — the whole KB is gone and the search reports
    // its silence as trustworthy. The strongest form of the §6.1 failure this signal exists for.
    it('reports index-empty after a full pull wipes the corpus, even though the version went up', async () => {
      const store = await seeded()
      const versionBefore = await store.indexVersion()
      expect((await store.liveDocuments()).length).toBeGreaterThan(0)

      // Exactly the production shape: the same reader's sources, a successful `full` pull, no entries.
      //
      // The ingest-side guard (human ruling 2026-08-04) now REFUSES this pull unless the sources are
      // explicitly allowed — which is why the allowlist is passed here. That guard is upstream of this
      // signal and does not replace it: a corpus can still reach zero live documents through an
      // authorised emptying like this one, through a listing that explicitly deletes everything, or
      // through anything that ingested before the guard existed. Whatever emptied it, a search over an
      // empty corpus must still refuse to call its silence trustworthy.
      await new KbIngestor(
        store,
        {
          sources: () => new MockSourceReader().sources(),
          pull: () =>
            Promise.resolve({ mode: 'full' as const, changes: iterate([]), commit: () => {} }),
        },
        undefined,
        () => at,
        undefined,
        new MockSourceReader().sources(),
      ).ingestAll()

      expect(await store.liveDocumentCount()).toBe(0)
      expect(await store.indexVersion()).toBeGreaterThan(versionBefore)

      const svc = new KbSearchService(store, new KbVisibilityService(), new MockEmbedder())
      const result = await svc.search('sepa', 'alice', 5)
      expect(result.hits).toEqual([])
      expect(result.degraded).toEqual({ reason: 'index-empty' })
    })

    // The cost gate must not become the predicate: a populated corpus with zero hits stays silent
    // (pinned above too), and the store must not be asked to count when the hits already prove it.
    it('does not count live documents when the search already returned hits', async () => {
      const store = await seeded()
      const counted = jest.spyOn(store, 'liveDocumentCount')
      const svc = new KbSearchService(store, new KbVisibilityService(), new MockEmbedder())
      expect((await svc.search('sepa', 'alice', 5)).hits.length).toBeGreaterThan(0)
      expect(counted).not.toHaveBeenCalled()
      jest.restoreAllMocks()
    })

    // ── grants-unavailable (human ruling 2026-08-04): a governed source whose ACL was never computed
    // hides its whole corpus behind a fail-closed DEFAULT. The trigger is the missing snapshot, not
    // "candidates before the filter and zero after" — that predicate cannot tell an outage from an
    // honest denial, and reporting a denial as degraded trains the caller to ignore the field.
    it('reports grants-unavailable while a governed source has no grant snapshot at all', async () => {
      const svc = new KbSearchService(
        await seeded(),
        new KbVisibilityService(['confluence']),
        new MockEmbedder(),
      )
      expect((await svc.search('sepa', 'alice', 5)).degraded).toEqual({
        reason: 'grants-unavailable',
      })
    })

    it('goes quiet once the snapshot lands — even when it grants this user nothing', async () => {
      const store = await seeded()
      const ungoverned = new KbSearchService(store, new KbVisibilityService(), new MockEmbedder())
      // Guard against a vacuous assertion below: alice DOES get confluence hits when nothing is governed.
      expect(
        (await ungoverned.search('sepa', 'alice', 5)).hits.some((h) => h.source === 'confluence'),
      ).toBe(true)

      const visibility = new KbVisibilityService(['confluence'])
      visibility.applyGrants(
        'confluence',
        new Map([['bob', new Set(['confluence:billing/sepa-mandate'])]]),
      )
      const svc = new KbSearchService(store, visibility, new MockEmbedder())
      const result = await svc.search('sepa', 'alice', 5)
      // alice is denied every confluence document by a snapshot that exists. That is the source's own
      // answer, so the result is trustworthy — hits from it are simply absent.
      expect(result.hits.some((h) => h.source === 'confluence')).toBe(false)
      expect(result.degraded).toBeUndefined()
    })

    it('reports it when ANY governed source is missing its snapshot, not only when all are', async () => {
      // The real multi-source shape: one reader's ACL refresh landed, another's never ran. The one
      // that never ran is hiding its whole corpus, so the result is untrustworthy either way.
      const visibility = new KbVisibilityService(['confluence', 'erpnext'])
      visibility.applyGrants(
        'confluence',
        new Map([['alice', new Set(['confluence:billing/sepa-mandate'])]]),
      )
      const svc = new KbSearchService(await seeded(), visibility, new MockEmbedder())
      expect((await svc.search('sepa', 'alice', 5)).degraded).toEqual({
        reason: 'grants-unavailable',
      })
    })

    it('says nothing about grants when no source is governed at all', async () => {
      const svc = new KbSearchService(await seeded(), new KbVisibilityService(), new MockEmbedder())
      expect((await svc.search('sepa', 'alice', 5)).degraded).toBeUndefined()
    })

    it('reports grants-unavailable even when the query found plenty from ungoverned sources', async () => {
      // The signal is a property of the SOURCE, not of hits.length — a healthy-looking result set is
      // exactly when a silently-missing governed source is most dangerous.
      const svc = new KbSearchService(
        await seeded(),
        new KbVisibilityService(['erpnext']),
        new MockEmbedder(),
      )
      const result = await svc.search('sepa', 'alice', 5)
      expect(result.hits.length).toBeGreaterThan(0)
      expect(result.degraded).toEqual({ reason: 'grants-unavailable' })
    })

    it('prefers embedder-unavailable over grants-unavailable', async () => {
      const svc = new KbSearchService(
        await seeded(),
        new KbVisibilityService(['confluence']),
        brokenEmbedder(),
      )
      expect((await svc.search('sepa', 'alice', 3)).degraded).toEqual({
        reason: 'embedder-unavailable',
      })
    })

    it('prefers index-empty over grants-unavailable (filtering nothing is not the problem)', async () => {
      const svc = new KbSearchService(
        new InMemoryKbStore(),
        new KbVisibilityService(['confluence']),
        new MockEmbedder(),
      )
      expect((await svc.search('sepa', 'alice', 3)).degraded).toEqual({ reason: 'index-empty' })
    })

    it('prefers grants-unavailable over reranker-unavailable', async () => {
      const svc = new KbSearchService(
        await seeded(),
        new KbVisibilityService(['erpnext']),
        new MockEmbedder(),
        quietlyDegradedReranker,
        30,
      )
      expect((await svc.search('sepa', 'alice', 3)).degraded).toEqual({
        reason: 'grants-unavailable',
      })
    })

    it('does not cache a degraded result as if it were good', async () => {
      let broken = true
      const flaky: Embedder = {
        dimension: EMBEDDING_DIM,
        embed: async () => new Array(EMBEDDING_DIM).fill(0),
        lastEmbedDegraded: () => broken,
      }
      const svc = new KbSearchService(await seeded(), new KbVisibilityService(), flaky)
      expect((await svc.search('sepa', 'alice', 5)).degraded).toBeDefined()
      expect(svc.cacheSize).toBe(0)
      broken = false
      // One TEI hiccup must not pin "untrustworthy" onto this (query, version) until the next ingest.
      expect((await svc.search('sepa', 'alice', 5)).degraded).toBeUndefined()
      expect(svc.cacheSize).toBe(1)
    })
  })

  // ── Per-user isolation (spec §3 "cache isolated per user"). TWO independent mechanisms have to
  // hold for a governed source's hits never to cross users, and neither was observed before these
  // tests:
  //   1. the VisibilityFilter handed to the store is built from *this* request's username, and
  //   2. the username is part of the cache key.
  // Both are asserted against a service whose visibility actually FILTERS. The shipped wiring passes
  // `governedSources: []`, where `isVisible()` is constantly true — an ACL assertion written against
  // that wiring passes for the wrong reason no matter what the filter does, so every test here
  // governs a source and pins the denied half as well as the granted half.
  describe('per-user isolation', () => {
    const ingested = async (): Promise<InMemoryKbStore> => {
      const store = new InMemoryKbStore()
      await new KbIngestor(store, new MockSourceReader(), undefined, () => at).ingestAll()
      return store
    }

    // A snapshot that exists (so nothing is `grants-unavailable`, and results are cacheable) and
    // grants the one confluence document to bob only.
    const bobOnly = (): KbVisibilityService => {
      const visibility = new KbVisibilityService(['confluence'])
      visibility.applyGrants(
        'confluence',
        new Map([['bob', new Set(['confluence:billing/sepa-mandate'])]]),
      )
      return visibility
    }

    it('builds the store filter from THIS username, not from a constant', async () => {
      const svc = new KbSearchService(await ingested(), bobOnly(), new MockEmbedder())
      // Granted: bob sees the governed document. This half is what a constant `''` (or any other
      // fixed argument) breaks — nobody is granted under it, so bob's confluence hits disappear.
      expect((await svc.search('sepa', 'bob', 5)).hits.some((h) => h.source === 'confluence')).toBe(
        true,
      )
      // Denied: alice does not. This half is the anti-vacuity guard — without it the assertion above
      // would also pass on a filter that lets everything through.
      expect(
        (await svc.search('sepa', 'alice', 5)).hits.some((h) => h.source === 'confluence'),
      ).toBe(false)
    })

    it('never serves A’s hits to B at the same index version', async () => {
      const svc = new KbSearchService(await ingested(), bobOnly(), new MockEmbedder())
      // bob warms the cache for this (version, limit, query) …
      const forBob = await svc.search('sepa', 'bob', 5)
      expect(forBob.hits.some((h) => h.source === 'confluence')).toBe(true)
      // … and alice, asking the identical question, must not be handed it.
      const forAlice = await svc.search('sepa', 'alice', 5)
      expect(forAlice).not.toBe(forBob)
      expect(forAlice.hits.some((h) => h.source === 'confluence')).toBe(false)
      expect(svc.cacheSize).toBe(2)
    })

    it('keys the cache on `limit` too — a wider ask is not answered from a narrower entry', async () => {
      const svc = new KbSearchService(
        await ingested(),
        new KbVisibilityService(),
        new MockEmbedder(),
      )
      const narrow = await svc.search('sepa', 'wang', 1)
      expect(narrow.hits).toHaveLength(1)
      const wide = await svc.search('sepa', 'wang', 5)
      // Truncated to the first ask's `limit` if `limit` is missing from the key — the caller asked for
      // more and silently got fewer, with an `indexVersion` saying the answer is current.
      expect(wide.hits.length).toBeGreaterThan(1)
      expect(svc.cacheSize).toBe(2)
    })
  })

  // ── The cache is bounded. `q` reaches this key straight off the unauthenticated /api/mcp and is
  // free text, so nothing upstream can cap the number of distinct keys; without a bound here the Map
  // is a memory-exhaustion primitive that needs no credentials.
  describe('cache bound', () => {
    const ingested = async (): Promise<InMemoryKbStore> => {
      const store = new InMemoryKbStore()
      await new KbIngestor(store, new MockSourceReader(), undefined, () => at).ingestAll()
      return store
    }

    it('caps distinct entries and evicts oldest-first, keeping the newest', async () => {
      const store = await ingested()
      const asked = jest.spyOn(store, 'searchCandidates')
      const svc = new KbSearchService(store, new KbVisibilityService(), new MockEmbedder())
      const firstEver = await svc.search('sepa q0', 'wang', 5)
      for (let i = 1; i < 560; i++) {
        await svc.search(`sepa q${i}`, 'wang', 5)
      }
      // Exactly the cap, not merely "small": an implementation that empties the whole map on overflow
      // would sit at 60 here, and that discards live entries a flood never touched.
      expect(svc.cacheSize).toBe(500)
      asked.mockClear()
      // Newest kept … proven by the real work running zero more times for either read below, not by
      // object identity: `{ ...cached, reranked: false }` (Task 4) makes a cache hit return a fresh
      // object on purpose, so an unrelated recompute that happens to look the same would also pass
      // `toEqual` — the call count is what a "never cached, just recomputed" implementation fails.
      const newest = await svc.search('sepa q559', 'wang', 5)
      expect(await svc.search('sepa q559', 'wang', 5)).toEqual(newest)
      expect(asked).not.toHaveBeenCalled()
      // … oldest gone: the very first entry had to be recomputed, so it is a different object.
      expect(await svc.search('sepa q0', 'wang', 5)).not.toBe(firstEver)
    }, 60_000)

    it('drops the whole previous generation when the index version moves', async () => {
      const store = await ingested()
      const svc = new KbSearchService(store, new KbVisibilityService(), new MockEmbedder())
      await svc.search('sepa', 'wang', 5)
      await svc.search('billing', 'wang', 5)
      expect(svc.cacheSize).toBe(2)

      await store.tombstone('confluence:billing/sepa-mandate', '2026-06-09T00:00:00Z')
      await svc.search('sepa', 'wang', 5)
      // 1, not 3: the two entries keyed to the old version can never be read again, so they are not
      // left occupying the cap until a flood grinds them out.
      expect(svc.cacheSize).toBe(1)
    })
  })

  describe('reranked (UC-HARN-11)', () => {
    let store: InMemoryKbStore

    beforeEach(async () => {
      store = new InMemoryKbStore()
      await new KbIngestor(store, new MockSourceReader(), undefined, () => at).ingestAll()
    })

    // The two differ in exactly one argument: whether a reranker is injected.
    const serviceWithReranker = (): KbSearchService =>
      new KbSearchService(store, new KbVisibilityService(), new MockEmbedder(), identityReranker)

    const serviceWithoutReranker = (): KbSearchService =>
      new KbSearchService(store, new KbVisibilityService(), new MockEmbedder())

    // The budget charges what costs. A search that reached the reranker spent a rerank call, and
    // that is the unit the attempt's budget counts.
    it('reports reranked when the reranker was consulted', async () => {
      const service = serviceWithReranker()
      const result = await service.search('sepa', 'wang')
      expect(result.reranked).toBe(true)
    })

    // The second identical search runs nothing at all — it is served from the cache. Charging it
    // would put an entry in the ledger for something that cost nothing.
    it('reports not reranked on a cache hit', async () => {
      const service = serviceWithReranker()
      await service.search('sepa', 'wang')
      const second = await service.search('sepa', 'wang')
      expect(second.reranked).toBe(false)
    })

    it('reports not reranked when no reranker is configured', async () => {
      const service = serviceWithoutReranker()
      const result = await service.search('sepa', 'wang')
      expect(result.reranked).toBe(false)
    })
  })
})
