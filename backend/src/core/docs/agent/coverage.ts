import type { SearchResult } from '../../kb/kb-shape'

// "The agent checks the knowledge base first. The result of that check decides the next step"
// (`UC-DOCAG-2`). This is HALF that check, and it is pure: the search already ran, and what remains
// is reading its result honestly.
//
// The other half is `relevance.ts`, and the split is worth stating because `documented` below reads
// like a complete answer and is not one. This file can see that the search ran and that it returned
// something; it cannot see whether the something is the topic, because a hit count carries no such
// information. The retrieval beneath it ranks two legs and cuts at `limit` with no threshold
// anywhere, so every query gets its top N. `documented` therefore means "there is something to
// judge", and the judging happens one step later.

// THREE ANSWERS AND NOT TWO, and the third is the reason this function exists at all.
//
// `not-documented` is a claim about the world: the knowledge base holds nothing on this topic. A
// search that could not run supports no such claim, and `SearchResult.degraded` is the field that
// says so: "The reason why this search is not trustworthy. Absent = the result is trustworthy"
// (`kb-shape.ts`). Reporting `not-documented` there is the failure mode that file calls the most
// severe of its design: an unattended harness that cannot tell "the spec does not say so" from
// "the spec could not be read" goes on working with the confidence of "I looked it up".
//
// Here that failure costs more than a wrong answer. `not-documented` is the row that sends the
// agent to analyze code and draft a page, so a degraded search would write a second page about a
// topic the knowledge base already covers, and `UC-KNOW-2` calls a copy across layers a defect.
export type Coverage = 'documented' | 'not-documented' | 'cannot-look'

export function coverageOf(result: SearchResult): Coverage {
  // The degradation is read BEFORE the hits, and a degraded search with hits is still
  // `cannot-look`. The hits it returned are real, but they are a subset of unknown size: the merge
  // rule in `kb-shape.ts` reports a degradation as soon as ONE leg could not be read, precisely
  // because the union is then no longer readable as "everything there is". Returning those hits as
  // `documented` would let the too-thin row draft an addition against half a corpus.
  if (result.degraded !== undefined) return 'cannot-look'

  return result.hits.length > 0 ? 'documented' : 'not-documented'
}
