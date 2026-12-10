import type { KbDocument } from '../kb-shape'
import type { KbStore } from '../kb-store'
import { corpusPageOfDocument } from './event-checks'
import { layerOf, type LayerRule } from './layer'
import type { CorpusPage } from './write-shapes'

// The one reader of a stored wiki page (WP-39.6): D3's corpus input, which is what the duplicate
// check compares a draft against, and the single landed page D7's backstop judges.
//
// It is a port rather than a direct store read inside the gate for the reason `write-shapes.ts`
// gives about `CorpusPage`: every check stays a pure function and "the one store read happens in
// the service that assembles this". This file is that one read, and nothing else in the write path
// talks to `KbStore` any more: `wiki-event.service.ts` used to hold its own and is the reason for
// the paragraph above `KbStoreWriteCorpus.pageOf`.
//
// **A wiki reader now exists**, and what it changed is worth stating precisely, because this file
// used to record the opposite. `gitlab-wiki-source-reader.ts` ingests GitLab wikis as the `wiki`
// source and writes exactly the ids the two functions below parse, so in a deployment that sets
// `KB_GITLAB_WIKIS` the duplicate check of `UC-KNOW-28` and the event backstop of `UC-KNOW-22` read
// what is actually on the wiki. Not a line of this file changed for it, which is the claim it made
// while it was only a seam.
//
// TWO CONDITIONS STILL MAKE THE ANSWERS EMPTY, and each one looks exactly like a wiki nobody has
// ever edited:
//
//   * a deployment that does not configure the reader ingests no wiki page at all, so `pages()`
//     returns an EMPTY LIST and `page()` answers undefined for every page — the state this file
//     described for every deployment before the reader existed;
//   * a wiki the reader does not LIST is a wiki whose pages are not in the store, so a draft is
//     compared against nothing of it. `comparableWikis` below asks for the draft's own wiki and the
//     general one, so a deployment whose `KB_WRITE_GENERAL_WIKI` names a wiki absent from
//     `KB_GITLAB_WIKIS` reads the cross-wiki half of the duplicate check as empty — the same silent
//     miss the paragraph above `comparableWikis` describes for the un-namespaced wiki name, reached
//     by the other route.
//
// The empty answers stay deliberately not an error, for the reason they always were: the gate reads
// the corpus on every draft and the backstop on every event, so a refusal here would take the whole
// write path down for a configuration gap.

// THE ONE READER of a stored wiki page, for both of its callers. `pages()` is the corpus the
// duplicate check of `UC-KNOW-28` compares a draft against, and `page()` is the single page the
// event backstop of `UC-KNOW-22` judges after a write landed. They sit on ONE port because they are
// one question asked twice, and because the two used to be answered in two files that disagreed:
// see the note above `KbStoreWriteCorpus.pageOf` for what that cost.
export interface WriteCorpusPort {
  // A LIST of wikis and not one, because the duplicate pairs the layer architecture worries about
  // most sit in DIFFERENT wikis: the general rules and the global memory page live in the general
  // wiki, and each project's L2, L3 and L5 pages live in that project's own wiki
  // (`docs/knowledge-layers.md`, "General wiki or project wiki"). A project page that merely
  // restates a general rule is "a defect, not emphasis" there and a copy across layers is a defect
  // in `UC-KNOW-2`, so a corpus read bound to the ONE wiki the chain writes could not see either
  // side of the case the architecture worries about most. Which wikis one draft is compared against
  // is `comparableWikis` below, so no caller decides it for itself.
  pages(wikis: readonly string[]): Promise<CorpusPage[]>
  // Absent when the store holds no live page under that path. Undefined and not an empty page: an
  // empty page passes every check that reads its text, so a caller has to be able to tell "there is
  // nothing to check" from "checked and clean".
  //
  // ONE wiki here rather than a list, and the asymmetry with `pages` is the use-case: the event
  // backstop knows which page the platform fired an event for and needs that page and no other,
  // while the duplicate check needs everything a drafted line could already be sitting on.
  page(wiki: string, path: string): Promise<CorpusPage | undefined>
}

// The injection token, a symbol whose description is its own name so a Nest resolution error reads
// as `Nest can't resolve WRITE_CORPUS` rather than naming an anonymous symbol (the reason
// `doc-review.port.ts:9-11` gives for its own token).
export const WRITE_CORPUS = Symbol('WRITE_CORPUS')

