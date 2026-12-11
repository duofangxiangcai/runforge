import type { SearchHit, SearchResult } from '../../core/kb/kb-shape'
import type { FactValue } from '../ph/sdk'

/**
 * The level 1 judge's search result (K-200) from the fact of the station's declared search Input
 * (`clarification.search`, WFR V-75). Pure. Hit shapes: wiki hits `{page, title, excerpt}` and KB hits
 * `{citation, snippet, title}`. A read that failed or found nothing readable is a degraded search
 * ('not-observed'), never an empty trustworthy one: "could not be read" is not "nothing is written".
 */
export function judgeSearchResult(query: string, fv: FactValue): SearchResult {
  const base = { query, asOf: '', indexVersion: 0, reranked: false }
  if (fv.state === 'absent') return { ...base, hits: [] } // the Source answered: nothing there
  if (fv.state !== 'content') return { ...base, hits: [], degraded: { reason: 'not-observed' } }
  const v = fv.value as { hits?: unknown } | null
  const raw =
    v && typeof v === 'object' && Array.isArray(v.hits)
      ? (v.hits as Array<Record<string, unknown>>)
      : null
  if (!raw) return { ...base, hits: [], degraded: { reason: 'not-observed' } }
  const hits: SearchHit[] = raw.map((h, i) => {
    const citation = String(h.citation ?? h.page ?? h.url ?? `hit-${i}`)
    const url = String(h.url ?? h.page ?? citation)
    return {
      title: String(h.title ?? citation),
      source: 'wiki',
      score: typeof h.score === 'number' ? h.score : 0,
      citation,
      snippet: String(h.snippet ?? h.excerpt ?? ''),
      via: {
        source: 'wiki',
        documentId: String(h.documentId ?? h.page ?? citation),
        anchor: String(h.anchor ?? ''),
        url,
      },
    }
  })
  return { ...base, hits }
}
