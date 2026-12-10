import { cosineSimilarity } from './embedding'
import type { IndexSnapshot } from './kb-index'
import { toHit } from './search-hit'
import type { ScoredCandidate } from './kb-store'
import type { KbChunk, KbDocument } from './kb-shape'

// The hybrid retrieval core (DESIGN-0014-C §Hybrid search). Pure over an index snapshot: run the
// **lexical** leg (BM25 over the snapshot's own term statistics, the tsvector + ts_rank analogue;
// catches exact terms/codes) and the **vector** leg (cosine over the local embedding, the pgvector
// ANN analogue; catches semantics + DE↔CN cross-lingual), then **fuse** with reciprocal-rank fusion
// into one ranked list of cited chunks. No live source is touched; tombstoned documents are already
// absent from the snapshot.

// RRF damping constant (the standard k≈60): keeps any single leg's #1 from dominating the fusion.
export const RRF_K = 60

// BM25 parameters for the lexical leg, at the Okapi defaults. Same scoring family that Postgres'
// `ts_rank_cd` approximates on the pgvector store's SQL leg, so the two stores rank alike.
export const BM25_K1 = 1.2
export const BM25_B = 0.75

// Floor for the length BM25 normalises against, as a fraction of the average chunk length: at 1, a
// chunk shorter than average is scored as if it were average, so shortness is never a bonus and
// length only ever penalises padding. Plain BM25 rewards shortness without bound, which is right for
// free-form documents and wrong here: chunking.ts packs to a fixed budget (MAX_CHUNK_INPUT_CHARS),
// so a piece far below average is not a shorter answer, it is a heading, a title or a stub, and one
// occurrence in three tokens is maximal density. Measured case: 'webDB' surfaced a 17-character
// heading and a 48-character title above the section body that holds the definition, and the answer
// lane then reported that the sources define the term nowhere. With the floor, such a piece can at
// best tie a body chunk of the same term frequency, and the length tie-break below then puts the
// body first.
export const BM25_LENGTH_FLOOR_RATIO = 1

export interface HybridQuery {
  tokens: string[] // query tokens (same tokenizer as ingestion)
  embedding: number[] // query vector (same local model as ingestion)
  limit: number
}

// The corpus statistics BM25 needs: in how many chunks each token occurs (for IDF) and how long a
// chunk is on average (for length normalisation). Derived here from the chunks being ranked rather
// than supplied by the store, because the snapshot IS the corpus this leg ranks over.
export interface LexicalCorpusStats {
  chunkCount: number
  averageLength: number
  chunksPerToken: ReadonlyMap<string, number>
}

export function lexicalCorpusStats(chunks: { tokens: string[] }[]): LexicalCorpusStats {
  const chunksPerToken = new Map<string, number>()
  let totalLength = 0
  for (const { tokens } of chunks) {
    totalLength += tokens.length
    // Per chunk, not per occurrence: document frequency counts holders, not mentions.
    for (const token of new Set(tokens)) {
      chunksPerToken.set(token, (chunksPerToken.get(token) ?? 0) + 1)
    }
  }
  return {
    chunkCount: chunks.length,
    averageLength: chunks.length > 0 ? totalLength / chunks.length : 0,
    chunksPerToken,
  }
}

// BM25 over the query tokens, the lexical relevance leg. Unbounded and positive; 0 means no query
// token occurs in the chunk. It replaces the fraction of distinct query tokens present, which was
// binary presence over two sets and so could not rank within a match at all:
//
//   - every token weighed the same, so a chunk holding 'was ist die' of a German question scored
//     0.75 while the one chunk holding the term asked about scored 0.25. IDF weighs a token by how
//     few chunks hold it, which is also why no index-side stopword list is needed (embedding.ts
//     keeps every token on purpose, for the cross-lingual fold).
//   - presence is not frequency, so a chunk naming a term once tied with one discussing it
//     throughout, and on a single-token query every chunk holding the term tied at exactly 1.0, a
//     flat band that the caller then ordered by chunk id. The saturating term frequency separates
//     them, and length normalisation stops a long chunk from winning on repetition alone.
export function lexicalScore(
  queryTokens: string[],
  chunkTokens: string[],
  stats: LexicalCorpusStats,
): number {
  if (queryTokens.length === 0 || chunkTokens.length === 0 || stats.chunkCount === 0) {
    return 0
  }
  const occurrences = new Map<string, number>()
  for (const token of chunkTokens) {
    occurrences.set(token, (occurrences.get(token) ?? 0) + 1)
  }
  // averageLength is 0 only for a corpus of empty chunks, and those match nothing anyway.
  const relativeLength =
    stats.averageLength > 0
      ? Math.max(chunkTokens.length, stats.averageLength * BM25_LENGTH_FLOOR_RATIO) /
        stats.averageLength
      : 1
  const lengthPenalty = BM25_K1 * (1 - BM25_B + BM25_B * relativeLength)
  let score = 0
  for (const token of new Set(queryTokens)) {
    const tf = occurrences.get(token)
    if (!tf) {
      continue
    }
    // Probabilistic IDF in its `log(1 + …)` form, which stays positive even for a token held by
    // every chunk. The textbook form goes negative there, and a negative term would push a chunk
    // that matches BELOW one that does not.
    const holders = stats.chunksPerToken.get(token) ?? 1
    const idf = Math.log(1 + (stats.chunkCount - holders + 0.5) / (holders + 0.5))
    score += idf * ((tf * (BM25_K1 + 1)) / (tf + lengthPenalty))
  }
  return score
}

