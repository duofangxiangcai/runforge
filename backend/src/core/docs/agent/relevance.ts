import type { AgentPage } from './pages'
import { parseFencedJson } from '../../util/fenced-json'

// Whether the pages the search returned actually document the topic (`UC-DOCAG-2`).
//
// WHY THIS EXISTS BESIDE `coverage.ts` RATHER THAN INSIDE IT. `coverageOf` reads the SEARCH: it
// separates "the search could not run" from "the search ran", and it counts the hits. That count
// was then read as the use-case's condition, which is written as "the knowledge base already
// documents that topic" and is a statement about the pages, not about their number. The retrieval
// cannot supply it: `hybridSearchCandidates` ranks two legs and cuts at `limit`, with no threshold
// anywhere, so a query about a topic the corpus has never heard of still comes back with the top N
// least-unrelated chunks. MEASURED, against the running backend: "write a page containing a cake
// recipe" answered with four pages about product line variants, a prune agent and a table of
// contents, and the request ended there, because a hit count above zero meant documented.
//
// The fused score cannot rescue the count either. Reciprocal-rank fusion sums `1/(60 + rank)` per
// leg, so `SearchHit.score` carries a RANK and never a similarity; a threshold on it would compare
// positions, not closeness. What is left is a reading, which is what this module asks for.
//
// It also removes the answer the user complained about first. The `documented` row used to hand
// back whole pages and a follow-up question, so a person who wrote to an agent received a pile of
// documents to search through themselves. The same call that judges relevance says what the
// relevant pages cover, and that sentence leads the outcome.
//
// The model call is a PARAMETER of the caller, not a port held here, for the reason
// `guideline-gate.ts` gives about its own: this file stays pure, every branch is exercised over a
// fixture, and the impure half lives in `DocAgentService`.

export interface Relevance {
  // The offered pages that really document the topic, in the order they were offered.
  pages: AgentPage[]
  // What those pages cover, in the agent's own words. Empty exactly when `pages` is empty.
  summary: string
}

// Thrown rather than answered, and the direction is the point. An unreadable judgement read as
// "nothing is relevant" would send the agent off to analyze code and draft a page about a topic the
// knowledge base may already cover, and `UC-KNOW-2` calls a copy across layers a defect. Read as
// "everything is relevant" it would hand back the page dump this module exists to remove. So the
// caller converts it into the `model-gave-up` outcome: nothing is written, and the person is told
// why and can ask again. Not `unavailable`, which would send an operator after a binding that is
// fine: the search ran, and what could not be read is one model answer. That is
// `guideline-gate.ts`'s reasoning about ITS unreadable answer, and the cost here is the same one: a
// refusal stops a request a person made.
export class UnreadableRelevanceError extends Error {
  constructor(detail: string) {
    super(detail)
    this.name = 'UnreadableRelevanceError'
  }
}

export const UNREADABLE_RELEVANCE_DETAIL =
  'the knowledge base check answered in a form this harness cannot read, so I cannot tell whether ' +
  'this topic is already documented; nothing was written'

/**
 * Reads one relevance answer against the pages it was shown.
 *
 * `offered` is the list the prompt rendered, and it is the only vocabulary the answer may use: a
 * document id nobody offered makes the whole answer unreadable, the way `rerankCandidates` throws
 * when a reranker returns a hit it was never given. An answer about another document is not a worse
 * answer, it is an answer to another question, and the ids that ARE known would then read as a
 * verdict on the pages actually shown.
 *
 * With nothing offered there is nothing to judge and no call was made, so the raw text is not read
 * at all.
 */
export function readRelevance(raw: string, offered: readonly AgentPage[]): Relevance {
  if (offered.length === 0) return { pages: [], summary: '' }

  const parsed = parseFencedJson(raw)
  if (!parsed || typeof parsed !== 'object') {
    throw new UnreadableRelevanceError('the answer was not one JSON object')
  }

  const answer = parsed as { documents?: unknown; summary?: unknown }
  if (!Array.isArray(answer.documents)) {
    throw new UnreadableRelevanceError('"documents" was not a list')
  }
  if (typeof answer.summary !== 'string') {
    throw new UnreadableRelevanceError('"summary" was not a string')
  }

  const known = new Set(offered.map((page) => page.documentId))
  const named = new Set<string>()
  for (const id of answer.documents) {
    if (typeof id !== 'string') {
      throw new UnreadableRelevanceError('a document id was not a string')
    }
    if (!known.has(id)) {
      throw new UnreadableRelevanceError(`the answer named a document nobody offered: ${id}`)
    }
    named.add(id)
  }

  const pages = offered.filter((page) => named.has(page.documentId))
  const summary = answer.summary.trim()
  // Pages with nothing said about them is the page dump again, one field further along. The
  // `documented` outcome owes the user a sentence, so half an outcome is unreadable rather than
  // returned. The mirror case is not an error: nothing relevant and nothing said is complete,
  // because the caller renders no summary on that row.
  if (pages.length > 0 && summary === '') {
    throw new UnreadableRelevanceError('pages were named with nothing said about them')
  }

  return { pages: [...pages], summary }
}
