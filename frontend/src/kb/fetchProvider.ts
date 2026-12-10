import type {
  CitationRef,
  KbDocument,
  KnowledgeBase,
  ResolvedCitation,
  SearchResult,
  TreeNode,
} from './contract'
import type { DegradedReasonLike } from './degraded'
import { apiAt } from '@/api'

// The **fetch provider** (DESIGN-0003 §Frontend provider seam) — the real path. It implements the same
// `KnowledgeBase` contract against the read-only, governed BFF (`/api/kb/*`, DESIGN-0003 §Backend).
// Every call carries the demo bearer (resolved lazily via `token()` so it reflects the current
// session); the backend resolves the principal from the token and audits each read — the client never
// sends an identity. Swapping mock→real is a config change; the reader/assistant never know.

// The BFF shapes (a superset of the contract) — `via` provenance on search hits, `document` on a
// resolved citation. We map them onto the contract the reader consumes.
interface BffHit {
  via: { documentId: string; anchor: string }
  source: KbDocument['source']
  title: string
  snippet: string
  score: number
}
interface BffSearch {
  hits: BffHit[]
  asOf?: string
  degraded?: { reason: DegradedReasonLike }
}

export function createFetchKnowledgeBase(token: () => string | null): KnowledgeBase {
  const call = apiAt('/api/kb', { token, errorText: 'status' })

  return {
    browse: () => call<TreeNode[]>('/tree'),
    getDocument: (id) => call<KbDocument>(`/documents/${encodeURIComponent(id)}`),
    search: async (text, limit) => {
      const params = new URLSearchParams({ q: text })
      if (limit) {
        params.set('limit', String(limit))
      }
      const raw = await call<BffSearch>(`/search?${params.toString()}`)
      const result: SearchResult = {
        asOf: raw.asOf,
        // Rebuilding a shape field-by-field is how this signal gets dropped — it is the same defect
        // the backend already had at multi-query.ts:137. `degraded` says the index could not be fully
        // read; without it an empty `chunks` renders as "no matching sections", i.e. *unavailable*
        // read as *absent* (design 2026-08-04 §6.1).
        degraded: raw.degraded,
        chunks: raw.hits.map((h) => ({
          ref: { documentId: h.via.documentId, anchor: h.via.anchor },
          source: h.source,
          title: h.title,
          snippet: h.snippet,
          score: h.score,
        })),
      }
      return result
    },
    resolveCitation: (ref: CitationRef) => {
      const params = new URLSearchParams({ documentId: ref.documentId, anchor: ref.anchor })
      return call<ResolvedCitation>(`/citation?${params.toString()}`)
    },
  }
}