// Reciprocal-rank fusion of N ranked legs. Each leg is an ordered list of ids (best first); the fused
// score of an id is Σ 1/(RRF_K + rank), summing only the legs it appears in. Order-only — leg score
// magnitudes never cross-contaminate, which is the point of RRF over a weighted sum.
export function reciprocalRankFusion(legs: string[][]): Map<string, number> {
  const fused = new Map<string, number>()
  for (const leg of legs) {
    leg.forEach((id, i) => {
      fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + i + 1))
    })
  }
  return fused
}

interface Scored {
  chunk: KbChunk
  document: KbDocument
}

// One leg's entry before it is ranked: the chunk id and that leg's raw score for it.
interface Ranked {
  id: string
  score: number
}

// Returns the port's own `ScoredCandidate` (kb-store.ts) rather than a structurally identical local
// twin: two interfaces with the same shape are assignable to each other, so a field added to one
// would flow silently into the other and only the type that happened to be annotated would document
// it. The import is type-only in both directions (kb-store.ts takes `HybridQuery` from here), so
// nothing survives compilation to form a cycle.
export function hybridSearchCandidates(
  snapshot: IndexSnapshot,
  query: HybridQuery,
  canSee: (document: KbDocument) => boolean = () => true,
): ScoredCandidate[] {
  const candidates = snapshot.chunks.filter(({ document }) => canSee(document))
  if (candidates.length === 0 || query.limit <= 0) {
    return []
  }

  // IDF over the candidates, i.e. over what this caller may see, not over the whole index: a token
  // is rare or common within the corpus actually being ranked, and computing it over hidden chunks
  // would leak their distribution into the visible ranking.
  const stats = lexicalCorpusStats(candidates.map(({ chunk }) => chunk))

  const lexical: Ranked[] = []
  const vector: Ranked[] = []
  const byId = new Map<string, Scored>()

  for (const { chunk, document } of candidates) {
    byId.set(chunk.id, { chunk, document })
    const lex = lexicalScore(query.tokens, chunk.tokens, stats)
    if (lex > 0) {
      lexical.push({ id: chunk.id, score: lex })
    }
    const vec = cosineSimilarity(query.embedding, chunk.embedding)
    if (vec > 0) {
      vector.push({ id: chunk.id, score: vec })
    }
  }

  // Desc score, then the longer chunk, then the id. The length step replaces a straight id
  // tie-break: equal scores were ordered alphabetically, which is not relevance but is stable, so a
  // flat band was resolved by chunk id and a heading could sit above the body it introduces. Length
  // is at least a proxy for substance; the id remains the last step, so the order stays
  // deterministic. Same comparator for both legs and for the fused list.
  const longerFirst = (a: Ranked, b: Ranked): number =>
    b.score - a.score ||
    byId.get(b.id)!.chunk.content.length - byId.get(a.id)!.chunk.content.length ||
    (a.id < b.id ? -1 : 1)

  // Rank each leg, then fuse the two orderings.
  const rank = (rows: Ranked[]): string[] => [...rows].sort(longerFirst).map((r) => r.id)
  const fused = reciprocalRankFusion([rank(lexical), rank(vector)])

  return [...fused.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort(longerFirst)
    .slice(0, query.limit)
    .map(({ id, score }) => {
      const s = byId.get(id)!
      return { hit: toHit(s.chunk, s.document, score), text: s.chunk.content }
    })
}
