import { Logger } from '@nestjs/common'
import { alignScores, applyRerank, identityReranker } from './reranker'
import type { Reranker, RerankRow } from './reranker'
import type { SearchHit } from './kb-shape'

// Default per-request budget — matches KB_EMBEDDER_TIMEOUT_MS's 30s (a shared TEI host under load can
// be slow); overridable via the constructor (wired from KB_RERANKER_TIMEOUT_MS in the eval script).
const TEI_RERANK_TIMEOUT_MS = 30000

// HTTP cross-encoder reranker over a self-hosted TEI /rerank endpoint (bge-reranker-v2-m3, design
// 2026-07-20 §3). Mirrors TeiEmbedder's failure posture exactly: on ANY failure (network, timeout,
// non-2xx, malformed body) it degrades to identityReranker — the original RRF order, top-K — and
// never throws. So a reranker outage shows up as "no lift", never a crash or a partial reorder.
export class TeiReranker implements Reranker {
  private readonly logger = new Logger(TeiReranker.name)
  // Whether the most recently completed rerank fell back to identity. Without this the degradation is
  // invisible to the caller by construction — the hits come back looking perfectly normal, they are
  // simply in the un-improved RRF order (design §6.1; set-on-return, same reasoning as TeiEmbedder).
  private degraded = false

  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number = TEI_RERANK_TIMEOUT_MS,
  ) {}

  lastRerankDegraded(): boolean {
    return this.degraded
  }

  private async fallback(query: string, hits: SearchHit[], topK: number): Promise<SearchHit[]> {
    this.degraded = true
    return identityReranker.rerank(query, hits, topK)
  }

  async rerank(query: string, hits: SearchHit[], topK: number): Promise<SearchHit[]> {
    if (hits.length === 0) {
      // Nothing was asked of the model, so nothing degraded — and the flag is left untouched rather
      // than cleared, since a `[]` call says nothing about the health of the endpoint.
      return []
    }
    try {
      const res = await fetch(`${this.baseUrl}/rerank`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Cross-encoders take raw (query, passage) pairs — no e5-style 'query:'/'passage:' prefix.
        // Passage text is whatever the caller put in SearchHit.snippet. On the production path that is
        // the chunk's FULL text: rerankCandidates hands this a temporary hit whose snippet has been
        // swapped for the full text, closing the 2026-07-20 §9 fidelity caveat (a caller that passes
        // plain SearchHits, e.g. an ad-hoc script, still scores the truncated snippet).
        body: JSON.stringify({ query, texts: hits.map((h) => h.snippet) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      if (!res.ok) {
        this.logger.warn(`TEI /rerank ${res.status} — degrading to identity (RRF) order`)
        return this.fallback(query, hits, topK)
      }
      const rows = (await res.json()) as RerankRow[]
      // alignScores throws on a garbled body — that lands in the catch below, so a malformed response
      // is reported as degraded too, not just a transport failure.
      //
      // KNOWN AND ACCEPTED (design 2026-08-04 §6.1 review, do not re-litigate without changing the
      // contract): a garbled body is a *contract* failure of a reranker that is up and answering,
      // while an ECONNREFUSED is an outage — different causes, different fixes, and both surface to
      // `kb.search` as the single reason `reranker-unavailable`, so an operator reading the audit
      // trail cannot tell them apart from the reason alone. That is the deliberate cost of
      // `SearchResult.degraded` carrying ONE reason: the field exists to tell the CALLER "do not
      // treat this silence as an answer", and for that decision the two are identical. The
      // distinction is preserved where it is actionable — the `logger.warn` lines below and above
      // print the status code or the parse error verbatim.
      const out = applyRerank(hits, alignScores(rows, hits.length), topK)
      this.degraded = false
      return out
    } catch (e) {
      // A timeout aborts with TimeoutError; keep the log text the AbortError path always had.
      const reason =
        (e as Error).name === 'TimeoutError' ? 'This operation was aborted' : (e as Error).message
      this.logger.warn(`TEI /rerank failed (${reason}) — degrading to identity order`)
      return this.fallback(query, hits, topK)
    }
  }
}
