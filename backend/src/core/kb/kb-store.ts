import type { HybridQuery } from './hybrid-search'
import type { KbDocument, KbSource, SearchHit } from './kb-shape'
import type { TombstoneOutcome, UpsertOutcome } from './kb-index'

// The retrieval seam (design 2026-07-16 §KbStore port): every KB read/write consumer talks to this
// port, never the concrete store. Today the only implementation is `InMemoryKbStore` (wrapping the
// existing `KbIndex` + `hybridSearch`); a real pgvector-backed store implements the same contract
// without any consumer change. Every method is async — the in-memory implementation resolves
// immediately, a Postgres one awaits a round trip.
export interface VisibilityFilter {
  governedSources: KbSource[]
  visibleDocIds: string[]
}

// One candidate: the gateway-facing hit + the chunk full text that lives only on the server side.
//
// Why the full text is not attached to SearchHit: rerank has to be sent the full text (design §8 G3a),
// whereas SearchHit is the **gateway-facing** contract. Stuffing the full text into it means nothing
// leaks only as long as the caller remembers to strip it — that is a missing-parameter leak, and it
// fails silently (the AWS userContext counter-example in design §7.4). Carrying it in a type that does
// not cross the gateway lets the compiler take care of this.
export interface ScoredCandidate {
  hit: SearchHit
  text: string
}

export interface KbStore {
  // `bumpVersion: false` leaves the index version alone so an ingest batch can bump once at the end
  // via `bumpIndexVersion` (stores whose version cannot be deferred ignore both).
  upsert(doc: KbDocument, options?: { bumpVersion?: boolean }): Promise<UpsertOutcome>
  bumpIndexVersion?(): Promise<void>
  tombstone(id: string, ingestedAt: string): Promise<TombstoneOutcome>
  get(id: string): Promise<KbDocument | undefined>
  liveDocuments(): Promise<KbDocument[]>
  // How many non-tombstoned documents the store holds. Deliberately NOT `(await liveDocuments()).length`
  // at the call site: this is asked on the read path, where materialising every document row would be
  // absurd. Non-optional on purpose — an implementation that could not answer would silently switch off
  // the "the corpus was wiped" half of `index-empty` (design 2026-08-04 §6.1), and a silently disabled
  // degradation signal is the exact failure this contract exists to prevent.
  liveDocumentCount(): Promise<number>
  // Whether any live document visible under `filter` has an id that starts with `prefix` and is
  // longer than it; the prefix is literal, never a pattern. An existence question, answered with a
  // bounded lookup (LIMIT 1 in Postgres) rather than by the caller walking `liveDocuments()`, which
  // materialises every document row: the session hook asks it on every session start.
  hasLiveDocumentWithIdPrefix(prefix: string, filter: VisibilityFilter): Promise<boolean>
  indexVersion(): Promise<number>
  asOf(): Promise<string>
  // The only retrieval entry point: every candidate hands out the gateway-facing hit plus the chunk
  // full text that lives only on the server side (for rerank to use).
  //
  // There used to be a `search()` here as well, returning the `hit` projection of the same set of
  // candidates. It had no production caller — the read path goes through `searchCandidates`
  // (`kb-search.service.ts`) — and its mere existence created the risk that "the two retrieval paths
  // may drift apart", a risk that had to be held down by comments and tests. Delete the projection and
  // the risk no longer exists; a caller that needs the hits does its own `.map`.
  //
  // `limit` is authoritative for how many hits come back; `query.limit` is only a convenience mirror
  // for callers that build a HybridQuery standalone (implementations should apply the trailing
  // parameter, e.g. via `{ ...query, limit }`, as InMemoryKbStore does).
  searchCandidates(
    query: HybridQuery,
    filter: VisibilityFilter,
    limit: number,
    // The index version the caller already read for this request; lets a store skip its own read.
    indexVersion?: number,
  ): Promise<ScoredCandidate[]>
}

// A governed-source doc is visible only if its id is granted; a non-governed source is open to all.
export function visibleByFilter(filter: VisibilityFilter): (doc: KbDocument) => boolean {
  const governed = new Set(filter.governedSources)
  const ids = new Set(filter.visibleDocIds)
  return (doc) => !governed.has(doc.source) || ids.has(doc.id)
}
