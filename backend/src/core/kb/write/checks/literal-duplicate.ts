import { parseFrontMatter } from '../../front-matter'
import type { CorpusPage, MechanicalFinding } from '../write-shapes'

// The literal-duplicate check of `UC-KNOW-28` (D3): "The harness flags a literal duplicate. It
// normalizes hyphens, spacing and casing first, so one token in two layers is one finding. Which of
// the two copies is the canonical one needs judgement, so the agent decides that. A check that code
// can run never goes to an agent." (know-knowledge-and-context-architecture.md:808-811).
//
// Two things follow, and the second is the harder half of the use-case:
//
// 1. The check is mechanical and complete on its own. It reads text and compares it, so it runs on
//    every draft without asking anybody anything.
// 2. It returns no canonical choice, and `MechanicalFinding` has no field for one. That is
//    `UC-KNOW-28`'s second scenario stated as a type rather than as a convention:
//    "the harness picks no canonical copy" (:819-823). A harness that guessed here would be
//    deciding which of two layers owns a rule, which is the layer decision of `UC-KNOW-2` and
//    `UC-KNOW-3` and belongs to the documentation agent (`WP-40.5`).
//
// What this check cannot do is worth stating where the code is, because the gap is load-bearing
// elsewhere: a rule written in the words of the project shares no token with the rule it deviates
// from, so nothing here sees it (:69-72, :956-958). The weight for that case sits on the forced
// human confirmation for every L3 change (`UC-KNOW-12`), not on this function.

// Every dash variant is mapped onto the ASCII hyphen: the general punctuation dashes U+2010 to
// U+2015, the minus sign U+2212, and the ASCII hyphen itself. This is the "normalizes hyphens" of
// the corpus sentence, and it is a variant mapping only: a compound written `code-path` on one page
// and `code path` on another still reads as two different lines here, which is the paraphrase the
// corpus says this check misses.
const DASH_VARIANTS = /[\u2010-\u2015\u2212\u002d]/g

// An ATX heading, up to three leading spaces as CommonMark allows. Skipped because a shared heading
// is not a duplicated rule: "Layers", "See also" and "Scope" appear on half the pages of a wiki by
// design, and a check that reported them would hand the agent a permanently non-empty list that
// everybody learns to ignore (plan decision 6, which declines a second such list for the same
// reason).
const ATX_HEADING = /^ {0,3}#{1,6}(?:\s|$)/

// A fenced code block, backticks or tildes. Everything between two fences is skipped for the same
// reason: an example command, a YAML snippet or a copied log line is quoted material rather than a
// rule, and two pages quoting the same snippet are not two copies of one rule.
const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})/

// The two size gates that decide whether a line "could carry a rule" at all. A rule is a sentence:
// it has a subject and a verb and it does not fit in a table cell. Below these two numbers sit the
// lines every wiki page shares whatever it says, list markers, a bare link, a short cross-reference,
// and each of them would be a finding on every draft forever.
const MIN_NORMALIZED_LENGTH = 20
const MIN_WORDS = 4

// Lowercase, dash variants folded, every run of whitespace collapsed to one space, trimmed. The
// order matters only in that the collapse runs after the dash mapping, so a dash that was itself
// surrounded by a tab and a newline still lands next to single spaces.
function normalizeLine(line: string): string {
  return line.toLowerCase().replace(DASH_VARIANTS, '-').replace(/\s+/g, ' ').trim()
}

