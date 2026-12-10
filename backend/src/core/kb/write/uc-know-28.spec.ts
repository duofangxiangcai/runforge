import { ucScenario } from '../../testing/uc-scenario'
import { checkLiteralDuplicate } from './checks/literal-duplicate'
import type { CorpusPage, Layer } from './write-shapes'

// `UC-KNOW-28`'s two claims (WP-39.6, D11): "The harness finds a literal duplicate, and the agent
// decides which copy is canonical" (know-knowledge-and-context-architecture.md:808-811). Both are
// claimed here, over `checks/literal-duplicate.ts`, and the second one is the interesting half: it
// asserts an ABSENCE, so it is written as a property of the finding rather than as a call nobody
// makes.
//
// One thing about the fixtures, because it looks like an affectation otherwise: the non-ASCII dash
// variants are written as `\u2011` and `\u2212` escapes rather than as the characters themselves.
// This repository forbids writing a dash variant literally into a source file, and the check exists
// precisely to fold those variants onto the ASCII hyphen (`DASH_VARIANTS` in
// `checks/literal-duplicate.ts`), so the escape is the only way to give it the input the corpus
// sentence names. An escape is also the readable form here: the characters themselves are
// indistinguishable from a hyphen in every editor that would show this file.

// The general wiki, which is the wiki `GENERAL_WIKI` names (`layer.ts`), so the pages built below
// sit where `docs/knowledge-layers.md` puts the general rules and the global memory page.
const WIKI = 'general-wiki'

// A project's own wiki, which is where that document puts the project's L2, L3 and L5 pages. The two
// constants together are the split by reach the layer architecture makes: the general wiki "carries
// what applies to every project" and a project's wiki "carries what is specific to that project".
const PROJECT_WIKI = 'ai-workbench'

// One line that could carry a rule, which is what the check compares at all: it clears both size
// gates in `checks/literal-duplicate.ts` (twenty normalized characters and four words), and it is
// already in the normalized form, so it doubles as the expected finding text.
const RULE = 'the code-path record names the repository and the glob it matches'

// The same rule as a page copied through a word processor carries it: title case, a non-breaking
// hyphen U+2011 where the ASCII hyphen was, and runs of spacing. All three of the normalizations
// the corpus names in one line ("It normalizes hyphens, spacing and casing first", :808), so the
// claim asserts the sentence rather than one third of it.
const ALL_THREE = 'The Code\u2011Path  Record Names the Repository   and the Glob It Matches'

// And each normalization on its own, because a check that folded only two of the three would still
// pass the line above. The dash variant differs per case on purpose: U+2011 is the non-breaking
// hyphen a word processor substitutes, U+2212 the minus sign a mathematical keyboard produces, and
// both are inside the range the check folds.
const HYPHEN_ONLY = 'the code\u2011path record names the repository and the glob it matches'
const MINUS_ONLY = 'the code\u2212path record names the repository and the glob it matches'
const SPACING_ONLY = 'the code-path  record names the repository and   the glob it matches'
const CASING_ONLY = 'The Code-Path Record Names The Repository And The Glob It Matches'

// The heading is skipped by the check (`ATX_HEADING`), which is why it is here: a page whose only
// comparable line is the rule proves that the finding is about the rule and not about a heading
// half the wiki shares.
function page(path: string, layer: Layer, line: string): CorpusPage {
  return { wiki: WIKI, path, layer, content: `# Coding style\n\n${line}\n` }
}

// The two sides of the comparison: a drafted L3 guideline page and a stored L5 residue page. Two
// LAYERS, which is what the scenario is about, and what the check requires: within one layer a
// repeated sentence is a wording matter with no canonical-copy question behind it.
const DRAFTED = 'guidelines/coding-style.md'
const STORED = 'notes/coding-style-notes.md'

// The finding the check produces, spelled once. `other` is the page the duplicate line was found
// on, and `layer` is ITS layer, never the drafted page's: the finding points at the other copy.
function findingFor(subject: string, layer: Layer, other: string): unknown {
  return {
    check: 'literal-duplicate',
    page: subject,
    detail: `line "${RULE}" also appears in ${layer} page "${other}" of wiki "${WIKI}"`,
  }
}

