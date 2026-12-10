import { wikiDocumentId } from '../../kb/write/write-corpus'
import type { SearchHit } from '../../kb/kb-shape'
import type { CorpusPage, Layer } from '../../kb/write/write-shapes'

// `UC-DOCAG-5`, first scenario: "the agent identifies every location that holds the information".
// EVERY is the word this file answers to, and it is why there are two passes rather than one.
//
//   * The ranked search finds a location that says the same thing in other words, and it is the
//     only pass that reaches another store at all (`gitlab:`, `confluence:`). It is
//     also scored and capped, so the copy that ranks below the cut is the one it silently drops.
//   * The corpus read is exhaustive over the wikis a draft is compared against, and literal. It
//     finds the copy the search ranked away, and it finds nothing that is worded differently.
//
// Neither pass is a superset of the other, so the union is the answer and the two are kept apart in
// `foundBy` rather than merged into one anonymous list: a location only the literal pass found is
// weaker evidence, and the person reading the report is entitled to see which is which.
//
// WHICH WIKIS THE SECOND PASS READS is not decided here. The caller hands the pages in, and it
// reads them as `corpus.pages(comparableWikis(wiki, generalWiki))`, which is the draft's own wiki
// plus the general wiki. `write-corpus.ts` states the whole argument for that pair, and the half
// that matters to a removal is its last one: "A project page that merely restates a general rule is
// a defect, not emphasis". Both halves of such a pair are locations of one piece of information,
// and a removal that sees one of them ends nothing.
//
// **The honest limit, which is the same one `write-corpus.ts` records.** No source reader ingests a
// wiki yet, so in a deployment today `pages()` answers an empty list and the second pass finds
// nothing at all. It is exercised by fixtures only. The first pass works today, which is the
// direction that matters least: it is the one that misses copies.
//
// Pure, and the degraded question is deliberately not asked here. Hits are handed in, not a
// `SearchResult`, because "the search could not be trusted" is one decision for the whole request
// and `coverageOf` owns it. A removal never reaches this function on a degraded search.

export interface DocLocation {
  // The store's identity for the place. A wiki page is `wiki:<wiki>/<path>`, which is what lets a
  // hit and a corpus page be recognised as one location rather than counted twice.
  documentId: string
  title: string
  // The wiki page this location IS, when it is one. Absent for a location in another store, and
  // the absence is load-bearing rather than cosmetic: a chain is one wiki, so a location with no
  // page here is a place this agent cannot draft a removal for and has to report instead.
  page?: { wiki: string; path: string; layer: Layer }
  // Which pass found it. A location both passes found is `search`, because the ranked hit is the
  // stronger of the two answers and the second pass adds nothing to it.
  foundBy: 'search' | 'corpus'
}

const pageFieldsOf = (page: CorpusPage): DocLocation['page'] => ({
  wiki: page.wiki,
  path: page.path,
  layer: page.layer,
})

export function locationsOf(
  hits: readonly SearchHit[],
  corpusPages: readonly CorpusPage[],
  topic: string,
): DocLocation[] {
  // The corpus pages are the authority on which wiki page a document id names, so the id is never
  // parsed back into a (wiki, path) pair here. `pageOfWikiDocumentId` would need the wiki it is
  // asking about anyway, and a second parse is a second place for the two to disagree.
  const pageById = new Map<string, CorpusPage>()
  for (const page of corpusPages) {
    const id = wikiDocumentId(page.wiki, page.path)
    if (!pageById.has(id)) pageById.set(id, page)
  }

  const locations: DocLocation[] = []
  const taken = new Set<string>()

  for (const hit of hits) {
    const id = hit.via.documentId
    // One DOCUMENT is one location. A search returns chunks, and three chunks of one page are one
    // place a reader goes, so listing them separately would report a cost three times over.
    if (taken.has(id)) continue
    taken.add(id)
    const page = pageById.get(id)
    locations.push({
      documentId: id,
      title: hit.title,
      // Spread rather than assigned, so a location outside the wikis carries NO `page` key instead
      // of a key holding undefined, for the reason `draft.ts` gives about its own `review` field.
      ...(page === undefined ? {} : { page: pageFieldsOf(page) }),
      foundBy: 'search',
    })
  }

  const needle = topic.trim().toLowerCase()
  // An empty needle is in every page, so an empty topic would report both whole wikis as locations
  // of the information and the report would then claim a removal touches everything. The search
  // half is kept, because those hits were found by something other than this needle.
  if (needle === '') return locations

  for (const page of corpusPages) {
    const id = wikiDocumentId(page.wiki, page.path)
    if (taken.has(id)) continue
    if (!page.content.toLowerCase().includes(needle)) continue
    taken.add(id)
    // The path is the title of a page nobody ranked: there is no hit to take a title from, and the
    // path is what a person opens.
    locations.push({
      documentId: id,
      title: page.path,
      page: pageFieldsOf(page),
      foundBy: 'corpus',
    })
  }

  return locations
}