// What a wiki page's document id starts with. A page is `wiki:<wiki>/<page path>`, and the prefix is
// held as one constant so the wiki reader that writes these ids and this reader that parses
// them cannot spell it two ways. Exported with the two functions below because a second spelling
// anywhere makes the corpus empty and the backstop silent, and both of those failures look exactly
// like a wiki nobody has ever edited.
export const WIKI_ID_PREFIX = 'wiki:'

// The document id of one wiki page. Built from the (wiki, path) PAIR and never searched for, which
// is what binds a lookup to one wiki: a chain is bound to one wiki (plan 5.1 point 4) and
// `memory.md` is a page of every project wiki, so a reader that matched a path across wikis would
// hand the backstop a different page than the one that landed. Nothing is normalised here, for the
// reason `layer.ts:23-27` gives about `..`: a path that tries to climb out of its wiki matches no
// stored id at all, which is the closed direction.
export function wikiDocumentId(wiki: string, page: string): string {
  return `${wikiDocumentPrefix(wiki)}${page}`
}

// The id prefix every page of one wiki carries (the trailing slash included, so `a/b` never
// matches the pages of `a/bc`). An id equal to the prefix names the wiki, not a page.
export function wikiDocumentPrefix(wiki: string): string {
  return `${WIKI_ID_PREFIX}${wiki}/`
}

// The page path inside the requested wiki, or `null` for an id that names no page of it. Three
// rejections, and each one matters:
//
//   * a document of another source (`gitlab:`, `confluence:`) carries no wiki page at all,
//   * a page of ANOTHER wiki is not this wiki's page, and
//   * `wiki:<wiki>` and `wiki:<wiki>/` name the wiki itself rather than a page in it. An empty path
//     reaching the corpus would give the duplicate check a page whose (wiki, path) matches nothing,
//     and that pair is what it uses to decide a page is not compared against itself
//     (`checks/literal-duplicate.ts:114-116`).
//
// The REQUESTED wiki's own prefix is matched rather than the id split at its first slash, and that
// is the one design choice in this file: a wiki is a GitLab project path, so it can itself contain a
// slash, and a blind split would answer the wrong wiki and the wrong page path for exactly those
// wikis. With the wiki known, everything after its prefix is the page path.
//
// The SOURCE field is deliberately not consulted. `KbSource` is relaxed so a registered plugin KB
// contributes its own source id (`kb-shape.ts:14-16`), which makes the set of source values
// unenumerable; the id prefix is written by the reader and is the shape that can be checked.
export function pageOfWikiDocumentId(wiki: string, id: string): string | null {
  const prefix = wikiDocumentPrefix(wiki)
  if (!id.startsWith(prefix)) {
    return null
  }
  const path = id.slice(prefix.length)
  return path === '' ? null : path
}

// What the document id of a file the GitLab reader ingested starts with: `gitlab:<project>/<path>`
// with `.md` dropped (`gitlab-source-reader.ts`'s `idFor`).
export const GITLAB_ID_PREFIX = 'gitlab:'

// The repository path of a document the ingestion read out of the code repository of `wiki`'s
// project, or `null` for any other id. A project wiki and its repository share one GitLab project
// path, so the wiki's name is the project's. Matched on the prefix, with the same first-claim
// reading `pages()` gives a wiki whose path is a prefix of another's.
export function pathOfIngestedDocumentId(wiki: string, id: string): string | null {
  const prefix = `${GITLAB_ID_PREFIX}${wiki}/`
  if (!id.startsWith(prefix)) {
    return null
  }
  const path = id.slice(prefix.length)
  return path === '' ? null : path
}