// The comparable lines of one page, in page order and without repeats.
//
// The front matter block is dropped rather than compared: `copy-state`, `origin` and `code-paths`
// are what D8 reads as fields, and every page in a layer carries the same keys, so comparing them
// as prose would report the schema instead of the content.
function comparableLines(content: string): string[] {
  const body = parseFrontMatter(content).body
  const lines: string[] = []
  let openFence: string | null = null
  for (const raw of body.split('\n')) {
    const fence = CODE_FENCE.exec(raw)
    if (openFence) {
      // Inside a fence only one thing matters, whether this line closes it. A fence that is never
      // closed therefore swallows the rest of the page, and that is the safe direction for a check
      // whose failure mode is a finding nobody can act on: unread text produces nothing.
      if (fence?.[1].startsWith(openFence[0]) && fence[1].length >= openFence.length) {
        openFence = null
      }
      continue
    }
    if (fence) {
      openFence = fence[1]
      continue
    }
    if (ATX_HEADING.test(raw)) continue
    const normalized = normalizeLine(raw)
    // An empty line is caught by the length gate below, so it needs no case of its own.
    if (normalized.length < MIN_NORMALIZED_LENGTH) continue
    if (normalized.split(' ').length < MIN_WORDS) continue
    lines.push(normalized)
  }
  // A page that states its rule twice states one rule: "one finding per drafted page per duplicated
  // line" means the repeat inside the drafted page is the same finding, not a second one. A Set
  // keeps insertion order, so the deduplication does not disturb the ordering guarantee below.
  return [...new Set(lines)]
}

/**
 * Flags every line of a drafted page that already exists, after normalization, on a corpus page in
 * a DIFFERENT layer. Pure: the store read that produces `corpus` happens in the service that calls
 * this, which is what keeps the check testable without a database.
 *
 * The order is fixed and part of the contract: drafted page order, then line order within the page,
 * then corpus page order. Two runs over the same input produce the same list, so a caller can diff
 * two runs and a test can assert a sequence rather than a set.
 */
export function checkLiteralDuplicate(
  drafted: CorpusPage[],
  corpus: CorpusPage[],
): MechanicalFinding[] {
  // The corpus is the big side and it is the same for every drafted page, so its lines are indexed
  // once per call rather than once per drafted page.
  const indexed = corpus.map((page) => ({ page, lines: new Set(comparableLines(page.content)) }))
  const findings: MechanicalFinding[] = []
  for (const draftedPage of drafted) {
    for (const line of comparableLines(draftedPage.content)) {
      for (const other of indexed) {
        const finding = duplicateFinding(draftedPage, line, other)
        if (finding !== null) findings.push(finding)
      }
    }
  }
  return findings
}

// The finding one drafted line earns against one indexed corpus page, or null.
function duplicateFinding(
  draftedPage: CorpusPage,
  line: string,
  other: { page: CorpusPage; lines: ReadonlySet<string> },
): MechanicalFinding | null {
  if (other.page.ingested) {
    // An ingested repository document is the canonical copy in every layer (`UC-KNOW-21`,
    // "the wiki carries no second hand-written copy"), so neither the self skip nor the
    // one-layer skip below applies to it: a wiki page is never that document.
    if (!other.lines.has(line)) return null
    return {
      check: 'literal-duplicate',
      page: draftedPage.path,
      detail:
        `line "${line}" also appears in the ingested repository document ` +
        `"${other.page.path}" of "${other.page.wiki}"; link to it instead of copying it`,
    }
  }
  // A page never compares against itself, matched by (wiki, path) rather than by layer: that
  // is what makes re-drafting an unchanged page produce nothing, and it has to hold even when
  // the recorded layer of the stored copy differs from the drafted one, because a page whose
  // layer moved would otherwise report every line it has against itself.
  if (other.page.wiki === draftedPage.wiki && other.page.path === draftedPage.path) return null
  // "One token in two layers is one finding" (:808-809, :813-815). Two pages inside one layer
  // are not this check's business: within a layer a repeated sentence is a wording matter, and
  // there is no canonical-copy question for the agent to answer.
  if (other.page.layer === draftedPage.layer) return null
  if (!other.lines.has(line)) return null
  // One finding per other page, deliberately: the same line sitting in two other layers is
  // two separate canonical-copy questions, and collapsing them into one finding would hide
  // one of the two pages from the agent that has to decide.
  return {
    check: 'literal-duplicate',
    page: draftedPage.path,
    detail:
      `line "${line}" also appears in ${other.page.layer} page ` +
      `"${other.page.path}" of wiki "${other.page.wiki}"`,
  }
}
