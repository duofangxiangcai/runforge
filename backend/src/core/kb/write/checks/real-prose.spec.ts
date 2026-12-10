import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { checkBannedWords } from './banned-words'
import { checkDocumentShape } from './document-shape'
import { checkSteSentence } from './ste-sentence'
import { checkSteVoice } from './ste-voice'
import { checkTermVariants } from './term-variants'
import type { CorpusPage, MechanicalFinding } from '../write-shapes'

// Every false-positive class this package has fixed (C1, I1, I2, I3) was found by running the five
// guideline checks over this repository's OWN comment prose, not over an invented example. Reading
// code never turned any of them up. This spec is the check that should have existed from the start:
// it runs the five checks over a handful of genuine pages and pins the finding count, so a false
// positive introduced later shows up here even when nobody thinks to hand-write a corpus example for
// it.
//
// "Genuine" means text nobody wrote FOR this spec: the material is extracted from files that already
// exist in this repository for an unrelated reason.
//
// A PINNED COUNT ALONE IS NOT ENOUGH, and this spec's own history is why: its first version pinned a
// count derived by running an already-regressed `sentencesOf` over this exact hard-wrapped input, so
// the baseline was calibrated against the bug rather than against correct behaviour — a number taken
// after a change can only confirm the change, never catch a defect the change itself introduced. That
// is why the two cases below the count assert something structural instead: one fails under the
// ORIGINAL bug (a table read with no block boundary at all), the other fails under the REGRESSION that
// bug's first fix introduced (every line read as a boundary, so a wrapped sentence is read as several
// short fragments). Both must hold at once, and the count is what fixes the current, known-correct
// state in place once they do.

const readSource = (relativeToChecksDir: string): string =>
  readFileSync(resolve(__dirname, relativeToChecksDir), 'utf8')

// Turns a TypeScript source file into the prose a person actually wrote in it: every `//` line
// comment and every `/** ... */` block, with the comment syntax itself stripped, in the order they
// appear in the file. This is not an approximation for lack of a better source — the writing
// standard's own scope is "documentation, READMEs, error messages and comments" (`prose.ts`'s own
// header), so a `.ts` file's comments are exactly the kind of prose these checks exist to read, and
// `write-gate.ts` and `write-shapes.ts` carry some of the longest, most argued paragraphs in this
// package.
function commentLinesOf(source: string): string[] {
  const lines: string[] = []
  const pattern = /\/\*\*?[\s\S]*?\*\/|^[ \t]*\/\/.*$/gm
  for (const match of source.matchAll(pattern)) {
    const text = match[0]
    if (text.startsWith('/*')) {
      const fenceLength = text.startsWith('/**') ? 3 : 2
      const inner = text.slice(fenceLength, -2)
      for (const raw of inner.split(/\r?\n/)) {
        lines.push(raw.replace(/^[ \t]*\*[ \t]?/, ''))
      }
    } else {
      lines.push(text.replace(/^[ \t]*\/\/[ \t]?/, ''))
    }
  }
  return lines
}

// A real wiki page is scoped to one topic and stays well under the guidelines' length cap; nobody
// would draft a page that dumps every comment of a 300-line source file in one go. Chunking the
// extracted lines into page-sized pieces keeps the material genuine (nothing here is reworded or
// invented) while keeping `document-shape`'s length check from firing for a reason that has nothing
// to do with any of the four findings this spec exists to guard — a test-construction artifact, not
// a defect in the check.
function chunkedPages(name: string, lines: string[], maxChars = 9_000): CorpusPage[] {
  const pages: CorpusPage[] = []
  let current: string[] = []
  let length = 0
  let index = 1
  const flush = (): void => {
    if (current.length === 0) return
    pages.push({
      wiki: 'example-workbench',
      path: `${name}-${index}.md`,
      layer: 'L5',
      content: current.join('\n'),
    })
    index += 1
    current = []
    length = 0
  }
  for (const line of lines) {
    if (length + line.length + 1 > maxChars && current.length > 0) flush()
    current.push(line)
    length += line.length + 1
  }
  flush()
  return pages
}