// WHICH WIKIS ONE DRAFT IS COMPARED AGAINST. The draft's own wiki, plus the general wiki when the
// two differ. One function, called from both runs of the checks (the draft chain in
// `write-gate.service.ts` and the event backstop in `wiki-event.service.ts`), because a corpus the
// gate reads and the backstop does not is a page the gate refuses and the backstop clears: the
// corpus calls the second run "the backstop and not the gate"
// (know-knowledge-and-context-architecture.md:644-645) rather than a second opinion.
//
// WHY THE GENERAL WIKI IS IN THE LIST. The layer architecture splits by reach, not by layer:
// `general-wiki` "carries what applies to every project" and "a project's own wiki carries what is
// specific to that project" (`docs/knowledge-layers.md`, "General wiki or project wiki"). It then
// names the failure this list exists for: "A project page that merely restates a general rule is a
// defect, not emphasis", which `UC-KNOW-2` states for every layer. Both halves of that defect are
// wiki pages, they sit in two DIFFERENT wikis by design, and while the corpus read was bound to the
// one wiki a chain writes, no read could see both sides of it.
//
// **THE NAME OF THE GENERAL WIKI IS A TRAP, and this is the honest version of it.** `layer.ts`
// exports `GENERAL_WIKI` as the bare name `general-wiki`, while the `wiki` this write path passes
// around is a GitLab project path WITH ITS NAMESPACE: `git-workspace.ts` builds
// `<baseUrl>/<wiki>.wiki.git` from it, and a deployment therefore addresses the general wiki as
// something like `workbench-demo/general-wiki`. The two do not match, and a fix that simply compared the
// constant would ask the store for a wiki no ingested id ever names: the cross-wiki read would come
// back EMPTY and be indistinguishable from a general wiki with nothing in it. So the general wiki is
// a configured value (`KB_WRITE_GENERAL_WIKI`, read in `kb-write.module.ts` and defaulted to
// `GENERAL_WIKI`), and until a deployment sets it to the name its own store uses, the cross-wiki
// half of the duplicate check finds nothing. Saying so is the point rather than a caveat: a silent
// empty read is exactly the defect this function was written to end.
//
// **WHAT THIS DOES NOT CLOSE.** `checkLiteralDuplicate` only flags a line it finds in a DIFFERENT
// layer, because the corpus reads "one token in two layers is one finding"
// (know-knowledge-and-context-architecture.md:808-809) and a repetition inside one layer is a
// wording matter with no canonical-copy question behind it. So a general L3 guideline and a project
// L3 guideline carrying the same rule are still NOT flagged, even though both pages are now in the
// corpus and read on every draft. That pair is precisely what `docs/knowledge-layers.md` calls out
// twice: as the project page that "merely restates a general rule", and as "The same rule appearing
// in two project wikis is the signal that it was never project specific. It moves up into
// `general-wiki`, and the projects drop their copies." NO CHECK IN THIS PACKAGE COVERS IT. The
// weight on it is the forced human confirmation every L3 change carries (`UC-KNOW-12`), and closing
// it would be a change to the check's layer rule rather than to this list.
export function comparableWikis(wiki: string, generalWiki: string): string[] {
  // The draft's own wiki FIRST, and the order is load-bearing rather than cosmetic: `pages()` reads
  // one document as a page of the first wiki that claims it, so a general wiki whose path is a
  // prefix of the project's (or the other way round) is resolved in favour of the wiki the chain
  // actually writes.
  //
  // Collapsed to one entry when the two are equal, which is the normal case for a draft in the
  // general wiki itself. Not merely tidier: the same wiki twice would put every one of its pages in
  // the corpus twice, and the duplicate check emits one finding per other page on purpose, so the
  // agent would be handed the same canonical-copy question two times. `pages()` deduplicates as
  // well, and the two guards are deliberate: this one is the meaning of the list, that one is the
  // invariant of the port.
  return wiki === generalWiki ? [wiki] : [wiki, generalWiki]
}

export class KbStoreWriteCorpus implements WriteCorpusPort {
  // The rule table is threaded through rather than defaulted inside `layerOf` calls here, so the
  // configured table and the one the gate classifies with are the SAME table. Two tables would let
  // the duplicate check compare a drafted L3 page against a corpus page it believes is L5, and the
  // "two pages inside one layer are not this check's business" skip
  // (`checks/literal-duplicate.ts:120-122`) would then stop skipping, or start skipping what it
  // should compare.
  constructor(
    private readonly store: KbStore,
    private readonly rules?: readonly LayerRule[],
  ) {}

  // The pages of SEVERAL wikis, in ONE store pass. The loop is documents on the outside and wikis on
  // the inside deliberately: `liveDocuments()` hands over the whole live index, so a read per wiki
  // would walk that index once per wiki for a list this port can walk once. Two wikis is what
  // `comparableWikis` asks for today, and the shape does not get more expensive if a deployment ever
  // compares against more.
  //
  // The ORDER is the store's document order, unchanged by the list: a page of the general wiki sits
  // where its document sits and not in a second block after the project's pages. That matters
  // because the duplicate check's finding order is part of its contract ("drafted page order, then
  // line order within the page, then corpus page order", `checks/literal-duplicate.ts`), so a caller
  // can diff two runs.
  async pages(wikis: readonly string[]): Promise<CorpusPage[]> {
    // Deduplicated, because one wiki named twice would put the same page in the corpus twice, and a
    // doubled corpus page is a DOUBLED FINDING: the duplicate check emits one finding per other page
    // ("the same line sitting in two other layers is two separate canonical-copy questions",
    // `checks/literal-duplicate.ts`), so it cannot tell one page listed twice from two pages. The
    // caller is not trusted with this even though `comparableWikis` already collapses the equal case:
    // the collapse is one function's behaviour and this is the invariant of the list.
    const wanted = [...new Set(wikis)]
    const pages: CorpusPage[] = []

    // `liveDocuments()` already excludes tombstoned rows (`kb-index.ts:62-66`), which is the
    // behaviour this port wants rather than one it works around: a deleted page is nothing for a
    // draft to be a duplicate of, and comparing against one would send an agent to reconcile a
    // canonical copy that no longer exists.
    for (const document of await this.store.liveDocuments()) {
      const page = await this.firstPageOf(document, wanted)
      if (page !== null) {
        pages.push(page)
      }
    }
    return pages
  }

