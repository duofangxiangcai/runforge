import type { SearchHit } from './kb-shape'
import type { ScoredCandidate } from './kb-store'

// A reranker re-scores and reorders an already-retrieved candidate list for one query and returns the
// top-`topK`. Injectable + provider-agnostic (mirrors hybridSearch / multiQuerySearch). Design:
// docs/superpowers/specs/2026-07-20-kb-reranker-design.md.
export interface Reranker {
  rerank(query: string, hits: SearchHit[], topK: number): Promise<SearchHit[]>
  // Did the most recently **completed** `rerank` degrade internally? A Reranker's contract is "never
  // throw, degrade to the incoming order" (see TeiReranker), which is precisely the shape that
  // disappears from the caller's view: the hits come back looking normal, just unimproved. Without
  // this the harness cannot tell a reranked answer from an un-reranked one.
  //
  // This covers only the *transport's own* degradation. A Reranker that violates the contract instead
  // (returning a hit it was never given) makes `rerankCandidates` throw, and KbSearchService turns
  // that into the same `reranker-unavailable` — see there. Two signals, one reason.
  //
  // Optional, set-on-return, same per-instance caveat as `Embedder.lastEmbedDegraded`.
  lastRerankDegraded?(): boolean
}

// One row of a TEI /rerank response: an index into the request's `texts` array + its relevance score.
export interface RerankRow {
  index: number
  score: number
}

// Validate TEI /rerank rows and project them onto a scores array parallel to the `n` input hits
// (scores[i] = the score for input hit i). Throws on ANY shape mismatch — wrong row count, an index
// outside [0, n), a duplicate index, or a non-finite score — so the caller degrades to identity
// rather than silently reordering on a partial/garbled response.
export function alignScores(rows: RerankRow[], n: number): number[] {
  if (rows.length !== n) {
    throw new Error(`rerank rows ${rows.length} != inputs ${n}`)
  }
  const scores = new Array<number>(n)
  const seen = new Array<boolean>(n).fill(false)
  for (const { index, score } of rows) {
    if (!Number.isInteger(index) || index < 0 || index >= n || seen[index]) {
      throw new Error(`rerank row index ${index} invalid for ${n} inputs`)
    }
    if (!Number.isFinite(score)) {
      throw new TypeError(`rerank row score ${score} not finite`)
    }
    seen[index] = true
    scores[index] = score
  }
  return scores
}

// Pure reorder: sort hits by their aligned rerank score (desc), rewriting SearchHit.score with that
// score, breaking ties deterministically by citation, and cutting to topK. NOTE the score is now the
// reranker's scale (a cross-encoder logit), NOT cosine — implementation-relative, never compared
// across backends (same caveat as PgVectorKbStore).
export function applyRerank(hits: SearchHit[], scores: number[], topK: number): SearchHit[] {
  return hits
    .map((h, i) => ({ ...h, score: scores[i] }))
    .sort(
      (a, b) =>
        b.score - a.score || Number(a.citation > b.citation) - Number(a.citation < b.citation),
    )
    .slice(0, Math.max(0, topK))
}

// Separator for the synthetic round-trip key below. NUL cannot occur in a citation (toHit builds it
// from a source, a document id and a slug), and it sorts below every printable character, so suffixing
// it leaves applyRerank's citation tie-break between *distinct* citations exactly as it was.
const KEY_SEP = '\u0000'

// Between candidates that SHARE a citation, though, that suffix is all the tie-break has — and it
// compares as a STRING. A decimal index therefore orders siblings 0, 1, 10, 11, 2: measured, not
// theorised — eleven chunks of one section came back with the tenth sitting between the second and
// the third. This is the routine shape, not an edge case: boundChunkSize splits an oversized section
// into chunks that all keep ONE anchor (so one citation), and a cross-encoder scores near-identical
// siblings near-identically, so the tie is what normally happens. Zero-padding to a fixed width makes
// the string order equal the numeric order, which is the incoming RRF order — precisely what a
// tie-break exists to preserve. The width is derived from the candidate count rather than fixed, so
// it is correct at 9, at 10 and at 1000 without a magic number to outgrow.
function roundTripKey(citation: string, index: number, total: number): string {
  return `${citation}${KEY_SEP}${String(index).padStart(String(total - 1).length, '0')}`
}

// Send candidates to the reranker on their **full text** (design §8 G3a: TeiReranker used to score the
// truncated SearchHit.snippet, so even a wired-up rerank was scoring a summary). The mechanism: hand
// the Reranker a **temporary** hit whose snippet is the full text, then map its ordering back onto the
// **original** hits — so the full text is only ever a scoring input and never crosses the gateway.
//
// The temporary hit's citation is replaced by a synthetic per-candidate key, because a citation is NOT
// unique within one search: boundChunkSize splits an oversized section into several chunks that all
// keep the same anchor, and toHit's citation (`source://doc#anchor`) carries no ordinal. Keying by the
// bare citation would collapse those siblings onto one hit. A Reranker only ever returns hits it was
// given (identityReranker slices, applyRerank spreads), so an unknown key is a contract violation, not
// an outage — it throws, the same posture as alignScores, rather than passing the full-text temporary
// hit through to the caller.
//
// topK is cut here rather than trusted to the Reranker: `topK` is only ever advisory to an
// implementation, and a reranker that ignores it would otherwise push more than the caller's `limit`
// hits out to the gateway.
export async function rerankCandidates(
  reranker: Reranker,
  query: string,
  candidates: ScoredCandidate[],
  topK: number,
): Promise<SearchHit[]> {
  if (candidates.length === 0) {
    return []
  }
  const original = new Map<string, SearchHit>()
  const forScoring = candidates.map((c, i) => {
    const key = roundTripKey(c.hit.citation, i, candidates.length)
    original.set(key, c.hit)
    return { ...c.hit, citation: key, snippet: c.text }
  })
  const reranked = (await reranker.rerank(query, forScoring, topK)).slice(0, Math.max(0, topK))
  return reranked.map((h) => {
    const hit = original.get(h.citation)
    if (!hit) {
      throw new Error(`rerank returned a hit that was not an input (${h.citation})`)
    }
    // Keep the reranker's score (a cross-encoder logit, not cosine — same caveat as applyRerank);
    // every other field comes back from the original hit, snippet included.
    return { ...hit, score: h.score }
  })
}

// Fallback + test double: no model — keep the incoming (RRF) order, cut to topK, scores untouched.
export const identityReranker: Reranker = {
  rerank: (_query, hits, topK) => Promise.resolve(hits.slice(0, Math.max(0, topK))),
}