ucScenario(
  {
    uc: 'UC-KNOW-28',
    anchor: '3c07d833',
    scenario: 'One token in two layers is flagged after normalization',
  },
  () => {
    // "Given one token that appears in two layers / When the harness normalizes hyphens, spacing
    // and casing / Then the harness flags the duplicate" (:815-817). The drafted page carries all
    // three deviations at once, so nothing but the normalization can make the two lines equal.
    const drafted = page(DRAFTED, 'L3', ALL_THREE)
    const stored = page(STORED, 'L5', RULE)

    expect(checkLiteralDuplicate([drafted], [stored])).toEqual([findingFor(DRAFTED, 'L5', STORED)])

    // Each normalization alone, because the line above would still be flagged by a check that
    // folded only two of the three. The finding is the same one every time: the NORMALIZED line is
    // what the detail names, so the agent reads the rule rather than one page's spelling of it.
    for (const variant of [HYPHEN_ONLY, MINUS_ONLY, SPACING_ONLY, CASING_ONLY]) {
      expect(checkLiteralDuplicate([page(DRAFTED, 'L3', variant)], [stored])).toEqual([
        findingFor(DRAFTED, 'L5', STORED),
      ])
    }

    // "one token in two LAYERS is one finding" (:808-809). The same line on a page of the drafted
    // page's own layer is not this check's business, and asserting that is what keeps the claim
    // about the scenario instead of about text matching: a check that reported it would hand the
    // agent a canonical-copy question with no answer, since neither copy is in the other's layer.
    expect(checkLiteralDuplicate([drafted], [page('guidelines/other.md', 'L3', RULE)])).toEqual([])

    // THE SAME SCENARIO WITH ITS TWO HALVES IN TWO WIKIS, which is where the layer architecture
    // actually puts them and therefore the shape this scenario has in production: the global memory
    // page is L1 in the general wiki, a project's memory page is L2 in the project's own wiki
    // (`docs/knowledge-layers.md`), and a project page restating a general rule is "a defect, not
    // emphasis" there. Two layers, so the scenario applies unchanged; two wikis, so it was
    // unreachable until the corpus a draft is compared against spanned both
    // (`write-corpus.ts:comparableWikis`). The check itself compares by LAYER and never by wiki, so
    // what changed is which pages it is given, not what it does with them.
    //
    // Both pages are `memory.md`, which is the sharp end of it: a page never compares against
    // ITSELF, matched by the (wiki, path) PAIR (`checks/literal-duplicate.ts:114-116`), and matching
    // by path alone would silently drop this comparison, since `memory.md` is a page of every wiki.
    const projectMemory: CorpusPage = {
      wiki: PROJECT_WIKI,
      path: 'memory.md',
      layer: 'L2',
      // Carries the rule with all three deviations, so nothing but the normalization can make the
      // two lines equal here either.
      content: `# Memory\n\n${ALL_THREE}\n`,
    }

    expect(checkLiteralDuplicate([projectMemory], [page('memory.md', 'L1', RULE)])).toEqual([
      {
        check: 'literal-duplicate',
        page: 'memory.md',
        // The detail names the other page's WIKI as well as its path, and it has to: with both
        // copies at `memory.md`, the path alone would not tell the agent which of the two it is
        // being asked to decide about.
        detail: `line "${RULE}" also appears in L1 page "memory.md" of wiki "${WIKI}"`,
      },
    ])
  },
)

ucScenario(
  { uc: 'UC-KNOW-28', anchor: '96c9d54a', scenario: 'The agent picks the canonical copy' },
  () => {
    // "Given a flagged duplicate / Then the agent decides which of the two copies is the canonical
    // one / And the harness picks no canonical copy" (:821-823).
    //
    // The harness half is what this package owns, and it is an absence, so it is asserted as a
    // property of the finding rather than by calling something. Two properties together, because
    // either alone could be satisfied by a harness that does pick:
    //
    //   1. the finding's keys are EXACTLY the three `MechanicalFinding` declares
    //      (`write-shapes.ts`), so there is no field for a verdict to be written into. A fourth key
    //      naming one of the two copies as the one to keep would fail here.
    //   2. the finding is SYMMETRIC under swapping the two sides. Each run names its own drafted
    //      page as the subject and the other copy in the detail, and the two findings differ in
    //      nothing but which page was drafted. So the finding reports WHERE the duplicate is, and
    //      the choice between the copies is still entirely open when the agent reads it.
    const l3 = page(DRAFTED, 'L3', RULE)
    const l5 = page(STORED, 'L5', RULE)

    const [drafted] = checkLiteralDuplicate([l3], [l5])
    expect(drafted).toEqual(findingFor(DRAFTED, 'L5', STORED))
    expect(Object.keys(drafted).sort()).toEqual(['check', 'detail', 'page'])

    // The same duplicate seen from the other side. Swapping which of the two pages is the draft
    // swaps the whole finding and changes nothing else, which is what "the harness picks no
    // canonical copy" looks like from the outside: neither run prefers a layer, a page or a wiki.
    const [mirrored] = checkLiteralDuplicate([l5], [l3])
    expect(mirrored).toEqual(findingFor(STORED, 'L3', DRAFTED))
    expect(Object.keys(mirrored).sort()).toEqual(Object.keys(drafted).sort())

    // And the deciding fact stated once more where it cannot be read as a coincidence of the
    // fixtures: which of the two copies is canonical needs judgement, so the agent decides it
    // (:809-810), and the layer decision it would rest on belongs to `WP-40.5` (`UC-KNOW-2`,
    // `UC-KNOW-3`). Neither finding carries a word that would name a survivor.
    expect(JSON.stringify([drafted, mirrored])).not.toMatch(/canonical|winner|keep|authoritative/i)
  },
)
