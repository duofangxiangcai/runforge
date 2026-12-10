import type { DiffFile, DraftClass, ForcedReason } from './write-shapes'
import { isRuleLayer, layerOf, type LayerRule } from './layer'

// The class decision of `UC-KNOW-12` (WP-39.6, D2): does this draft need a person to confirm it, or
// is it the caller's own call. The corpus is exact about who decides, and the sentence is the whole
// specification of this file: "The confirmation grants the write, and two classes are forced by the
// harness and not by the judgement of the caller"
// (`know-knowledge-and-context-architecture.md:310-311`).
//
// The two forced classes, quoted rather than paraphrased because the reasons are the load-bearing
// part of the package (plan section 9):
//   - "Every removal is forced, because the ramifications report is owed to a person before the
//     removal and no gate afterwards replaces it" (`:311-313`).
//   - "Every change to L1, L2 or L3 is forced, because these are rules and not facts, they enter
//     every future session, and a wrong one governs work that nobody has started yet" (`:313-315`).
// And the one free class, which is why this function exists at all rather than everything being
// forced: "An addition to L5 stays the call of the caller; without a forced class the words where
// required collapse into never" (`:315-317`).
//
// **Pure, and no I/O.** It reads the diff's file list and a layer rule table, and nothing else: no
// store, no clock, no filesystem, no page content. The gate calls it, the route calls it, and a
// test can call it with a literal, which is what makes the forced classes testable at all (plan
// S3).
//
// What it deliberately does NOT do is decide what the person is shown. The removed text is the
// ramifications report of `UC-KNOW-29` and belongs to that use-case; a reason here names the path
// and the layer, which is the least a person needs in order to ask for the rest.
export function classifyDraft(
  wiki: string,
  files: readonly DiffFile[],
  rules?: readonly LayerRule[],
): DraftClass {
  const reasons: ForcedReason[] = []
  // Dedup keys rather than a comparison against the list: a draft can carry many files and the same
  // reason twice would show a person one removal as if it were two.
  const seen = new Set<string>()

  // **Every path in the diff is classified, never one nominated page.** An agent free in a
  // workspace can touch a page nobody asked about (plan 5.1 point 5), so the draft is the whole
  // diff and the question is asked of each file in it. Order is file order, which is the order of
  // the patch, so the reasons a person reads run in the order the diff does.
  for (const file of files) {
    // The removal comes first within one file. Both reasons can hold for the same path (a deletion
    // inside a guideline page is a removal AND a rule change), and the removal is the one that owes
    // a report to a person before the write, so it leads.
    if (removesInformation(file)) {
      // WHICH of the two shapes the removal takes, taken from the change kind and from nothing
      // else. A deleted file is the page going; anything else is a page that survives and lost
      // text, including the malformed counts `removesInformation` forces on. That reading is the
      // honest one for a malformed count: the diff still says the file is there, so claiming the
      // page disappears would tell a person something no part of the input says.
      push(reasons, seen, {
        kind: 'removal',
        path: file.path,
        removes: file.kind === 'removed' ? 'page' : 'text',
      })
    }
    // The layer is derived from the path by `layer.ts`, never from the page's own front matter: a
    // page that declares its own layer can declare itself out of this confirmation
    // (`layer.ts:9-17`). The rule table is threaded through rather than read here, so the
    // configured table and the one the gate uses are the same table.
    const layer = layerOf(wiki, file.path, rules)
    if (isRuleLayer(layer)) {
      // Forced for `added`, `modified` and `removed` alike. A NEW guideline page is a change to L3:
      // it enters every future session exactly as an edit to an existing one does, and reading
      // "change" as "edit" would let the whole rule layer be written unconfirmed one new page at a
      // time.
      push(reasons, seen, { kind: 'rule-layer', path: file.path, layer })
    }
  }

  // An empty file list lands here too, and the answer is free. An empty patch never becomes a draft
  // at all, because `draft.ts` refuses it, so this function does not have to invent a class for a
  // draft that changes nothing; there is simply no forced reason to be found in nothing.
  return reasons.length === 0 ? { kind: 'free' } : { kind: 'forced', reasons }
}

// Does this file take information away from the wiki. A deleted page always does. For anything else
// the answer is the removed-line count, and the corpus's free case is a draft that ONLY ADDS
// (`know-knowledge-and-context-architecture.md:333`), so an edit that deletes lines removes
// information even though the page survives.
//
// **Zero is the only value that says nothing was deleted here**, which is deliberately not the same
// test as `removedLines > 0`. A count that is negative, `NaN` or infinite is malformed, and a
// malformed count read as "nothing was deleted" is a removal that lands without the confirmation
// this whole package exists to force. So the comparison is written so that every unreadable value
// falls on the forced side: over-classifying costs a person one look, under-classifying costs the
// report the corpus says no later gate replaces (`:312-313`).
//
// An `added` file with a positive count is malformed in the other direction, since a page that did
// not exist cannot delete a line. It forces as well: the draft is not the pure addition the free
// class is written for, and believing `kind` over the count would be choosing the reading that lets
// a deletion through.
function removesInformation(file: DiffFile): boolean {
  return file.kind === 'removed' || file.removedLines !== 0
}

// Appends a reason unless the identical one is already there. The key is built from the reason's
// own fields, so a reason gaining a field is a key gaining a part rather than a silent collision.
//
// The path is keyed as it stands in the diff, unnormalized. `layer.ts` normalizes internally for
// the layer lookup, but the reason names the path a person will go and look at, and that is the
// path the patch writes. Two spellings of one page therefore yield two reasons, which is the
// over-classifying direction and costs a duplicated line in a report rather than a missed
// confirmation.
function push(reasons: ForcedReason[], seen: Set<string>, reason: ForcedReason): void {
  // `removes` is part of the key, which is the comment above applied to the field it gained: one
  // path can lose the page in one file of a diff and lose text in another, and those are two
  // different things for a person to confirm. A key on the path alone would keep whichever came
  // first and hide the other.
  const detail =
    reason.kind === 'removal'
      ? `${reason.path} ${reason.removes}`
      : `${reason.path} ${reason.layer}`
  const key = `${reason.kind} ${detail}`
  if (seen.has(key)) {
    return
  }
  seen.add(key)
  reasons.push(reason)
}
