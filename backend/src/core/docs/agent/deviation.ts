import { layerOf } from '../../kb/write/layer'
import { MEMORY_LAYERS, type DocPiece, type Placement } from './placement'

// `UC-KNOW-3`, and the sentence that decides what this file can and cannot do: "The harness finds a
// literal duplicate only. A deviation written in the words of the project shares no token with the
// rule it deviates from ... An undeclared paraphrase is a defect that nothing mechanical finds."
//
// So this file does not look for deviations. It checks the DECLARATION on a piece the agent already
// authored as a delta: the page must name the rule it overrides, it must state a rule of its own
// rather than only point, and where the overridden text is inside the corpus it must not repeat it.
// Everything past that is the forced human confirmation every L3 change already carries
// (`UC-KNOW-12`), which the corpus itself names as what carries this rule.

// One `Overrides:` declaration read off a page.
export interface OverrideDeclaration {
  // The page or standard the drafted page overrides, exactly as the declaration names it.
  target: string
  // 1-based, so a finding can point at the line a person will go and look at.
  line: number
}

export interface DeviationFinding {
  page: string
  detail: string
}

// `Overrides:` at the start of a line, in the two decorations a Markdown page puts on a label: a
// bold run and a list bullet. A declaration the reader cannot see is the exact defect this use-case
// is about, so the accepted spellings are the ones a page really uses rather than one canonical form
// nobody writes. A bold run closes on either side of the colon, because `**Overrides:**` is what a
// page actually writes and `**Overrides**:` is what a reader of the raw text expects; both spell the
// same label and neither may swallow the target.
const OVERRIDES_LABEL = /^\s*(?:[-*]\s+)?(?:\*\*)?Overrides(?:\*\*)?\s*:/
const LINE_BREAK = /[\n\r\u2028\u2029]/
const SPACE_NOT_BREAK = /(?![\n\r\u2028\u2029])\s/

// The declared target of an `Overrides:` line, trimmed, or null when the line is not one. After the
// label comes an optional closing bold run and then a value with no line break inside it, with any
// whitespace around it. This is what `\s*(.+?)\s*$` matched behind the label, read without that
// expression's quadratic backtracking on a long whitespace run (page lines are unbounded).
function declaredTarget(line: string): string | null {
  const label = OVERRIDES_LABEL.exec(line)
  if (!label) return null
  const rest = line.slice(label[0].length)
  const readings = rest.startsWith('**') ? [rest.slice(2), rest] : [rest]
  for (const value of readings) {
    const trimmed = value.trim()
    const readable = trimmed === '' ? SPACE_NOT_BREAK.test(value) : !LINE_BREAK.test(trimmed)
    if (readable) return trimmed
  }
  return null
}
// A Markdown link names its target in the parentheses, and a declaration is usually written as a
// link because a reader wants to follow it. The target is the half that identifies the rule.
const LINK = /^\[[^\]]*\]\(([^)\s]+)\)$/

function targetOf(raw: string): string {
  const linked = LINK.exec(raw.trim())
  const named = (linked ? linked[1] : raw).trim()
  // A wrapping pair of backticks and a trailing sentence period are punctuation and not part of the
  // name. Nothing else is stripped: a target is compared as it was written.
  return named.replace(/^`(.*)`$/, '$1').replace(/\.$/, '')
}

export function readOverrides(body: string): OverrideDeclaration[] {
  const found: OverrideDeclaration[] = []
  body.split('\n').forEach((text, index) => {
    const declared = declaredTarget(text)
    if (declared !== null) {
      found.push({ target: targetOf(declared), line: index + 1 })
    }
  })
  return found
}

// `UC-KNOW-2` against `UC-KNOW-3`, ruled 2026-10-15 (D20): a contradiction between two layers is
// fixed by MOVING the rule, and only a deliberate deviation is declared as an override. A wiki owns
// its own memory page, so a guideline that "overrides" that page is not deviating from anything it
// does not own: it is a contradiction left standing under a note, the override chain the scenario
// refuses. The target is read in the piece's own wiki, so a project page naming the general wiki's
// memory page is not caught here and stays a declared deviation.
// Leading "../" segments are dropped, because that is how a page under "guidelines/" links to the
// memory page at the wiki root.
export const overridesOwnMemory = (target: string, wiki: string): boolean =>
  MEMORY_LAYERS.includes(layerOf(wiki, target.replace(/^(\.\.\/)+/, '')))

