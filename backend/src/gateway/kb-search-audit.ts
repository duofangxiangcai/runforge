import {
  AUDIT_MESSAGE_MAX,
  AUDIT_TRUNCATION_MARK,
  sanitizeAuditMessage,
} from '../core/audit/audit-detail'

// What the audit row of an agent's `kb.search` keeps about the call (UC-HARN-12). An attempt's
// search counts only if its answer reached the artifacts, and judging that afterwards needs what was
// asked and which hits came back: the query and each hit's citation, nothing of the hit's text (the
// citation is enough to read it again through `kb.read`).
//
// The row is durable and served over HTTP, so the query passes the audit's own message controls
// (secret redaction, email scrub, length bound), each citation passes the same controls, and the hit
// list is bounded. Whatever was cut sets `truncated`, so a reader never mistakes a clipped record
// for a whole one; a row nothing was cut from carries no flag at all.

/** @public test-support: imported by kb-search-audit.spec.ts */
export const KB_SEARCH_AUDIT_QUERY_MAX = AUDIT_MESSAGE_MAX + AUDIT_TRUNCATION_MARK.length
/** @public test-support: imported by kb-search-audit.spec.ts */
export const KB_SEARCH_AUDIT_CITATION_MAX = AUDIT_MESSAGE_MAX + AUDIT_TRUNCATION_MARK.length
export const KB_SEARCH_AUDIT_HITS = 20

export function kbSearchAuditDetail(
  input: Record<string, unknown> | undefined,
  result: unknown,
): Record<string, unknown> | undefined {
  const hits = (result as { hits?: unknown } | null | undefined)?.hits
  if (!Array.isArray(hits)) return undefined
  const q = input?.q
  const query = sanitizeAuditMessage(typeof q === 'string' ? q : '')
  const citations = hits
    .map((h) => (h as { citation?: unknown } | null)?.citation)
    .filter((c): c is string => typeof c === 'string' && c !== '')
  const kept = citations.slice(0, KB_SEARCH_AUDIT_HITS).map((c) => sanitizeAuditMessage(c))
  const truncated =
    query.truncated || citations.length > kept.length || kept.some((c) => c.truncated)
  return {
    query: query.message,
    hits: kept.map((c) => c.message),
    ...(truncated ? { truncated: true } : {}),
  }
}
