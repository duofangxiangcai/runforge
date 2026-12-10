// Every STE check reads prose. The writing standard applies to documentation, READMEs, error
// messages and comments, and explicitly "does not apply to code, identifiers, or command syntax",
// so a check that read a page whole would report every fenced TypeScript block for its semicolons
// and every shell snippet for its contractions. A page carrying one code block would then be
// unfixable without deleting the block, which is the opposite of what the guidelines ask for.
//
// Blanked rather than removed, and the length is asserted in the spec: a check that reports a
// position has to report a position in the page the author is looking at. Deleting the block would
// shift every offset after it.

const blank = (match: string): string => ' '.repeat(match.length)

// The YAML front-matter block, matched only when the page OPENS with it (a leading byte-order mark
// tolerated first, the same way `../../front-matter.ts`'s own `locateBlock` skips one before ever
// looking for the fence): an opening fence that is never closed is an ordinary thematic break rather
// than a record, so this only ever removes a genuine block, never the top of an ordinary page that
// happens to start with a rule. A front-matter block is structured data — `copy-state`, `origin` and
// `code-paths` are fields read by a parser, not sentences a writer composed — so none of the STE
// rules are a claim about it: a key spelled with a hyphen and a body sentence using the same words
// unhyphenated are not one token written two ways, they are a field name and a noun phrase, and a
// check that read the field as prose would fire on every page that carries a code-path record or a
// mirrored import's origin, which is most of L2, L3 and L5.
// The leading byte-order mark, codepoint U+FEFF, is written as the regex escape `\uFEFF` rather than
// as an invisible character sitting in this file.
const FRONT_MATTER = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/

const FENCED = /```[\s\S]*?```/g
const INLINE = /`[^`\n]*`/g
// The target half of a Markdown link only. The text half is prose the reader sees, so it stays.
// This finds the `[text](` opening; `blankLinkTargets` finds the closing `)` with `indexOf`. One
// regex for the whole link retried every `[` to the end of the page when no `)` followed
// (quadratic), and the text excludes `[` for the same reason.
const LINK_OPENING = /\[[^[\]]*\]\(/g
// A bare URL, up to the next run of whitespace: no Markdown link wraps it, so nothing else here
// already blanks it. A URL's scheme and path are an address a resolver reads, not words a writer
// chose, and the slug it happens to spell (`.../coding-style`) is not evidence that the writer used
// that spelling as a term anywhere else on the page.
const BARE_URL = /https?:\/\/\S+/g

// A closing bracket paired with the opening character `dropTrailingNonUrl` checks for inside the
// match before deciding the bracket belongs to the writer rather than the address.
const BRACKET_PARTNER: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

// Trims a matched URL back from trailing characters that are almost always the WRITER's punctuation
// rather than part of the address: a run of sentence terminators (`. , ; : ! ?`), and a closing
// bracket with no opening partner inside the match. Both are common right where a URL sits: a link
// ends a sentence, or a whole address sits inside a parenthetical the writer opened before "https"
// even started, so the open half never entered the match at all. A closing bracket that DOES have
// its partner inside the match — an address whose own path contains one, `.../foo(bar)` — is left
// alone, because there nothing outside the address explains the bracket.
//
// This is not cosmetic: `sentencesOf` finds a sentence boundary at a terminator followed by
// whitespace, so a period blanked away along with the URL erases the boundary. The two sentences on
// either side then read as one, which can cross `ste-sentence`'s word limit on a page whose actual
// sentences are all short — a finding whose cause is invisible in the rendered page, since the
// period the reader sees was never the one blanked.
function dropTrailingNonUrl(match: string): string {
  let end = match.length
  for (;;) {
    if (end === 0) break
    const last = match[end - 1]
    if ('.,;:!?'.includes(last)) {
      end -= 1
      continue
    }
    const open = BRACKET_PARTNER[last]
    if (open !== undefined) {
      const candidate = match.slice(0, end)
      const opens = candidate.split(open).length - 1
      const closes = candidate.split(last).length - 1
      if (closes > opens) {
        end -= 1
        continue
      }
    }
    break
  }
  return match.slice(0, end)
}

// Reads for MEANING, so it blanks every construct that is not prose a person composed: front
// matter, code, and — because a URL is an address a resolver reads rather than a word a writer
// chose — a link's target and a bare URL too. Every STE check (`ste-sentence`, `ste-voice`,
// `term-variants`, `banned-words`) wants exactly this: none of them has any business reading a
// target, so all four call this one.
export function proseOf(content: string): string {
  const withoutCode = content
    .replace(FRONT_MATTER, blank)
    .replace(FENCED, blank)
    .replace(INLINE, blank)
  return blankLinkTargets(withoutCode).replace(BARE_URL, (whole) => {
    const url = dropTrailingNonUrl(whole)
    return blank(url) + whole.slice(url.length)
  })
}

// Blanks `(target)` of every `[text](target)`, the target running to the first `)`. Once no `)`
// follows an opening, none follows any later opening either, so the scan stops there.
function blankLinkTargets(text: string): string {
  let out = ''
  let kept = 0
  LINK_OPENING.lastIndex = 0
  for (let m = LINK_OPENING.exec(text); m !== null; m = LINK_OPENING.exec(text)) {
    const open = m.index + m[0].length - 1
    const close = text.indexOf(')', open + 1)
    if (close === -1) break
    out += text.slice(kept, open) + blank(text.slice(open, close + 1))
    kept = close + 1
    LINK_OPENING.lastIndex = kept
  }
  return out + text.slice(kept)
}

// Reads for STRUCTURE instead: `document-shape`'s link scan needs the very thing `proseOf` throws
// away. It has to walk every link TARGET to resolve it against the wiki, so a function that blanked
// targets would blank the one thing this caller reads, and `document-shape` would report every link
// on the page as broken. What it still owes its caller is the other half of `proseOf`'s job: a link
// or a bare word sitting inside a fenced block or an inline span is a piece of example text, not a
// real link, and must not be walked as one, or a code sample showing broken-link syntax would itself
// get reported as a broken link.
//
// So this blanks the two constructs the writing standard exempts from being read at all — fenced
// code and inline code — and stops there. Front matter, link targets and bare URLs are left exactly
// as written, because this function's caller needs to read every one of them.
//
// Kept as a second, differently-named function rather than a flag on `proseOf`, on purpose: a
// `proseOf(content, { keepLinks: true })` reads as one function with an option, and a later reader
// reaching for "the blanked version of this page" would grab whichever one is already imported
// nearby without checking which constructs it blanks. Two names force that choice to be made at the
// call site instead of hidden inside one.
//
// Preserves length and offsets like `proseOf` does, for the same reason: a check that reports a
// position has to report a position in the page the author is looking at.
export function codeBlankedOf(content: string): string {
  return content.replace(FENCED, blank).replace(INLINE, blank)
}

// A terminator followed by whitespace or the end of the text. The lookahead is what keeps "12.000"
// and "e.g." from splitting: a decimal point has a digit after it, not a space.
const SENTENCE_END = /(?<=[.!?])(?=\s|$)/

// A trimmed line that starts a Markdown table row (a leading `|`), a list item, or a heading — the
// three block kinds this file treats as structural. `LIST_ITEM` covers `-`, `*`, `+` and `1.`-style ordered
// markers (which is also the Gherkin `* Given ...` shape, so a scenario step gets the same
// treatment as a bullet). `HEADING` is an ATX heading (`#` through `######`, then whitespace).
const LIST_ITEM = /^(?:[-*+]|\d+\.)\s/
const HEADING = /^#{1,6}\s/

