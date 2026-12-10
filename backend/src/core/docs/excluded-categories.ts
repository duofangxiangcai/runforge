// The categories the documentation guidelines keep out of the knowledge base, the two glosses that
// keep two of them from being read wider than they are, and the one sentence that says which
// direction a user may override them in.
//
// ONE list, because it is one rule read at two moments. The doc-review agent reads a finished draft
// and asks whether an addition in it falls in an excluded category (`UC-DOCGL-9`); the request gate
// reads the words of a caller and asks the same question before anything is drafted (`UC-DOCAG-4`,
// `UC-KNOW-11`). Two hand-written copies drift the first time a category is added, and the drift is
// invisible from either side: the gate would let a request through that the reviewer then refuses,
// or it would refuse one the reviewer would have passed, and neither side can see the other's list
// to notice. This is `WP-40.6`'s argument about `checks/run-checks.ts` applied to a prompt: two
// call sites each assembling their own list are two gates, not one gate with two entrances.
//
// It sits one directory above both readers rather than inside either of them. The reviewer and the
// request gate are peers, and a list that lived in one would make the other's import read as a
// dependency on a package it is not part of.
//
// The source is the corpus, not the current prompt text: "The guidelines exclude ticket and merge
// request information, copies of external style guides, full API references and auto-generated
// overviews. A repetition of another knowledge file becomes a link. The style-guide exclusion has
// one exception: a special rule that diverges from the standard may still enter the draft."
// (`docgl-documentation-guidelines-and-review.md:274-277`).

export const EXCLUDED_ADDITION_CATEGORIES = [
  'ticket or merge request information',
  'a copy of an external style guide',
  'a full API reference',
  'an auto-generated overview',
  'a repetition of another knowledge file',
  'text the code already shows plainly',
] as const satisfies readonly string[]

// The exception to the style-guide entry, and it travels WITH the list rather than beside it in
// each prompt. A reader given the list alone refuses the one addition the corpus most wants kept:
// a house rule that diverges from an external standard is the case `UC-KNOW-3` exists for, and it
// looks exactly like a copied style guide to anyone who was not told otherwise.
export const EXCLUSION_EXCEPTION =
  'A special rule that diverges from an external standard is NOT excluded.'

// Two of the six categories are read wrongly when they are shown with no gloss, and both misreadings
// were MEASURED against the running deployment. They travel WITH the list for the same reason the
// exception above does: a reader given the bare words refuses the wrong thing, and a gloss written
// into one prompt would leave the other reader with the reading that was wrong.
//
//   * "an auto-generated overview" refused a request to add a section listing the member libraries
//     of a documented family, with the reason "an overview enumerating all member libraries of a
//     family is an auto-generated overview". The excluded thing is an overview a TOOL produces, and
//     the corpus page the request was about carries such a list written by hand.
//   * "text the code already shows plainly" refused a request to add the code paths of the libraries
//     a page names. The code-path record is front matter the harness REQUIRES of the same page
//     (`kb/write/checks/code-path-record.ts`), so the two gates contradicted each other over one
//     field: whatever the author did with it, some gate refused the draft.
//
// Each gloss says what the category is NOT, because that is the half a reader cannot infer. Neither
// widens the category, and neither is a new rule: they are the corpus sentence read as it is meant.
export const CATEGORY_GLOSSES = [
  'An auto-generated overview is one a tool produces from the code or the file tree. A section a ' +
    'person writes that happens to list things is not one.',
  'Text the code already shows plainly means prose that repeats what a reader would read in the ' +
    'code anyway. The front matter record of which code paths a page describes is metadata the ' +
    'harness requires of every page, so it is never excluded.',
] as const satisfies readonly string[]

// The user override, one direction only, carried verbatim into both prompts. It is a separate
// export and not a seventh list entry because it is not a category: it says what a user may do
// about the categories, and folding the two together would produce a list whose last item is a
// rule about the list.
export const OVERRIDE_DIRECTION =
  'A user can ask for a removal. A user cannot ask for an addition the guidelines forbid.'

// "a, b, or c" rather than "a, b, c". The reviewer's prompt has read that way since `WP-40.6`, and
// an extraction is not the place to change what the model is shown.
const listOf = (items: readonly string[]): string =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')}, or ${items.at(-1)}`

/**
 * The lines both prompts render: the caller's own lead-in followed by the categories, then the
 * exception on a line of its own, then one line per gloss.
 *
 * The lead-in is a parameter because the two prompts ask about different things. The reviewer asks
 * it as the seventh item of a numbered checklist about a draft; the request gate asks it as the
 * whole of its instruction about a request. Pure: no state, no I/O, and the same input always
 * yields the same lines.
 */
export function renderExcludedCategories(lead: string): string[] {
  return [
    `${lead} ${listOf(EXCLUDED_ADDITION_CATEGORIES)}.`,
    EXCLUSION_EXCEPTION,
    ...CATEGORY_GLOSSES,
  ]
}
