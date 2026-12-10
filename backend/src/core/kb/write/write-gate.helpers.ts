// Pure helpers of the write gate (`write-gate.service.ts`): what a draft costs the chain and the
// corpus the mechanical checks are asked about. No clock, no store and no port in any of them.
import { layerOf, type LayerRule } from './layer'
import type { CorpusPage, DiffFile, Draft, WorkspaceMaterial } from './write-shapes'

// Whether this gate would write the draft as it stands, read off the two things that stop it and
// nothing else. It answers one question, "has the harness already said no to this", and it is the
// gate's own answer rather than a second reading of `decideWrite`'s: the class, the cap and the
// grant are about the CONFIRMATION, and this is asked before one exists.
const writable = (draft: Draft): boolean =>
  draft.checks.length === 0 && draft.review?.kind === 'approved'

// Whether the next draft of a chain costs one of its rounds, given why it is being produced and what
// the chain already holds. One reader for the three costs, so the rule stays in one place while the
// three callers say only which of them they are.
export const spends = (cost: 'feedback' | 'redraft' | 'none', latest: Draft): boolean =>
  cost === 'feedback' || (cost === 'redraft' && writable(latest))

// The corpus as this draft LEAVES it, which is the only state the mechanical checks may be asked
// about.
//
// The hole this closes, and it refused the one operation the layer architecture prescribes: the
// checks used to run against the store as it stands BEFORE the write, so a draft that MOVES a rule
// from one layer to another inside one wiki was reported as a literal duplicate of the very page it
// was emptying. Moving the rule is the corpus's own remedy for a cross-layer duplicate ("Two layers
// stating contradicting rules are fixed by moving the rule into one layer",
// `docs/knowledge-layers.md` and `UC-KNOW-2`), the move is one diff because a chain is bound to one
// wiki and one confirmation (plan 5.1 point 4), and so there was no way to satisfy the check from
// inside the chain at all.
//
// Two operations, and both lists are already in hand at the one call site:
//   * a page the diff REMOVES leaves the corpus. It has no content left to check
//     (`write-shapes.ts:58-59`) and it will not be there after the write either.
//   * a page the diff MODIFIES keeps its recorded layer and gets the DRAFTED content, because what
//     the drafted pages have to be compared against is what the wiki will say, not what it says.
//
// What this deliberately does NOT do, stated here because the gap is easy to mistake for a bug:
// `checkLiteralDuplicate` compares drafted pages against the corpus only, never drafted against
// drafted, so two pages inside ONE draft that duplicate each other are not flagged by anything. The
// overlay does not change that in either direction, and it must not: adding the drafted pages to the
// corpus side would report every moved rule against its own new home. Closing that gap is a change
// to the check, and the weight for a rule that is written twice in one draft sits where the corpus
// puts it, on the forced human confirmation for every L3 change (`UC-KNOW-12`).
//
// Pure and total: it reads three lists and answers a fourth, with no clock and no store in it. The
// arguments are an object rather than three positional lists, because two lists of `CorpusPage` in
// a row are exactly the pair a caller can hand over the wrong way round, and the compiler would say
// nothing.
export function overlayDraftOnCorpus(input: {
  // The wiki the diff and the drafted pages belong to. It travels separately because a `DiffFile`
  // carries a path and no wiki (`write-shapes.ts:47-52`): the wiki of a diff is the workspace's.
  wiki: string
  corpus: CorpusPage[]
  files: DiffFile[]
  drafted: CorpusPage[]
}): CorpusPage[] {
  const removed = new Set(
    input.files.filter((file) => file.kind === 'removed').map((file) => file.path),
  )
  const rewritten = new Map(input.drafted.map((page) => [page.path, page.content]))
  const overlaid: CorpusPage[] = []
  for (const page of input.corpus) {
    // A page of another wiki is passed through untouched: this diff says nothing about it. Such a
    // page ARRIVES ON EVERY DRAFT of a project wiki now, because the corpus is read for the chain's
    // wiki and the general one (`write-corpus.ts:comparableWikis`), so this is the load-bearing
    // guard it once was only a precaution for. `memory.md` and `guidelines/node.md` are page names
    // every wiki has, and both halves would be wrong without the comparison: a project that DELETES
    // its own copy of a rule would drop the general wiki's namesake out of the corpus and the rule
    // it just copied elsewhere would land unreported, and a project that EDITS its own copy would
    // have its drafted text read as the general page's content. An ingested repository document
    // (`CorpusPage.ingested`) is no page of any wiki, so no diff of the wiki changes it either.
    if (page.wiki !== input.wiki || page.ingested) {
      overlaid.push(page)
      continue
    }
    if (removed.has(page.path)) {
      continue
    }
    const content = rewritten.get(page.path)
    // Copied rather than mutated. The list came out of a port and a caller may hold it, so the
    // overlay is a view of the corpus and never an edit of the store's answer.
    overlaid.push(content === undefined ? page : { ...page, content })
  }
  return overlaid
}

// The drafted pages of a workspace's material as corpus pages, each with the layer its PATH gives
// it under this deployment's rule table.
export function draftedPages(
  material: WorkspaceMaterial,
  layerRules: readonly LayerRule[] | undefined,
): CorpusPage[] {
  return material.pages.map((page) => ({
    wiki: material.wiki,
    path: page.path,
    // From the PATH by `layer.ts`, never from the page's own front matter: a page that declares
    // its own layer can declare itself out of the forced confirmation of `UC-KNOW-12`
    // (`layer.ts:9-17`), and this list is a draft the agent just wrote.
    layer: layerOf(material.wiki, page.path, layerRules),
    content: page.content,
  }))
}
