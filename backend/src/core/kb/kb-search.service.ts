import { Logger } from '@nestjs/common'
import { Embedder, MockEmbedder, tokenize } from './embedding'
import { worstDegraded } from './kb-shape'
import { rerankCandidates } from './reranker'
import type { DegradedReason, SearchHit, SearchResult } from './kb-shape'
import type { KbStore, ScoredCandidate, VisibilityFilter } from './kb-store'
import type { KbVisibilityService } from './kb-visibility.service'
import type { Reranker } from './reranker'

const DEFAULT_LIMIT = 5

// `SearchResult.degraded` carries ONE reason, so simultaneous faults need a fixed order. The order
// itself lives in `DEGRADED_REASONS` (kb-shape.ts) so the fan-out merge cannot drift from it; this is
// why each rank sits where it does. Most-specific actionable cause first (design 2026-08-04 §6.1 —
// the reason is what an operator/harness acts on):
//
// 1. `embedder-unavailable` — a definite fault observed on THIS request, and the usual *cause* of an
//    empty index (ingest embeds through the same TEI; a dead host writes nothing). Reporting
//    `index-empty` here would send someone to re-run an ingest that is going to fail the same way.
//    It also subsumes a concurrent rerank failure: without a query vector the pool the reranker was
//    handed was already lexical-only, so the lost rerank lift is downstream noise.
// 2. `index-empty` — the store holds nothing to search, so no query can be answered at all. Outranks
//    everything below for that reason: filtering or re-ordering nothing is not the problem to report.
// 3. `grants-unavailable` — retrieval ran over a real corpus, but a governed source's ACL has never
//    been computed, so that source contributed nothing for reasons that are not the ACL's. Below
//    `embedder-unavailable` because the fail-closed window is bounded and self-healing (the first
//    successful refresh ends it), while a dead TEI host is neither.
// 4. `reranker-unavailable` — narrowest blast radius: retrieval ran, the hits are the honest RRF
//    order, they merely lost the cross-encoder lift.

// How deep the candidate pool goes before reranking (design 2026-07-20 §5: POOL is the one real quality
// knob — the cross-encoder can only promote what retrieval already handed it).
export const DEFAULT_RERANK_POOL = 30

// The cache's hard ceiling. Two of the key's axes (`q` and `limit`) are caller-controlled through the
// unauthenticated `/api/mcp`, and every distinct pair mints an entry that nothing ever removed — an
// unbounded `Map` here is a memory-exhaustion primitive reachable without credentials. Bounding
// `limit` at the MCP schema edge closes exactly one of those axes; `q` is free-text and cannot be
// closed there, so the bound has to exist at the cache itself.
//
// Two mechanisms, because they answer different questions and neither subsumes the other:
//   - a FIFO cap (this constant) bounds a flood of DISTINCT keys at one index version;
//   - dropping the whole map when `indexVersion` moves (see `search`) reclaims entries that are not
//     merely cold but permanently unreachable — the version is the key's first segment, so after a
//     bump not one old entry can ever be read again. Waiting for the cap to grind them out would let
//     a generation of garbage displace live entries.
//
// FIFO, deliberately not LRU: an LRU promotes on every hit, so a caller who can cheaply repeat one
// query decides what stays resident. FIFO gives a flood no such control, and `Map` already iterates in
// insertion order, so it is three lines rather than a dependency.
const MAX_CACHE_ENTRIES = 500

export class KbSearchService {
  private readonly logger = new Logger(KbSearchService.name)
  private readonly cache = new Map<string, SearchResult>()
  // The index version every entry currently in `cache` was produced at. -1 is "nothing cached yet" and
  // is deliberately outside the range of a real version (which starts at 0).
  private cachedVersion = -1

  constructor(
    private readonly store: KbStore,
    private readonly visibility: KbVisibilityService,
    private readonly embedder: Embedder = new MockEmbedder(),
    // Absent by default: with no reranker the whole path is byte-identical to before this seam existed,
    // including fetching the pool at `limit` rather than over-fetching (see `depth` below).
    private readonly reranker?: Reranker,
    private readonly rerankPool: number = DEFAULT_RERANK_POOL,
  ) {}