// What the page says past its declarations. A page that names what it overrides and says nothing
// else has not stated the deviation, which is the first scenario's "the page states the deviation".
const statedBody = (text: string): string =>
  text
    .split('\n')
    .filter((line) => declaredTarget(line) === null)
    .join('\n')
    .trim()

// A line worth comparing against the overridden page. A blank line, a heading and a short line say
// nothing about whether a rule was copied, and reporting them would make the finding noise.
const comparable = (line: string): boolean => {
  const text = line.trim()
  return !text.startsWith('#') && text.split(/\s+/).length >= 5
}

const describe = (declared: readonly OverrideDeclaration[]): string =>
  declared.length === 0
    ? 'the page declares no override at all'
    : `it declares ${declared.map((d) => `"${d.target}"`).join(', ')}`

const short = (line: string): string => {
  const text = line.trim()
  return text.length <= 60 ? text : `${text.slice(0, 60)}...`
}

/**
 * The declaration a deviating page owes, checked page by page. Pure: the pieces, their placements
 * and whatever overridden text the caller could reach are all handed in.
 *
 * Pieces and placements are paired BY INDEX, the way the drafting step produces them: one placement
 * per piece, in piece order. A piece with no placement is reported rather than skipped, because a
 * skipped piece is a page nobody checked and it reads exactly like a page that passed.
 *
 * `overriddenText` is keyed by the same target the piece names. An absent entry is not a pass: it
 * means the overridden rule is out of this repository's reach, the verbatim-copy half cannot be
 * asked, and what remains is the structural half. The engineering standards are the case that makes
 * this ordinary rather than exceptional.
 */
export function checkDeviation(
  pieces: readonly DocPiece[],
  placements: readonly Placement[],
  overriddenText: ReadonlyMap<string, string>,
): DeviationFinding[] {
  const findings: DeviationFinding[] = []

  pieces.forEach((piece, index) => {
    const placement = placements[index]
    if (!placement) {
      findings.push({
        page: `piece ${index + 1}`,
        detail: `the piece about "${piece.topic}" has no placement, so nothing was checked on it`,
      })
      return
    }
    if (piece.overrides === undefined) {
      return
    }

    const declared = readOverrides(piece.text)
    if (!declared.some((d) => d.target === piece.overrides)) {
      findings.push({
        page: placement.path,
        detail:
          `the page was drafted as a delta from "${piece.overrides}" and carries no ` +
          `"Overrides:" line naming it; ${describe(declared)}`,
      })
      return
    }

    if (overridesOwnMemory(piece.overrides, placement.wiki)) {
      findings.push({
        page: placement.path,
        detail:
          `the page overrides "${piece.overrides}", this wiki's own memory page, so the two ` +
          'contradict each other rather than one deviating from the other; move the rule: remove ' +
          `its lines from "${piece.overrides}" in the same change and drop the "Overrides:" line`,
      })
      return
    }

    // "A rule that deviates from the layer above states the deviation in its own guideline page."
    // A delta on any other layer states it somewhere nobody reads as a rule. The placement's layer
    // is trustworthy here because `assertPlacement` has already fed its path back through
    // `layerOf`; without that step this branch would be reading the agent's own claim.
    if (placement.layer !== 'L3') {
      findings.push({
        page: placement.path,
        detail:
          `the page overrides "${piece.overrides}" and is placed in ${placement.layer}; a ` +
          'deviation is stated on its own guideline page',
      })
    }

    if (statedBody(piece.text) === '') {
      findings.push({
        page: placement.path,
        detail:
          `the page names "${piece.overrides}" and states no rule of its own, so it declares a ` +
          'deviation that is not on the page',
      })
      return
    }

    const overridden = overriddenText.get(piece.overrides)
    if (overridden === undefined) {
      return
    }
    const copied = overridden
      .split('\n')
      .filter(comparable)
      .find((line) => piece.text.includes(line.trim()))
    if (copied !== undefined) {
      findings.push({
        page: placement.path,
        detail:
          `the page repeats a line of "${piece.overrides}" verbatim ("${short(copied)}"), so it ` +
          'carries more than the divergent rule',
      })
    }
  })

  return findings
}