// A LINE BREAK IS NOT A STRUCTURAL BOUNDARY. A first attempt at this function treated one as if it
// were: it made a table row and a list item their own units, which is correct, but it did that by
// splitting on every line break, which also cut a plain hard-wrapped sentence into as many fragments
// as it has physical lines — and this repository hard-wraps its prose. Measured on this branch's own
// files, that version caught 55 of `write-gate.ts`'s over-length sentences before, and 0 after;
// `write-shapes.ts` went from 61 to 1. Trading a table false positive for a sentence-length false
// negative that empties the rule out is the worse direction, so that version was wrong and this one
// replaces it.
//
// What is actually structural is the BLOCK, in exactly the sense Markdown itself gives the word: a
// table row is its own block and splits further on its `|` cell delimiters, a list item is its own
// block, a heading is its own block, and everything else is a PARAGRAPH — a run of consecutive lines
// with no blank line and no table/list/heading line breaking it, joined back into one run of text
// with the line breaks turned into spaces, exactly the way a Markdown renderer reads a hard-wrapped
// paragraph as one block of text before laying it out again. Only after that joining does the
// sentence-terminator split run.
//
// This is symmetric with the failure it corrects: a Markdown table read with no notion of a block
// boundary at all treats a whole four-column row as one sentence (the ORIGINAL bug this check
// existed to fix), while a Markdown table (or paragraph) read with every LINE treated as a boundary
// treats a wrapped 26-word sentence as two 13-word fragments and never reports it (the bug this
// comment now replaces). Both are the same mistake at different granularities: guessing that one
// physical construct (a line, or a whole page) lines up with the unit the writing standard actually
// governs, instead of reading the block structure that says where a cell, an item or a sentence
// actually starts and ends.
function blocksOf(text: string): { table: boolean; content: string }[] {
  const blocks: { table: boolean; content: string }[] = []
  let paragraph: string[] = []
  const flushParagraph = (): void => {
    if (paragraph.length === 0) return
    blocks.push({ table: false, content: paragraph.join(' ') })
    paragraph = []
  }

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') {
      flushParagraph()
      continue
    }
    if (trimmed.startsWith('|')) {
      flushParagraph()
      blocks.push({ table: true, content: trimmed })
      continue
    }
    if (LIST_ITEM.test(trimmed) || HEADING.test(trimmed)) {
      flushParagraph()
      blocks.push({ table: false, content: trimmed })
      continue
    }
    paragraph.push(trimmed)
  }
  flushParagraph()
  return blocks
}

// The units of one block: its table cells if it is a table row, the block whole otherwise, each
// then cut at its own sentence terminators. The writing standard applies INSIDE a table cell, a
// list item, a heading and a sentence — so each is a unit, and none of them borrows words from its
// neighbour — but a hard-wrapped paragraph is not a sequence of neighbours in that sense at all, it
// is one sentence the source happens to wrap, which is exactly what `blocksOf` rejoins before this
// function ever sees it.
const unitsOfBlock = (block: { table: boolean; content: string }): string[] => {
  const cells = block.table ? block.content.split('|') : [block.content]
  return cells.flatMap((cell) => cell.split(SENTENCE_END))
}

export function sentencesOf(text: string): string[] {
  return blocksOf(text)
    .flatMap(unitsOfBlock)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}