// A real Markdown table, copied verbatim (header row, separator row, one data row) out of a
// `specs/pipeline/` page rather than typed by hand for this spec — this is the exact corpus shape
// C1 was found against: a `Plan source` cell with no sentence terminator in it at all.
function tableExcerptFrom(specSource: string): string {
  const lines = specSource.split(/\r?\n/)
  const headerIndex = lines.findIndex((l) => /^\|\s*Actor\s*\|/.test(l))
  if (headerIndex === -1 || lines[headerIndex + 2] === undefined) {
    throw new Error('the docgl spec page no longer carries the table this spec reads')
  }
  return lines.slice(headerIndex, headerIndex + 3).join('\n')
}

// The same table, but with everything genuinely written above it in the file — a heading, a
// paragraph that itself hard-wraps across two source lines, a blank line — left in place. This is
// the shape the C1 re-review found broken: a table read as part of the paragraph above it (the
// original bug), or a wrapped paragraph read as one fragment per line because the table's own
// boundary logic was applied to every line in the page (the regression the re-review caught).
function tableWithPrecedingParagraphFrom(specSource: string): string {
  const lines = specSource.split(/\r?\n/)
  const headerIndex = lines.findIndex((l) => /^\|\s*Actor\s*\|/.test(l))
  if (headerIndex === -1 || lines[headerIndex + 2] === undefined) {
    throw new Error('the docgl spec page no longer carries the table this spec reads')
  }
  return lines.slice(0, headerIndex + 3).join('\n')
}

const page = (content: string, path = 'p.md'): CorpusPage => ({
  wiki: 'example-workbench',
  path,
  layer: 'L5',
  content,
})

const writeGateLines = commentLinesOf(readSource('../write-gate.ts'))
const writeShapesLines = commentLinesOf(readSource('../write-shapes.ts'))
// OSS: the original corpus page lived at specs/pipeline/docgl-documentation-guidelines-and-review.md,
// outside the open-sourced tree. This inline stand-in keeps the exact shape the two table helpers and
// the pinned count rely on: the `| Actor |` header, a separator, and a data row whose Anchor cell holds
// the `—` placeholder that produces the single known ste-sentence em-dash finding on docgl-table.md.
// The preceding heading and hard-wrapped paragraph keep tableWithPrecedingParagraphFrom's structural case.
const docglSource = [
  '## Review responsibilities',
  '',
  'The reviewer reads the draft after the checks run, and the gate',
  'records the verdict.',
  '',
  '| Actor | Verified by | Version | Anchor | Status | Plan source |',
  '| --- | --- | --- | --- | --- | --- |',
  '| Author | Reviewer | 1 | — | accepted | 2026-09-28 |',
].join('\n')
const docglTable = tableExcerptFrom(docglSource)

const pages: CorpusPage[] = [
  ...chunkedPages('write-gate', writeGateLines),
  ...chunkedPages('write-shapes', writeShapesLines),
  { wiki: 'example-workbench', path: 'docgl-table.md', layer: 'L5', content: docglTable },
]

function runGuidelineChecks(drafted: CorpusPage[]): MechanicalFinding[] {
  return [
    ...checkDocumentShape(drafted, []),
    ...checkBannedWords(drafted),
    ...checkSteSentence(drafted),
    ...checkSteVoice(drafted),
    ...checkTermVariants(drafted),
  ]
}