  // The corpus page one live document is, read through the FIRST wiki of `wanted` that claims it,
  // or null when no wiki claims it or the store lost it between the two reads.
  private async firstPageOf(
    document: KbDocument,
    wanted: readonly string[],
  ): Promise<CorpusPage | null> {
    for (const wiki of wanted) {
      const path = pageOfWikiDocumentId(wiki, document.id)
      // `UC-KNOW-21`: the documents ingested from the wiki's own code repository are corpus too,
      // because a wiki page that copies one by hand is the second copy the ingestion exists to
      // prevent. ponytail: one `get` per ingested document of the project on every draft, like
      // the wiki pages below; a batched chunk read is the upgrade if a project ingests thousands.
      const ingested = path === null ? pathOfIngestedDocumentId(wiki, document.id) : null
      if (path === null && ingested === null) {
        continue
      }
      // `liveDocuments()` carries no chunk bodies in production (`PgVectorKbStore.liveDocuments()`
      // answers `this.rowToDoc(r, [])` by design -- see its own comment, "the browse/getDocument
      // read path, no chunk bodies, the consumers of this method render/browse titles, they don't
      // need chunk content"), while `pageOf` below reconstructs the page's text from
      // `document.chunks`. So the matched document is re-read through `get()`, which DOES load the
      // chunk rows, rather than assumed to already carry them.
      //
      // This is one extra store round trip per WIKI PAGE the corpus wants, not per document of the
      // whole live index: the `path === null` check above already discarded every document that is
      // not a page of one of `wanted`'s wikis (every GitLab file, Confluence page,
      // ...) before this line runs, and a deployment's write-governed wikis are a small slice of a
      // corpus next to those. Acceptable for the volumes this port serves (a chain's own wiki plus
      // the general one, read on every draft and every landed event) -- a corpus of thousands of
      // wiki pages would want a batched chunk read instead, which is a change to `KbStore` itself.
      //
      // A store that lost the document between the two reads (a concurrent tombstone) answers
      // `undefined`; the page is skipped rather than built from a stale, chunk-less copy -- the
      // same "nothing to be a duplicate of" treatment a tombstoned page already gets above.
      const withChunks = await this.store.get(document.id)
      if (!withChunks) {
        return null
      }
      // ONE document is ONE corpus page: see the note below the loop.
      return path !== null
        ? this.pageOf(withChunks, wiki, path)
        : {
            ...corpusPageOfDocument(withChunks, { wiki, page: ingested ?? '', layer: 'L5' }),
            ingested: true,
          }
    }
    // ONE document is ONE corpus page, and the FIRST wiki of the list that claims it wins. Two
    // wikis can both claim one id when one wiki's path is a prefix of the other's, which is a
    // real shape rather than a curiosity: a wiki is a GitLab project path, so `example` and
    // `workbench-demo/general-wiki` would read `wiki:workbench-demo/general-wiki/memory.md` as two different
    // pages of two different wikis. Emitting both would hand the duplicate check the same page
    // under two identities, and the check skips a page against ITSELF by (wiki, path)
    // (`checks/literal-duplicate.ts:114-116`) -- so the second identity would not be skipped and
    // a drafted page would be reported as a duplicate of itself. `comparableWikis` puts the
    // chain's own wiki first, which makes that reading the one that stands.
    return null
  }

