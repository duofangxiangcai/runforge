import { contentHash, slug } from './chunking'
import type { KbChunk, KbDocument, SearchHit } from './kb-shape'

// The default budget for the snippet. The original value 140 was hard-coded, and the reranker is
// built on top of that truncation (design §8 G3b); 500 is of the same order as the snippet_mode
// default of knowledge-rag and can be overridden by the caller.
export const DEFAULT_SNIPPET_MAX = 500

// Shapes one fused (chunk, document, score) triple into the citation-bearing SearchHit the reader
// contract exposes. Pure and shared by every SearchHit producer (hybridSearch today; a real pgvector
// store's SQL result rows tomorrow) so citation formatting never drifts between them.
export function toHit(
  chunk: KbChunk,
  document: KbDocument,
  score: number,
  snippetMax: number = DEFAULT_SNIPPET_MAX,
): SearchHit {
  const title = document.title.en || document.title.de || document.title.zh || document.id
  const citation = `${document.source}://${stripSourcePrefix(document)}#${slug(chunk.anchor)}`
  const oneLine = normalize(chunk.content)
  return {
    title,
    source: document.source,
    score: round(score),
    citation,
    snippet: cut(oneLine, snippetMax),
    contentLength: oneLine.length,
    // Over the chunk's OWN body, and over the stored text rather than the truncated snippet: a fetch
    // naming this revision is asking whether the passage it read still says what it said, and the
    // snippet is a rendering of that passage, not the passage.
    revision: contentHash(chunk.content),
    via: {
      source: document.source,
      documentId: document.id,
      anchor: chunk.anchor,
      url: document.url,
    },
  }
}

function stripSourcePrefix(document: KbDocument): string {
  const prefix = `${document.source}:`
  return document.id.startsWith(prefix) ? document.id.slice(prefix.length) : document.id
}

// `slug` lives in chunking.ts (the ingest needs it to keep anchors unique); re-exported so existing
// importers keep their path.
export { slug }

function normalize(content: string): string {
  return content.replace(/\s+/g, ' ').trim()
}

function cut(oneLine: string, max: number): string {
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6
}