describe('the five guideline checks over genuine prose', () => {
  it('reads real material, not an empty fixture', () => {
    expect(writeGateLines.join('\n').length).toBeGreaterThan(500)
    expect(writeShapesLines.join('\n').length).toBeGreaterThan(500)
    expect(docglTable).toContain('Actor')
    expect(docglTable).toContain('|')
  })

  it('keeps every page under the length the guidelines set, so the count below is not an artifact', () => {
    for (const p of pages) {
      expect(p.content.length).toBeLessThanOrEqual(12_000)
    }
  })

  // The table alone must never be flagged for its length: this is the exact regression C1 fixed,
  // pinned against the real corpus page rather than a hand-built row.
  it('does not flag the table row for length', () => {
    const findings = checkSteSentence([page(docglTable, 'docgl-table.md')])
    expect(findings.filter((f) => f.detail.includes('past the'))).toEqual([])
  })

  // The two cases below each fail under exactly one of the two wrong models a pinned count alone
  // cannot distinguish: the ORIGINAL bug (a table read with no block boundary at all, so a whole row
  // is one sentence), and the C1 fix's own regression that the re-review caught (every LINE read as
  // a boundary, so a hard-wrapped sentence is read as one fragment per line and never reported).
  // Both have to hold at once, or the fix has only moved the bug.

  it('reads a hard-wrapped sentence as one sentence, not one per line', () => {
    const wrapped =
      'The gate refuses this draft because the draft carries a finding that the\n' +
      'mechanical checks produced before any reviewer was asked to read it at all.'
    expect(checkSteSentence([page(wrapped)])).toHaveLength(1)
  })

  // A real table from `specs/pipeline/`, with the genuine heading and hard-wrapped paragraph that
  // precede it in the file. Neither the table nor the paragraph above it may be flagged for length:
  // not the table (C1's original bug), and not the paragraph (C1's own regression).
  it('reads a table row as its own unit, not as part of the paragraph above it', () => {
    const content = tableWithPrecedingParagraphFrom(docglSource)
    const findings = checkSteSentence([page(content, 'docgl-with-intro.md')])
    expect(findings.filter((f) => f.detail.includes('past the'))).toEqual([])
  })

  // The count is pinned on purpose. A finding that changes this number is either a new false
  // positive (widen nothing to silence it — report it, the way this spec's own writer did for the
  // two below) or a genuine change to one of these three files' prose, and either way a reader has
  // to look, which is the whole point of asserting a number instead of just "some findings" or "no
  // findings".
  //
  // THIS NUMBER IS A SNAPSHOT OF CORRECT BEHAVIOUR, NOT OF CURRENT BEHAVIOUR, and that distinction is
  // the one that failed the first time this spec was written. Its first version pinned 11 — derived
  // by running an already-regressed `sentencesOf` (one that treated every LINE as a sentence
  // boundary, so a hard-wrapped over-length sentence read as several short fragments and was never
  // caught) over this same hard-wrapped input. A baseline taken after a change can only confirm the
  // change; it cannot catch a bug the change itself introduced, which is exactly what happened here
  // and what the two cases above exist to catch structurally instead of numerically. The number below
  // was re-derived after the C1 ruling was reversed (see the package report's "C1 ruling reversed"
  // section), against the corrected block-based `sentencesOf`.
  //
  // 121 findings, and none of them is one of the C1/I1/I2/I3 classes this package fixes:
  //   - 111 are genuine `ste-sentence` length findings: this codebase's own comments run long, and
  //     the corrected check now reads a hard-wrapped sentence as the one sentence it is and reports
  //     it — 51 in `write-gate.ts`, 60 in `write-shapes.ts` (split slightly further apart than the
  //     55/61 the re-review counted directly against the whole files, because this spec's own
  //     `chunkedPages` occasionally cuts a wrapped sentence across a chunk boundary; a test-material
  //     artifact, not a check defect).
  //   - 6 more are genuine true positives: a semicolon, a stylistic em dash, "travelling" for the
  //     British spelling, a real hyphen/no-hyphen pair (`term-variants`, ×2), and a real
  //     passive-with-actor sentence (`ste-voice`, ×2 — "be checked by the harness", "is COVERED by
  //     the prompt").
  //   - 2 are the SAME two false-positive classes this spec turned up before and this package does
  //     not fix, because they are outside the four assigned findings: `ste-sentence`'s em-dash scan
  //     reads the whole page as one string and cannot tell a stylistic em dash from the "—"
  //     placeholder in the corpus table's Anchor column (the `docgl-table.md` finding); and
  //     `ste-voice`'s passive-with-actor regex accepts the relative pronoun "which" as though it were
  //     a named actor (the `write-gate-1.md` finding quoted "is\nordered by WHICH"). Named in the
  //     package report rather than fixed here or hidden behind a widened exclusion.
  // 120 SINCE 2026-09-17, one below the count described above, and the missing one is a finding that
  // was right. Step 5 of `write-gate.ts`'s refusal order carried a 38-word sentence saying that
  // `WriteWorkspace.refresh()` had no production caller and that a stale draft therefore needed a
  // new chain. Ruling 3 of the doc-agent campaign built that route, so the sentence was replaced by
  // shorter ones that describe it. The check lost a true positive because the prose it read got
  // better, which is the one way this number is allowed to fall.
  it('finds exactly the known findings on this branch (regression baseline)', () => {
    const findings = runGuidelineChecks(pages)
    expect(findings).toHaveLength(120)
  })
})
