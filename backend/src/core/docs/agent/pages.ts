import { pageOfWikiDocumentId } from '../../kb/write/write-corpus'
import type { PageFacts } from '../../kb/front-matter'
import type { ContractKbDocument } from '../../kb/kb-read'
import type { SearchHit } from '../../kb/kb-shape'

// The fetch step between `coverageOf` and the `documented` outcome, and the ONE impure piece of the
// knowledge base check.
//
// WHY IT IS ITS OWN STEP. A `SearchHit` carries a `snippet`: one chunk, flattened to a single line
// and cut to 500 characters (`search-hit.ts`). "The agent returns the existing documentation"
// (`UC-DOCAG-2`) answered with a 500-character prefix is a green claim that proves nothing, and a
// user who reads a truncated page and answers "that is enough" has judged something the knowledge
// base does not contain. So the hit is a pointer and this step follows it.
//
// WHAT IS UNTESTED AGAINST PRODUCTION DATA, recorded rather than assumed: no source reader ingests
// a wiki yet (`write-corpus.ts`), so no `wiki:` document exists in any store today. Every target
// resolved below is exercised by fixtures only, and in a live deployment `target` is absent for
// every page until a wiki reader exists.

export interface AgentPage {
  documentId: string
  title: string
  url: string
  // The page as the store holds it, in its own source language.
  content: string
  // What the page declares about itself in its front matter. A FIELD rather than something a reader
  // parses out of `content`, because the two producers of an `AgentPage` hold the record in two
  // different places: a page read out of the knowledge base carries it on the read contract, since
  // the ingest strips the block before it chunks (`kb-read.ts`), while a page read out of the write
  // corpus or off a draft still carries the block as text. Every reader of the record asks this
  // field, so neither producer's shape decides what a reader sees.
  //
  // Absent means the page declares nothing. It is never evidence of a page whose record is broken:
  // that distinction lives in `ParsedPage.malformed` and does not survive the store.
  facts?: PageFacts
  // The (wiki, page path) pair a draft would be written against. ABSENT is a normal answer, not a
  // failure: a hit can name a Confluence document, which is documentation the agent
  // returns and a page this write path cannot edit. The caller that forms a draft is the one that
  // has to care, and it can see which pages carry one.
  target?: { wiki: string; path: string }
}

// The narrow slice of `KbReadService` this step needs. Narrow on purpose: the service takes a
// store, a search service and a visibility service, and a test that had to build all three to
// assert a snippet is not a page would be a test about wiring.
export interface PageReader {
  getDocument(id: string, username: string): Promise<ContractKbDocument | undefined>
}

// The FIRST wiki that claims the id wins, which is `comparableWikis`' own rule for the same
// question ("a general wiki whose path is a prefix of the project's is resolved in favour of the
// wiki the chain actually writes"). `pageOfWikiDocumentId` is reused rather than re-spelled here:
// a wiki is a GitLab project path and can contain a slash, so splitting an id at its first slash
// answers the wrong wiki and the wrong page path for exactly those wikis.
function targetOf(
  documentId: string,
  wikis: readonly string[],
): { wiki: string; path: string } | undefined {
  for (const wiki of wikis) {
    const path = pageOfWikiDocumentId(wiki, documentId)
    if (path !== null) return { wiki, path }
  }
  return undefined
}

/**
 * Resolves the hits of one search to the pages behind them, in rank order and without repeats.
 *
 * `username` is the person the pages are read FOR: `getDocument` filters by visibility, so a page
 * the asking user may not see never reaches them through this agent. A hit the reader does not
 * answer for is dropped rather than replaced by its snippet, because a truncated page presented as
 * the documentation is the one outcome this function exists to prevent.
 *
 * Sequential rather than parallel: a search returns five hits by default, and a burst of store
 * reads buys nothing at that size while costing the plain order the loop gives.
 */
export async function pagesOf(
  hits: readonly SearchHit[],
  read: PageReader,
  username: string,
  wikis: readonly string[],
): Promise<AgentPage[]> {
  const pages: AgentPage[] = []
  const seen = new Set<string>()

  for (const hit of hits) {
    const documentId = hit.via.documentId
    // Several chunks of one page are several hits. The user is shown a page once.
    if (seen.has(documentId)) continue
    seen.add(documentId)

    const document = await read.getDocument(documentId, username)
    if (document === undefined) continue

    pages.push({
      documentId,
      // The same fallback chain `toHit` uses, so a page is named identically wherever it appears.
      title: document.title.en || document.title.de || document.title.zh || documentId,
      url: document.url,
      // Only the source language is ever authoritative in this contract (`kb-read.ts`), and a
      // translated body is not the page a draft edits.
      content: document.body[document.sourceLang] ?? '',
      // Off the contract and never out of the body: the body reaching here has had its front matter
      // stripped by the ingest, so parsing it would answer "declares nothing" for every page there
      // has ever been.
      ...(document.facts === undefined ? {} : { facts: document.facts }),
      target: targetOf(documentId, wikis),
    })
  }

  return pages
}

// The pages in hand this write path cannot address, which is every page carrying no `target`.
//
// ITS OWN FUNCTION rather than a filter at each call site, because two lanes ask this one question
// and act on it differently. A change to what such a page SAYS cannot be made here at all, so the
// person is told where to make it; an ADDITION beside it is drafted into a wiki this path does
// hold, as a delta that links to the page rather than repeating it. Both readings start from this
// list, so neither can come to its own answer about which pages are out of reach.
export const foreignPages = (pages: readonly AgentPage[]): AgentPage[] =>
  pages.filter((page) => page.target === undefined)

// The source half of a document id, which is the scheme in front of the first colon: `gitlab:`,
// `confluence:`, `wiki:`. It is the only part of an id this package may read as a name. Where the
// project ends and the page path begins is a question only the reader of that source can answer,
// which is the ambiguity `pageOfWikiDocumentId` exists for, so the SOURCE is named off the id here
// and the PAGE is named by its title and its link, which the store answers for every document.
//
// An id with no scheme answers a plain noun rather than an empty string. Nothing produces one
// today, and a sentence reading "the page lives in : ..." would be worse than one that is vague.
export function sourceOfDocumentId(documentId: string): string {
  const colon = documentId.indexOf(':')
  return colon > 0 ? documentId.slice(0, colon) : 'the knowledge base'
}

/**
 * The pages named so that a person can go and open them: one line each, with the source, the title
 * and the link.
 *
 * THE LINK IS WHAT MAKES THE LINE WORTH PRINTING. A page this write path cannot edit is a page the
 * person has to edit themselves, and a document id is this system's address for it rather than the
 * page's own. The id stands in where the store holds no url, which is what a corpus page carries
 * (`DocAgentService.wikiPages` leaves it empty rather than inventing one).
 */
export function namedPages(pages: readonly AgentPage[]): string {
  return pages
    .map((page) => {
      const where = page.url.trim() === '' ? page.documentId : page.url
      return `- ${sourceOfDocumentId(page.documentId)}: "${page.title}" (${where})`
    })
    .join('\n')
}