  async search(query: string, username: string, limit = DEFAULT_LIMIT): Promise<SearchResult> {
    const q = query.trim()
    const version = await this.currentVersion()
    // An ingest moved the index: every cached entry is keyed to the old version and is now unreachable
    // by construction, so drop the generation instead of paying rent on it (see MAX_CACHE_ENTRIES).
    if (version !== this.cachedVersion) {
      this.cache.clear()
      this.cachedVersion = version
    }
    // Reranking changes the order, so it belongs in the key. Constant for a given instance today (the
    // reranker is injected once), so it only earns its keep once rerank can be overridden per call —
    // it is here so that override can never be served a non-reranked entry.
    const rr = this.reranker ? `r${this.rerankPool}` : 'n'
    // Cached per user too — a governed source means two users' results can legitimately differ, so the
    // cache must never serve A's hits to B (spec §3 "cache isolated per user").
    const cacheKey = `${version}::g${this.visibility.grantGeneration()}::${limit}::${rr}::${username}::${q.toLowerCase()}`

    const cached = this.cache.get(cacheKey)
    if (cached) {
      // The cached object is stored WITHOUT the flag (see the cache write below), so this is the one
      // place a cache hit's `reranked` is decided, and it is decided as false: this call ran nothing.
      return { ...cached, reranked: false }
    }

    const filter: VisibilityFilter = {
      governedSources: this.visibility.governedSources(),
      visibleDocIds: this.visibility.visibleDocIdsFor(username),
    }

    // Over-fetch only when something will actually re-rank the pool; `limit` is a floor either way.
    const depth = this.reranker ? Math.max(limit, this.rerankPool) : limit
    // Hoisted out of the searchCandidates call so the degraded read happens in the same synchronous
    // step as the vector it describes — no `await` may sit between these two lines (see
    // Embedder.lastEmbedDegraded's per-instance caveat).
    const embedding = q ? await this.embedder.embed(q, 'query') : []
    const embedderDegraded = q ? this.embedder.lastEmbedDegraded?.() === true : false
    const candidates = q
      ? await this.store.searchCandidates(
          { tokens: tokenize(q), embedding, limit: depth },
          filter,
          depth,
          version,
        )
      : []

    // Consulted, not "succeeded": the two failure paths in `rankHits` spent the call too.
    const consultedReranker = Boolean(this.reranker) && candidates.length > 0
    const { hits, rerankerDegraded } = await this.rankHits(q, candidates, limit)

    const reason = await this.degradedReason({
      embedderDegraded,
      rerankerDegraded,
      version,
      hitCount: hits.length,
      governedSources: filter.governedSources,
    })

    const result: SearchResult = {
      query: q,
      asOf: await this.store.asOf(),
      indexVersion: version,
      hits,
      reranked: consultedReranker,
      ...(reason ? { degraded: { reason } } : {}),
    }
    // A degraded result never enters the cache — otherwise one TEI hiccup pins "untrustworthy" onto
    // this (query, version, user) until the next ingest bumps indexVersion.
    if (!reason) {
      this.cacheResult(cacheKey, result)
    }
    return result
  }

  // Rerank scores the candidates' FULL text, then cuts back to `limit` (see rerankCandidates).
  private async rankHits(
    q: string,
    candidates: ScoredCandidate[],
    limit: number,
  ): Promise<{ hits: SearchHit[]; rerankerDegraded: boolean }> {
    if (!this.reranker) {
      return { hits: candidates.map((c) => c.hit), rerankerDegraded: false }
    }
    let rerankerDegraded = false
    let hits: SearchHit[]
    try {
      hits = await rerankCandidates(this.reranker, q, candidates, limit)
    } catch (e) {
      // rerankCandidates throws when the Reranker hands back a hit it was never given — a contract
      // violation, and the deliberate alternative to letting the full-text temporary hit through
      // (Task 4). Absorbing it here is what makes that throw safe to keep: the caller gets the
      // honest un-reranked RRF order plus an explicit "this was not reranked", instead of a 500
      // that the harness would read as "the KB is down" for the whole axis.
      this.logger.warn(`rerank failed (${(e as Error).message}) — serving the un-reranked order`)
      hits = candidates.slice(0, Math.max(0, limit)).map((c) => c.hit)
      rerankerDegraded = true
    }
    // The transport's *own* degradation (TeiReranker catches its network failures and quietly
    // returns the incoming order). Only meaningful when a rerank actually happened: with no
    // candidates rerankCandidates short-circuits, and a flag left over from an earlier call must
    // not be attributed to this search.
    if (candidates.length > 0 && this.reranker.lastRerankDegraded?.() === true) {
      rerankerDegraded = true
    }
    return { hits, rerankerDegraded }
  }

