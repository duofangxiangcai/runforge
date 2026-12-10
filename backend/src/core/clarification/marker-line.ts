// The shape of a marker line (`ESCALATION {...}`, `WITHDRAWN {...}`), on its own and without imports:
// the Pod-side runner folds handoff lines with `startsWithMarker` (journal/handoff.ts) and must not
// load Nest for it. The readers that parse the object behind a marker are in escalation-protocol.ts.
//
// A marker is the word at the START of a line, followed by the object, on the same line or a later
// one. The word anywhere else is prose: JobRun 10 (2026-10-08) logged "marker at 7580 has no
// following '{'" for an agent's sentence "No ESCALATION was raised". Every guide instructs the line
// form, so nothing an agent was told to write is lost by this.
//
// What may stand before the word on its line: indentation, Markdown blockquote markers (`>`) and one
// list marker (`-`, `*`, `+`, `1.`, `2)`). The word itself may be emphasised (`**`, `__` or a
// backtick, the same on both sides) and followed by a colon, inside or outside the emphasis. Those
// are the dressings a model puts on a line it was told to write plainly; reading them costs nothing,
// and dropping them dropped the question (station 1 levelled `ESCALATION: {...}` to a level 4 with
// the raw JSON as its question).

/** The two line markers the agents write: a question, and the retraction of an earlier one. */
export type MarkerWord = 'ESCALATION' | 'WITHDRAWN'

const LINE_PREFIX = String.raw`[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d+[.)])[ \t]+)?`
const dressed = (word: string): string => String.raw`(?<em>\*\*|__|${'`'})?${word}:?\k<em>[ \t]*:?`

/** A marker at the start of a line, its object after it. Global and multiline: a fresh one per scan. */
export const lineMarker = (word: MarkerWord): RegExp =>
  new RegExp(`^${LINE_PREFIX}${dressed(word)}(?=\\s*\\{)`, 'gm')

/**
 * The word followed by an object wherever it stands, for reporting one that is NOT at the start of a
 * line. Not after a word character, so `NO_ESCALATION {` is not taken for one.
 */
export const anyMarker = (word: MarkerWord): RegExp =>
  new RegExp(`(?<!\\w)${dressed(word)}(?=\\s*\\{)`, 'g')

const ONLY_PREFIX = new RegExp(`^${LINE_PREFIX}$`)

/** Whether `text` is nothing but what may stand before a marker word on its line. */
export function isLinePrefix(text: string): boolean {
  return ONLY_PREFIX.test(text)
}

const MARKER_LINE = new RegExp(
  `^${LINE_PREFIX}${dressed('(?:ESCALATION|WITHDRAWN)')}[ \\t]*(?:\\{|$)`,
)

/**
 * Whether a line starts with a marker word, dressed as above, followed by an object or by nothing
 * (the object may follow on the next line). Readers that join lines (a wrapped list item) use it to
 * keep a marker line from being folded into the middle of the line before it, where it would no
 * longer start a line.
 */
export function startsWithMarker(line: string): boolean {
  return MARKER_LINE.test(line)
}

// Index one past the object's closing brace, or -1 when it never closes. Braces inside a string
// literal are skipped, and a backslash escapes the next character so an escaped quote does not end
// the string early.
//
// Shared because the ruling parser in product-owner.agent.ts needs exactly this scan and had a
// `slice(braceAt)` to the end of the output instead: any trailing prose after the JSON object made
// JSON.parse throw, and a ruling that fails to parse becomes a level 4 escalation to a human.
// Models routinely add trailing prose, so that quietly degraded "humans on the loop" toward "humans
// in the loop". One scan, used by every reader, is what keeps them from drifting apart again. Here,
// without imports, so the journal check bundled for the Pod (`journal-check/check.ts`) runs it too.
export function endOfObject(raw: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (inString) {
      if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) return i + 1
  }
  return -1
}
