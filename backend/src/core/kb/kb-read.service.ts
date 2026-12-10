import {
  buildTree,
  findAnchor,
  toContractDoc,
  type ContractKbDocument,
  type KbTreeNode,
} from './kb-read'
import { KbSearchService } from './kb-search.service'
import type { KbStore } from './kb-store'
import type { KbVisibilityService } from './kb-visibility.service'
import { Logger } from '@nestjs/common'
import type { AuditStore } from '../audit/audit.store'
import { contentHash } from './chunking'
import type { SearchResult } from './kb-shape'

export interface ResolvedCitation {
  document: ContractKbDocument
  anchor: string
  snippet: string
  /** The hash of the passage as it stands now, on the same scale `SearchHit.revision` reports. */
  revision: string
  /**
   * Set only when the caller named a revision and the passage has moved since.
   *
   * **A marker, never a refusal** (`UC-KNOW-20`, WP-39.7). The bytes come back either way: a fetch
   * that refused would leave the caller with nothing at all, while a fetch that answers and says
   * "this changed" leaves them able to decide. And the comparison is over THIS PASSAGE rather than
   * the whole page — a page-level check would expire every citation on a page the moment any line
   * of it changed, which is how citations end up with very short lives. `anchor` already survives
   * re-ingestion as long as the heading does; this is the other half, whether the words under that
   * heading still say what they said.
   */
  citationChanged?: true
}

/** A whole-document read; `citationChanged` as on `ResolvedCitation`, over every passage. */
export type ReadDocument = ContractKbDocument & { citationChanged?: true }

export class KbReadService {
  private readonly logger = new Logger(KbReadService.name)

  constructor(
    private readonly store: KbStore,
    private readonly search: KbSearchService,
    private readonly visibility: KbVisibilityService,
    // Optional: a read service built without one (specs, tools) records nothing and works.
    private readonly audit?: AuditStore,
  ) {}

  async browse(username: string): Promise<KbTreeNode[]> {
    return buildTree(
      (await this.store.liveDocuments()).filter((doc) => this.visibility.isVisible(username, doc)),
    )
  }

  /**
   * The whole document. `expectedRevision` is the same passage hash `resolveCitation` takes, and
   * without an anchor there is no one passage to compare it with: the read is marked
   * `citationChanged` only when NO passage of the document still hashes to it. An edit elsewhere on
   * the page therefore marks nothing, exactly as in the anchored case (`UC-KNOW-20`).
   */
  async getDocument(
    id: string,
    username: string,
    expectedRevision?: string,
  ): Promise<ReadDocument | undefined> {
    const doc = await this.store.get(id)
    if (!doc || doc.tombstoned || !this.visibility.isVisible(username, doc)) {
      return undefined
    }
    const changed =
      expectedRevision !== undefined &&
      !doc.chunks.some((chunk) => contentHash(chunk.content) === expectedRevision)
    if (changed) {
      this.logger.log(
        JSON.stringify({ event: 'kb.citation.changed', documentId: id, served: expectedRevision }),
      )
    }
    return {
      ...toContractDoc(doc, await this.store.asOf()),
      ...(changed ? { citationChanged: true as const } : {}),
    }
  }

  /**
   * `options.record: false` is for a caller that fans one question out into several variants
   * (`multiQuerySearch`) and records the merged result itself with `recordNoHits`. Per variant, one
   * unanswered question would be counted three to five times and the eval flow could not tell it
   * from four.
   */
  async searchKb(
    query: string,
    username: string,
    limit?: number,
    options: { record?: boolean } = {},
  ): Promise<SearchResult> {
    const result = await this.search.search(query, username, limit)
    if (options.record !== false) this.recordNoHits(query, username, result)
    return result
  }

  // `UC-KNOW-25`: a search that returns nothing is indistinguishable, in the gateway envelope, from
  // one that returned ten. This is the one place every caller (the answer path and `kb.search`)
  // passes through. A failed search is `degraded` and is recorded apart, for the reason in
  // `SearchResult.degraded`: an unreadable index is not an unwritten page. The query TEXT is not
  // stored, only its length, because a question can carry something that should not sit in an audit
  // trail. Never throws: telemetry that breaks the search it measures is worse than none.
  recordNoHits(query: string, username: string, result: SearchResult): void {
    if (result.hits.length > 0) return
    try {
      this.audit?.append({
        actor: username,
        action: result.degraded ? 'kb.search.degraded' : 'kb.search.empty',
        target: 'kb.search',
        outcome: 'ok',
        detail: {
          queryLength: query.length,
          ...(result.degraded ? { reason: result.degraded.reason } : {}),
        },
      })
    } catch (error) {
      this.logger.warn(`audit append failed for a search with no hits: ${String(error)}`)
    }
  }

  async resolveCitation(
    documentId: string,
    anchor: string,
    username: string,
    expectedRevision?: string,
  ): Promise<ResolvedCitation | undefined> {
    const doc = await this.store.get(documentId)
    if (!doc || doc.tombstoned || !this.visibility.isVisible(username, doc)) {
      return undefined
    }
    const chunk = findAnchor(doc, anchor)
    if (!chunk) {
      return undefined
    }
    const revision = contentHash(chunk.content)
    const changed = expectedRevision !== undefined && expectedRevision !== revision
    if (changed) {
      // `UC-KNOW-25` asks for "a guideline that was served and then corrected" to be recorded, and
      // this is the only place that can see it: the caller read the passage, the passage moved, and
      // the caller is coming back for it. Nothing refuses and nothing blocks — the count is what
      // says whether citations are drifting faster than the work that cites them.
      this.logger.log(
        JSON.stringify({
          event: 'kb.citation.changed',
          documentId,
          anchor: chunk.anchor,
          served: expectedRevision,
          now: revision,
        }),
      )
    }
    return {
      document: toContractDoc(doc, await this.store.asOf()),
      anchor: chunk.anchor,
      snippet: chunk.content,
      revision,
      ...(changed ? { citationChanged: true as const } : {}),
    }
  }
}
