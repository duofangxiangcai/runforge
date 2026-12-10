import type { DegradedReasonLike } from './degraded'

// The one **retrieval contract** every KB consumer codes against (DESIGN-0003 §Retrieval contract).
// The reader page, the AI assistant, and (server-side) agents all talk to a `KnowledgeBase`; the demo
// binds the static **mock provider**, the real path binds a **fetch provider** to the BFF — same
// interface, swap by config. Nothing here knows about a source, a scope, or a language count: those
// are data, which is what keeps the module general.

export type Lang = 'de' | 'en' | 'zh'
export const LANGS: readonly Lang[] = ['de', 'en', 'zh']

// The systems a document can originate from. `static` is the demo's local corpus; the rest are the
// real ingested sources (DESIGN-0014-C). A new source is a new tag — consumers don't branch on it.
// Relaxed (design 2026-07-15 §6) so a registered plugin-KB contributes its own source id (e.g. 'pk')
// without re-listing the union everywhere; `& {}` keeps the builtin literals in editor autocomplete.
export type SourceKind = 'static' | 'gitlab' | 'wiki' | 'confluence' | 'erpnext' | (string & {})

// Renderer-registry keys (the content-type axis). `mermaid` is one entry (REQ-0010); everything else
// is markdown. A new content type registers a renderer without touching the reader.
export type ContentType = 'markdown' | 'mermaid'

// Provenance per language: the source language is `authoritative`; a translated body is `ai-generated`
// and the reader surfaces that. A language with no body is simply absent.
export type Provenance = 'authoritative' | 'ai-generated'

// A browse-tree node (source → document). The standards browser of the demo is the same shape scoped
// to one collection; here the corpus is multi-source so the top level groups by source.
export interface TreeNode {
  key: string
  type: 'source' | 'folder' | 'document'
  source: SourceKind
  title: Record<Lang, string>
  documentId?: string
  children?: TreeNode[]
}

export interface KbDocument {
  id: string
  source: SourceKind
  contentType: ContentType
  sourceLang: Lang
  // Every language key is present (the backend's `TrilingualTitle`), but a value may be '' when the
  // source supplies no title in that language, so readers fall back with `||`, not `??`.
  title: Record<Lang, string>
  body: Partial<Record<Lang, string>>
  translations: Partial<Record<Lang, Provenance>>
  url?: string
  lastModified?: string
  asOf?: string
}

// A citation points at a document + a stable heading anchor (DESIGN-0014-C). It must resolve to a real
// document+anchor — a non-resolving citation is a bug, never an empty render (the grounding guarantee).
export interface CitationRef {
  documentId: string
  anchor: string
}

export interface SearchHit {
  ref: CitationRef
  source: SourceKind
  title: string
  snippet: string
  score: number
}

export interface SearchResult {
  chunks: SearchHit[]
  asOf?: string
  // Why this retrieval must not be read as complete (design 2026-08-04 §6.1); absent = trustworthy.
  // Mirrors the backend `SearchResult.degraded` that `GET /api/kb/search` already returns. Without it
  // an empty `chunks` renders as "No matching sections" — the reader cannot tell *unavailable* from
  // *absent*, which that design names its most severe failure mode.
  degraded?: { reason: DegradedReasonLike }
}

export interface ResolvedCitation {
  document: KbDocument
  anchor: string
  snippet: string
}

// The universal API. Read-only: sources own authoring; the KB retrieves. Every provider keeps the
// same semantics:
// - `search`: `limit` caps the number of returned chunks (sections, not documents); omitted, the
//   provider's default applies. `chunks` come ordered best-first by `score`, where higher is better;
//   the score's scale is provider-specific, so compare it only within one result.
// - `getDocument` rejects for an unknown id; `resolveCitation` rejects when the document or the
//   anchor cannot be found. Neither ever resolves to an empty document or section: a non-resolving
//   citation is a bug and must surface as an error.
export interface KnowledgeBase {
  browse(): Promise<TreeNode[]>
  getDocument(id: string): Promise<KbDocument>
  search(text: string, limit?: number): Promise<SearchResult>
  resolveCitation(ref: CitationRef): Promise<ResolvedCitation>
}
