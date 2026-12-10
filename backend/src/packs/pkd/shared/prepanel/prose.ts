/**
 * How the pre-panel checks read a document's prose: its paragraphs, then its sentences. One reader
 * for every rule that reads sentences (station 0's EARS check in `station0/prepanel/checks.ts`, the
 * sentence-length facts in `rules.ts`), so the two never disagree on where a sentence starts or
 * ends.
 *
 * Paragraphs follow Markdown: a heading or a blank line ends one, a list item starts a new one,
 * consecutive quoted lines form one (an empty quoted line ends it), and any other line continues the
 * paragraph above it. So a sentence wrapped over two lines is still read as one, also inside a list
 * item or a quote (indented or not), while a heading directly above a sentence does not merge into
 * it, and two list items never merge into one run-on sentence. The `Version:` and `Ticket:` lines
 * are the template's structure, not prose, and are left out.
 */

// A list item starts its own paragraph, whatever marker it uses. The text after the marker's
// whitespace starts with a non-space (or is empty), so the whitespace run never backtracks.
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s+(\S.*|)$/
// A quoted line belongs to the quote paragraph above it, or starts one.
const QUOTE_LINE = /^>\s*(\S.*|)$/
// The template's own lines and the headings: they end a paragraph and are not part of one.
const STRUCTURAL_LINE = /^(?:(?:Version|Ticket):|#{1,6}\s)/

// Abbreviations whose full stop is not a sentence end. Dropping the stop before the split keeps
// "When a unit is given, e.g. kg, the export shall convert it." one sentence.
const ABBREVIATION = /\b(e\.g|i\.e|approx|cf|vs|incl)\./gi

// Markdown emphasis is not part of the sentence: "**The export** shall ..." reads as "The export
// shall ...". Only markers at a word edge are dropped, so an identifier like `snake_case` stays.
function withoutEmphasis(text: string): string {
  return text
    .replace(/\*\*|__/g, '')
    .replace(/(^|[\s(])[*_](?=\S)/g, '$1')
    .replace(/(\S)[*_](?=[\s.,;:!?)]|$)/g, '$1')
}

/** The document's paragraphs, each joined into one line, as written (emphasis kept). */
export function paragraphsOf(text: string): string[] {
  const paragraphs: string[] = []
  let current: string[] = []
  let inQuote = false
  const flush = () => {
    if (current.length > 0) paragraphs.push(current.join(' '))
    current = []
    inQuote = false
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || STRUCTURAL_LINE.test(line)) {
      flush()
      continue
    }
    const item = LIST_ITEM.exec(line)
    if (item) {
      flush()
      current.push(item[1])
      continue
    }
    const quote = QUOTE_LINE.exec(line)
    if (quote) {
      // `>` alone is the blank line of a quote: it ends the quoted paragraph, as Markdown renders it.
      if (!inQuote || quote[1] === '') flush()
      if (quote[1] !== '') {
        inQuote = true
        current.push(quote[1])
      }
      continue
    }
    current.push(line)
  }
  flush()
  return paragraphs
}

/** The document's sentences, emphasis markers and abbreviation stops dropped, none of them empty. */
export function sentencesOf(text: string): string[] {
  return paragraphsOf(text)
    .map((p) => withoutEmphasis(p).replace(ABBREVIATION, '$1'))
    .flatMap((p) => p.split(/(?<=[.!?])\s+/))
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}
