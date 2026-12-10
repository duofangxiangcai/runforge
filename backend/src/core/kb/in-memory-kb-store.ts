import { hybridSearchCandidates, type HybridQuery } from './hybrid-search'
import { KbIndex } from './kb-index'
import {
  visibleByFilter,
  type KbStore,
  type ScoredCandidate,
  type VisibilityFilter,
} from './kb-store'
import type { KbDocument } from './kb-shape'

// The default (and test) store: the existing in-memory KbIndex + pure hybrid search behind the port.
// Accepts an optional pre-built KbIndex so a caller can share one instance with code that still talks
// to the concrete class directly (e.g. during this port's rollout).
export class InMemoryKbStore implements KbStore {
  constructor(private readonly index: KbIndex = new KbIndex()) {}

  async upsert(doc: KbDocument) {
    return this.index.upsert(doc)
  }

  async tombstone(id: string, ingestedAt: string) {
    return this.index.tombstone(id, ingestedAt)
  }

  async get(id: string) {
    return this.index.get(id)
  }

  async liveDocuments(): Promise<KbDocument[]> {
    return this.index.liveDocuments()
  }

  async liveDocumentCount(): Promise<number> {
    return this.index.liveDocumentCount
  }

  async hasLiveDocumentWithIdPrefix(prefix: string, filter: VisibilityFilter): Promise<boolean> {
    const visible = visibleByFilter(filter)
    return this.index
      .liveDocuments()
      .some((doc) => doc.id.length > prefix.length && doc.id.startsWith(prefix) && visible(doc))
  }

  async indexVersion(): Promise<number> {
    return this.index.indexVersion
  }

  async asOf(): Promise<string> {
    return this.index.asOf()
  }

  async searchCandidates(
    query: HybridQuery,
    filter: VisibilityFilter,
    limit: number,
  ): Promise<ScoredCandidate[]> {
    return hybridSearchCandidates(
      this.index.snapshot(),
      { ...query, limit },
      visibleByFilter(filter),
    )
  }
}
