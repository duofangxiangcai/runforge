import { DEFAULT_LAYER_RULES, layerOf, type LayerRule } from '../../kb/write/layer'
import type { CorpusPage, Layer } from '../../kb/write/write-shapes'
import { stripTrailingSlashes } from '../../util/trailing-slash'

// Where one piece of drafted text goes (`WP-40.5`). `UC-DOCAG-7`'s first scenario is the whole
// contract: "the agent takes the location from the existing structure and the guidelines", and the
// draft "names the target file path of each piece of text". So a path comes from two places and
// from no third: a page the corpus already carries for this topic in this layer, and otherwise the
// layer rule table of `layer.ts`.
//
// **The layer is an INPUT here.** It is judged upstream, on the request, and this file never infers
// it from the prompt or from the text of the piece. What this file decides is the path that answers
// the layer it was handed, and whether a given path answers it at all.
//
// **A page's own front matter is never read, in either direction.** `layer.ts:9-17` gives the
// reason for the classifier: a page that declares its own layer can declare itself out of the
// forced confirmation of `UC-KNOW-12`. The same sentence holds one step earlier here. A piece that
// could name its own path could pick a path whose layer is not the layer it was written for, and
// the class of the draft would then be decided by the agent that wrote the piece.
//
// `assertPlacement` is the other half, and it is why this is a module rather than one function: the
// chosen path goes back through `layerOf`, so a piece authored as L3 that lands on an L5 path is
// refused here instead of being discovered later, when a forced confirmation quietly fails to
// appear.

// L1 and L2, the pair `docs/knowledge-layers.md` calls memory ("L1 global memory", "L2 project
// memory"), and the pair `UC-KNOW-2`'s first scenario means by "no memory layer carries it". Held
// here rather than in `write-shapes.ts`: that file carries the two subsets the write path's own
// checks read, and a third subset with one reader belongs next to its reader. The reader is the
// placement lane of `UC-KNOW-2`'s graded dataset (Task 30).
/** @public test-support: imported by placement.spec.ts */
export const MEMORY_LAYERS: readonly Layer[] = ['L1', 'L2']

// One piece of text the agent drafted, with the layer it was written for. `text` is the piece and
// not the page, because several pieces can land on one page, which is exactly what `memory.md` is.
export interface DocPiece {
  wiki: string
  // What the piece documents. It names the file where the layer keeps a page per topic, and it is
  // ignored where the layer is one page: "A memory layer is one page, not a directory"
  // (`docs/knowledge-layers.md`).
  topic: string
  layer: Layer
  text: string
  // Set when the piece was authored as a delta from a rule that lives somewhere else: the general
  // guideline it narrows, or the engineering standard the house diverges from. Nothing in this file
  // reads it, `deviation.ts` does, and it is declared here because it is a property of the piece.
  overrides?: string
}

export interface Placement {
  wiki: string
  path: string
  layer: Layer
  // Whether the corpus already carries this exact page. The drafting step needs it to tell an edit
  // from a new file, and it is a fact about the corpus rather than a judgement, so it is read once
  // here instead of by every caller.
  existing: boolean
}

export type PlacementVerdict =
  | { kind: 'placed'; placement: Placement }
  | { kind: 'refused'; detail: string }

// A topic as a filename. Kebab-case with a `.md` extension is the conventions' own rule and the
// `document-shape` check refuses anything else (`checks/document-shape.ts`), so this builds what
// that check accepts rather than spelling the rule a second time. A topic that slugs to nothing
// produces `.md`, which that same check refuses by name; this function does not repeat it.
export function slugOf(topic: string): string {
  return (
    topic
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, '-')
      // The line above collapses every run into ONE '-', so a single dash per end is all there is to
      // drop; a `-+` here would only add backtracking on a long run.
      .replaceAll(/^-|-$/g, '')
  )
}

const basenameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

// The rule table's answer for one layer in one wiki, or null when no row claims it. A row whose
// prefix ends in `.md` names ONE page and the topic does not name a file under it; any other row is
// a directory and the topic names the file in it.
//
// Every candidate is read BACK through `layerOf` before it is returned, which is why this loop does
// no wiki matching of its own: the `*` wiki, the longest-prefix rule and the tie-break between two
// rows live in `layerOf` and are not spelled a second time here. A row that claims the layer but
// loses to a more specific row answers that other row's layer and is skipped.
function tablePath(
  wiki: string,
  layer: Layer,
  slug: string,
  rules: readonly LayerRule[],
): string | null {
  for (const rule of rules) {
    if (rule.layer !== layer) {
      continue
    }
    const prefix = stripTrailingSlashes(rule.pathPrefix)
    const candidate = prefix.endsWith('.md') ? prefix : `${prefix}/${slug}.md`
    if (layerOf(wiki, candidate, rules) === layer) {
      return candidate
    }
  }
  return null
}