  // One page of one wiki, for the event backstop: it knows which page the platform fired an event
  // for and needs that page and no other.
  //
  // A single `get` rather than a scan of `pages()`, and the difference is not performance: the id is
  // built from the (wiki, path) pair, so the lookup cannot land in another wiki (`wikiDocumentId`
  // above). The tombstone is honoured here explicitly because `get` does not filter it the way
  // `liveDocuments()` does, and the two readers must not disagree about whether a deleted page still
  // exists: "a delete has no page left" is what makes the backstop run the bypass check alone
  // (`event-checks.ts:checkLandedPage`).
  async page(wiki: string, path: string): Promise<CorpusPage | undefined> {
    const id = wikiDocumentId(wiki, path)
    // The id this pair writes has to name a page of this wiki when it is read BACK, which is the
    // same question `pages()` asks of every stored id. It is asked through the same function rather
    // than as a separate `path === ''` guard, so the empty path and every other non-page id are
    // rejected by one rule instead of by two that can come apart.
    const named = pageOfWikiDocumentId(wiki, id)
    if (named === null) {
      return undefined
    }
    const document = await this.store.get(id)
    if (!document || document.tombstoned) {
      return undefined
    }
    return this.pageOf(document, wiki, named)
  }

  // THE ONE ASSEMBLY. Every `CorpusPage` this reader hands out is built here, so one stored document
  // cannot mean one thing to one caller and something else to another. That is not a tidiness
  // preference: this reader and `wiki-event.service.ts` used to assemble the same document
  // independently, one of them rendered the front matter back into the page and the other did not,
  // and the same stored page therefore declared its copy state and its code-path record to one
  // reader and declared NOTHING to the other.
  //
  // Two properties of the assembly, both load-bearing:
  //
  //   * The layer is derived from the PATH by `layer.ts` and never from the page's own front matter,
  //     for the reason that file states at `layer.ts:9-17`: a page that declares its own layer can
  //     declare itself out of the forced confirmation of `UC-KNOW-12`.
  //   * The declaration is rendered BACK into the content. The ingest path strips the front matter
  //     out of the chunks and carries the fields on `KbDocument.facts` (`kb-shape.ts:88-105`), so a
  //     page read back out of the store no longer carries its own declaration as text, and the
  //     mechanical checks parse a page: the copy-state check reads the block to find the silent
  //     fork of `UC-KNOW-6` ("A page that declares neither state is the silent fork this rule
  //     prevents", know-knowledge-and-context-architecture.md:146-147), and the code-path-record
  //     check reads it to find the record "Every write path to L2, L3 and L5 owes" (`:646-649`).
  //     Without the render the silent-fork finding is unreachable and the record finding fires on a
  //     page that carries its record.
  //
  // `corpusPageOfDocument` lives in `event-checks.ts` and is CALLED from here rather than copied: it
  // is a pure function over a document, and one assembly shared by the chain and the backstop is the
  // argument `checks/run-checks.ts:5-20` makes about the checks themselves. The corpus is explicit
  // that the event checks are "the backstop and not the gate"
  // (`know-knowledge-and-context-architecture.md:644-645`) rather than a second opinion, and that
  // only holds while both runs judge the same page.
  private pageOf(document: KbDocument, wiki: string, path: string): CorpusPage {
    return corpusPageOfDocument(document, {
      wiki,
      page: path,
      layer: layerOf(wiki, path, this.rules),
    })
  }
}

// The most characters of lower-layer pages one review is shown, in addition to the per-part cap
// `dataBlock` applies. A page that would pass the budget is left out; global memory sorts first.
export const LOWER_LAYER_BUDGET_CHARS = 30_000

// The lower-layer context of a review, selected from the corpus the duplicate check already reads
// (one selection, not a second one): the L1 and L3 pages other than the pages the draft itself
// changes. The corpus passed in is the overlaid one, so a changed page is excluded by its
// (wiki, path) pair rather than shown twice.
export function lowerLayerPages(
  corpus: readonly CorpusPage[],
  changed: { wiki: string; paths: readonly string[] },
): CorpusPage[] {
  const rank = (page: CorpusPage): number => (page.layer === 'L1' ? 0 : 1)
  const candidates = corpus
    .filter(
      (page) =>
        (page.layer === 'L1' || page.layer === 'L3') &&
        !(page.wiki === changed.wiki && changed.paths.includes(page.path)),
    )
    .sort(
      (a, b) => rank(a) - rank(b) || a.wiki.localeCompare(b.wiki) || a.path.localeCompare(b.path),
    )
  const picked: CorpusPage[] = []
  let used = 0
  for (const page of candidates) {
    if (used + page.content.length > LOWER_LAYER_BUDGET_CHARS) continue
    picked.push(page)
    used += page.content.length
  }
  return picked
}
