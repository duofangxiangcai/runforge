import { worstDegraded } from './kb-shape'
import type { SearchHit, SearchResult } from './kb-shape'

// Multi-query retrieval over the one-shot hybrid search: a single question phrased one way misses
// chunks phrased another, and top-k from one query tends to cluster in one document. We expand the
// question into a few variants (clauses + a keyword-only form), search each, merge by citation, and
// apply a per-document cap so the answer context spans documents instead of re-quoting one. Pure
// over an injected search function — no model call, deterministic, provider-agnostic.

// A blank question (including one that is only whitespace) is the **caller's mistake** here, not a
// search that "found nothing": not one sub-search can supply asOf/indexVersion, and making one up
// would be saying "I looked, and the knowledge base has nothing" — the kind of lie design
// 2026-08-04 §6.1 names. A named error can be turned into a 400 at the HTTP boundary; the old
// TypeError on `results[0].asOf` could only become a 500.
export class BlankQuestionError extends Error {
  constructor() {
    super('A question is required: it may not be blank.')
    this.name = 'BlankQuestionError'
  }
}

const MAX_VARIANTS = 4
const PER_DOCUMENT_CAP = 2

// Function words that carry no retrieval signal (en/de/zh). Deliberately tiny — stripping too much
// hurts more than it helps; the original question is always searched as-is anyway.
const STOPWORDS = new Set([
  // en
  'the',
  'a',
  'an',
  'of',
  'to',
  'in',
  'on',
  'for',
  'and',
  'or',
  'is',
  'are',
  'do',
  'does',
  'how',
  'what',
  'why',
  'when',
  'where',
  'which',
  'can',
  'about',
  // de
  'der',
  'die',
  'das',
  'ein',
  'eine',
  'und',
  'oder',
  'wie',
  'was',
  'warum',
  'ist',
  'sind',
  'wird',
  'für',
  'mit',
  'über',
  // zh (whole tokens after splitting; also stripped as substrings below)
  '的',
  '了',
  '吗',
  '呢',
  '是',
  '有',
  '和',
  '或者',
])

// zh function phrases stripped as substrings (zh has no spaces, so token-based filtering misses them).
const ZH_PHRASES = ['怎么', '如何', '什么', '为什么', '有没有', '能不能', '请问', '哪些', '哪个']

function keywordVariant(question: string): string {
  let q = question
  for (const p of ZH_PHRASES) {
    q = q.split(p).join(' ')
  }
  const kept = q
    .split(/[\s,，、。？?！!;；:：()（）]+/)
    .filter((w) => w.length > 0 && !STOPWORDS.has(w.toLowerCase()))
  return kept.join(' ').trim()
}

// The criterion the HTTP boundary (KbController.ask, DiagramAssistService) uses to reject **before
// the stream is opened**. It is not a second set of rules but the name of the one rule this module
// has: a question for which `queryVariants` produces not a single variant is exactly a question
// that cannot be searched here. Writing `trim().length` once in each of the two places is where the
// drift begins — as soon as the retrieval side changes the lower bound, the copy at the boundary
// keeps letting things through, and the 500 comes back unchanged.
export function hasSearchableQuestion(question: string): boolean {
  return queryVariants(question).length > 0
}

export function queryVariants(question: string): string[] {
  const original = question.trim()
  const out: string[] = []
  const seen = new Set<string>()
  // `min` is the whole content of this boundary: the **original question** is taken as the user
  // asked it, even if it is only one character (a single Han character can be a complete search
  // term, and this repository is trilingual en/de/zh); **derived variants** (clause splitting,
  // keyword form) still require ≥2 — those are fragments the user never asked, and a one-character
  // fragment only pulls unrelated documents in. The two used to share ≥2, so a single-character
  // question produced not one variant, and multiQuerySearch then dereferenced an empty array.
  const push = (q: string, min = 2) => {
    const key = q.toLowerCase()
    if (q.length >= min && !seen.has(key) && out.length < MAX_VARIANTS) {
      seen.add(key)
      out.push(q)
    }
  }

  push(original, 1)
  for (const clause of original.split(/[。？?！!;；\n]+/)) {
    push(clause.trim())
  }
  push(keywordVariant(original))
  return out
}

// Merge the per-variant results: dedupe by citation (best score wins), rank by score, cap chunks per
// document for diversity, backfill leftover slots, cut to `limit`. asOf/indexVersion come from the
// first variant's result (all variants run on the same index snapshot).
//
// `degraded` is merged with `worstDegraded` — ANY sub-search reporting it makes the merged result
// report it (see that function for why "any", not "all"). This is not bookkeeping: the merged hits
// feed RetrieveThenGenerate and DiagramAssistService, and `degraded` absent is defined to mean
// "trustworthy", so rebuilding the result field-by-field without it makes the TYPE assert that a
// search behind a dead TEI was fine — and the answer generator then writes prose saying the KB has
// nothing on the subject (design 2026-08-04 §6.1, one layer up). An optional field is satisfied by
// omission, so `tsc` cannot catch this; only the explicit merge below can.
export async function multiQuerySearch(
  search: (query: string, limit?: number) => Promise<SearchResult>,
  question: string,
  limit = 8,
): Promise<SearchResult> {
  const variants = queryVariants(question)
  // Only one kind of input gets here: a question that is empty after trim. It has no searchable
  // words, so no sub-search can supply the `first` below — and `first` is the only source of
  // asOf/indexVersion. Throw a named error so that the HTTP boundary can say 400.
  if (variants.length === 0) {
    throw new BlankQuestionError()
  }
  const results = await Promise.all(variants.map((v) => search(v, limit)))

  const best = new Map<string, SearchHit>()
  for (const r of results) {
    for (const h of r.hits) {
      const prev = best.get(h.citation)
      if (!prev || h.score > prev.score) {
        best.set(h.citation, h)
      }
    }
  }
  const ranked = [...best.values()].sort((a, b) => b.score - a.score)

  const perDoc = new Map<string, number>()
  const picked: SearchHit[] = []
  const overflow: SearchHit[] = []
  for (const h of ranked) {
    const n = perDoc.get(h.via.documentId) ?? 0
    if (n < PER_DOCUMENT_CAP) {
      perDoc.set(h.via.documentId, n + 1)
      picked.push(h)
    } else {
      overflow.push(h)
    }
  }
  const hits = [...picked, ...overflow].slice(0, limit)

  const first = results[0]
  const degraded = worstDegraded(results.map((r) => r.degraded))
  return {
    query: question,
    asOf: first.asOf,
    indexVersion: first.indexVersion,
    hits,
    // Merged the same way and for the same reason as `degraded` above. `any`, not `all` — the field
    // reports whether this search cost a rerank, so one variant that spent one makes the merged
    // result one that cost something. A literal `false` here would be the very confusion the field
    // was made required to prevent: "nobody filled this in" and "this genuinely spent nothing"
    // reading as the same value. What the sub-searches actually cost is the `search` callback's
    // business, not this function's — both of today's callers hand it a KbSearchService, which
    // spends a rerank call whenever one is configured.
    reranked: results.some((r) => r.reranked),
    ...(degraded ? { degraded } : {}),
  }
}