// The corpus page this piece belongs on, or null when the corpus names none it can name with
// certainty.
//
// **A filename and a layer name a page only while the wiki carries one page of that name.** A wiki
// carries `guidelines/rest-naming.md` and `guidelines/teams/b2c/rest-naming.md` at once, and both
// answer L3, so a match on the filename and the layer alone leaves the ORDER of the corpus to pick
// between them. The one it picks reaches the write gate as a modification of a page nobody named,
// and the forced confirmation of `UC-KNOW-12` is then spent on that page instead of on the one the
// piece was about. Order is not evidence, so this function does not take it:
//
//   * The page the table itself names wins over every other page of that filename. It is the page
//     this topic names in this layer, and a page further down is a narrower page that happens to
//     share the filename.
//   * Otherwise ONE candidate is the existing structure `UC-DOCAG-7` takes the location from, and
//     drafting a second page beside it is the copy `UC-KNOW-2` calls a defect. That candidate is
//     taken wherever it sits, which is how an L5 page of a wiki's own tree is edited rather than
//     copied to the top level.
//   * Several candidates and none of them the table's is a question the piece does not answer: it
//     carries a wiki, a topic and a layer, and nothing that says which of the pages it is about.
//     The caller falls back to the table, whose path is the one place a reader of this layer looks
//     first, rather than editing one of them by the order they arrived in.
function knownPath(
  piece: DocPiece,
  corpus: readonly CorpusPage[],
  slug: string,
  tabled: string,
  rules: readonly LayerRule[],
): string | null {
  const candidates = corpus.filter(
    (page) =>
      page.wiki === piece.wiki &&
      basenameOf(page.path) === `${slug}.md` &&
      // The stored page's own `layer` field is not read, for the reason at the head of this file.
      // `write-corpus.ts` fills it from `layerOf` anyway, so this asks the one function that owns
      // the question rather than a field somebody could come to set another way.
      layerOf(piece.wiki, page.path, rules) === piece.layer,
  )
  if (candidates.some((page) => page.path === tabled)) {
    return tabled
  }
  return candidates.length === 1 ? candidates[0].path : null
}

/**
 * The page one piece goes on. Pure: the corpus and the rule table are handed in, the way
 * `forced-class.ts` states for the class decision.
 *
 * The existing structure wins over the table, and `knownPath` states what "the existing structure"
 * is allowed to mean: a corpus page of this wiki that this topic and this layer name
 * UNAMBIGUOUSLY. Drafting a second page beside the one the corpus already carries is the copy
 * `UC-KNOW-2` calls a defect, and editing a same-named page in another directory, chosen by the
 * order the corpus arrived in, is the same defect wearing the other face.
 *
 * **A page in ANOTHER KNOWLEDGE SOURCE is not a corpus page, and the table's answer for it is
 * right.** `corpus` is the wiki this write path holds, so a topic documented in a repository no
 * wiki reader writes back to leaves this function with nothing to match, and the fall-through puts
 * the piece on the table's path: a new page beside nothing this path carries. That is the placement
 * the ruling of 2026-09-17 asks for, since an addition that can live somewhere else should go there
 * rather than be refused. What keeps it from being the copy of `UC-KNOW-2` is not this function: the
 * authoring prompt is shown that page under the rule that a repetition becomes a LINK
 * (`change-set-prompt.ts`), and the outcome says the topic is documented elsewhere and this is an
 * addition beside it (`DocumentedElsewhere`). A change to what that page SAYS never reaches here at
 * all, because the routing table answers it with `not-editable` first.
 *
 * **THIS FUNCTION IS ONLY EVER REACHED WHEN A PIECE ARRIVES**, and for a while none did. MEASURED
 * twice at over two minutes: the author wrote an empty change set beside a foreign page and asked
 * back which wiki was meant, because `FOREIGN_LEAD` carried prohibitions and no sentence saying
 * that the delta is a new page HERE. The fall-through described above was correct and unreachable.
 * `change-set-prompt.ts` now says it, and it also says that the author names a FILE and this
 * function answers the path, because `topicOfPath` takes the topic off the model's file name and
 * `tablePath` then answers where it goes: a directory the model guessed is dropped in silence, and
 * a note claiming that directory was the second measured defect of the same silence.
 */
export function placeOf(
  piece: DocPiece,
  corpus: readonly CorpusPage[],
  rules: readonly LayerRule[] = DEFAULT_LAYER_RULES,
): Placement {
  const slug = slugOf(piece.topic)
  // The table's answer, and a top-level page where no row claims the layer, which is the residue
  // L5. `assertPlacement` is what says whether the second case was a residue or a mistake.
  const tabled = tablePath(piece.wiki, piece.layer, slug, rules) ?? `${slug}.md`
  const path = knownPath(piece, corpus, slug, tabled, rules) ?? tabled
  return {
    wiki: piece.wiki,
    path,
    layer: piece.layer,
    existing: corpus.some((page) => page.wiki === piece.wiki && page.path === path),
  }
}

/**
 * The round trip. It refuses a placement whose path does not answer the layer the piece was written
 * for, and it is what keeps `placeOf`'s fallback from being silent: `tablePath` answers null for a
 * layer the table does not claim in this wiki, which is the residue for L5 and a mistake for
 * everything else.
 *
 * Nothing downstream catches this. The forced class of `UC-KNOW-12` is derived from the path
 * (`forced-class.ts`), so a rule piece that lands on an L5 path does not fail loudly: it stops
 * being forced, the draft goes out free, and the confirmation that never happens is the only sign.
 */
export function assertPlacement(
  piece: DocPiece,
  placement: Placement,
  rules: readonly LayerRule[] = DEFAULT_LAYER_RULES,
): PlacementVerdict {
  if (placement.layer !== piece.layer) {
    return {
      kind: 'refused',
      detail:
        `the piece about "${piece.topic}" was authored for ${piece.layer} and the placement ` +
        `declares ${placement.layer}`,
    }
  }
  const landed = layerOf(placement.wiki, placement.path, rules)
  if (landed !== piece.layer) {
    return {
      kind: 'refused',
      detail:
        `the piece about "${piece.topic}" was authored for ${piece.layer}, and the path ` +
        `"${placement.path}" in "${placement.wiki}" answers ${landed}. The layer follows the ` +
        'path, so this piece would land under a different rule than the one it was written for',
    }
  }
  return { kind: 'placed', placement }
}