  // One reason, fixed precedence — collect every live signal, then take the most severe.
  private async degradedReason(signals: {
    embedderDegraded: boolean
    rerankerDegraded: boolean
    version: number
    hitCount: number
    governedSources: VisibilityFilter['governedSources']
  }): Promise<DegradedReason | undefined> {
    const { embedderDegraded, rerankerDegraded, version, hitCount, governedSources } = signals
    const live = new Set<DegradedReason>()
    if (embedderDegraded) {
      live.add('embedder-unavailable')
    }
    if (await this.indexEmpty(version, hitCount)) {
      live.add('index-empty')
    }
    // A governed source whose grants were never computed hides its whole corpus behind a default
    // rather than behind an ACL (KbVisibilityService.hasGrantsFor). Note this is a property of the
    // SOURCE, not of `username` or of `hits.length`: a user who is simply not granted anything gets
    // an honest empty answer and no `degraded`, because the snapshot that denied him exists.
    if (governedSources.some((s) => !this.visibility.hasGrantsFor(s))) {
      live.add('grants-unavailable')
    }
    if (rerankerDegraded) {
      live.add('reranker-unavailable')
    }
    // Ranked by `worstDegraded`, not by a second copy of the same `DEGRADED_REASONS.find(...)`:
    // DEGRADED_REASONS' comment forbids a site from re-deriving the precedence, and a duplicate is
    // also a duplicate of that lookup's failure mode — a reason it cannot name would vanish, and
    // "no reason" is defined to mean trustworthy. One total function, used by both merge sites.
    return worstDegraded([...live].map((r) => ({ reason: r })))?.reason
  }

  private cacheResult(cacheKey: string, result: SearchResult): void {
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      // Oldest insertion first — `Map.keys()` yields in insertion order and this entry is not being
      // re-inserted on read anywhere, which is what keeps this FIFO rather than an accidental LRU.
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) {
        this.cache.delete(oldest)
      }
    }
    this.cache.set(cacheKey, result)
  }

  // Parallel query variants of one question (multiQuerySearch) share ONE index-version read: callers
  // arriving while a read is in flight await that read instead of issuing their own.
  private versionRead?: Promise<number>
  private currentVersion(): Promise<number> {
    if (!this.versionRead) {
      const read = this.store.indexVersion()
      this.versionRead = read
      const clear = () => {
        this.versionRead = undefined
      }
      read.then(clear, clear)
    }
    return this.versionRead
  }

  // "There is nothing in the store to search — deliberately a fact about the CORPUS, never about
  // this query. An empty hit list is the honest answer to a question the corpus has no answer to, and
  // calling that degraded would train the caller to ignore the field.
  //
  // Two shapes of the same emptiness, and the second is the more dangerous one:
  //   - `indexVersion === 0` — never once ingested.
  //   - version > 0 with zero live documents — the index WAS populated and now is not. A `full` pull
  //     whose upstream returned a successful but empty listing (mis-set branch/space/project, a
  //     permission change, a 200 with an empty page during an incident) tombstones every document
  //     the reader owns and BUMPS the version, so the `=== 0` test can never see it. That is the
  //     strongest form of design §6.1's failure: the whole knowledge base is gone and the search
  //     reports its silence as trustworthy.
  // One reason covers both because the payload already separates them: `indexVersion` rides in the
  // very same SearchResult, so version 0 reads "never ingested" and version > 0 reads "wiped". A
  // second enum member would encode a distinction the caller can already make, at the cost of one
  // more case every consumer must learn.
  //
  // `hits.length` appears only as a cost gate, NOT as part of the predicate: zero live documents
  // implies zero hits, so a non-empty hit list already answers the question and saves the store a
  // round trip on every successful search. The count is asked for exactly on the path where the
  // answer is in doubt.
  private async indexEmpty(version: number, hitCount: number): Promise<boolean> {
    if (version === 0) {
      return true
    }
    if (hitCount > 0) {
      return false
    }
    return (await this.store.liveDocumentCount()) === 0
  }

  get cacheSize(): number {
    return this.cache.size
  }
}
